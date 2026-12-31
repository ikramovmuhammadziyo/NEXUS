import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { PassThrough } from "node:stream";
import { afterEach, beforeEach, expect, test, vi } from "vitest";
import {
  agentEnv, claude, codex, codexMcp, codexServers, discoverPlugins, discoverSkills, hasSkill, jsonServers, lendSkills, mcpFor, opencode,
  opencodeServers, qwen, skillHeader, type AgentAdapter, type McpServer,
} from "@nexus/adapters";
import { chatTurn, askAside, exportRun, planGoal, runPlan, standIns, type EngineAction, type EnginePort } from "@nexus/core";
import { Config, type CliName, type Plan } from "@nexus/protocol";
import { Store } from "@nexus/storage";
import { runTui } from "@nexus/tui";
import { parseCompact, serverEntry } from "../packages/tui/src/tools.ts";

let dir: string, repo: string, store: Store;
const git = (...args: string[]) => execFileSync("git", args, { cwd: repo, encoding: "utf8" }).trim();

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "nexus-p5-"));
  repo = join(dir, "repo");
  mkdirSync(repo);
  git("init", "-q", "-b", "main");
  git("config", "user.email", "test@example.com");
  git("config", "user.name", "test");
  writeFileSync(join(repo, "README.md"), "hi\n");
  git("add", "-A");
  git("commit", "-qm", "init");
  store = new Store(":memory:");
});
afterEach(() => {
  store.close();
  rmSync(dir, { recursive: true, force: true });
});

// An agent that runs a shell line; `limited` ones report a rate limit instead.
const agent = (cli: CliName, script: (prompt: string) => string, seen: string[] = []): AgentAdapter => ({
  cli,
  command: ({ prompt }) => { seen.push(prompt); return { cmd: "sh", args: ["-c", script(prompt)] }; },
  parse: (m) => m.limit ? [{ type: "error", message: "usage limit reached", rateLimited: true }]
    : m.ok ? [{ type: "done", text: m.text }] : [],
});
const limited = (cli: CliName) => agent(cli, () => `echo '{"limit":true}'`);

test("chat transfers Claude's 5-hour error to the largest live quota, keeping the conversation", async () => {
  const config = Config.parse({ enabledAgents: ["claude", "codex", "opencode"], switchAccounts: false,
    roles: { backend: { cli: "codex", model: "gpt-x" }, reviewer: { cli: "opencode" } } });
  const prompts: string[] = [], switches: string[] = [];
  const error = "You've hit your 5-hour limit · resets 10:10pm (Asia/Tashkent)";
  const blocked = { ...claude, command: () => ({ cmd: "printf", args: ["%s\\n",
    JSON.stringify({ type: "result", subtype: "success", is_error: true, result: error })] }) };
  const extra = {
    adapters: { claude: blocked, codex: agent("codex", () => `echo '{"ok":true,"text":"Salom!"}'`, prompts) },
    ready: async (): Promise<CliName[]> => ["claude", "opencode", "codex"],
    probe: { signedIn: async () => true, limits: async (cli: CliName) => [{ window: "5h",
      utilization: cli === "claude" ? 1 : cli === "codex" ? .1 : .8, resetsAt: Date.now() + 60000 }] },
    switched: (from: string, to: string) => switches.push(from + " → " + to),
  };
  const turn = () => chatTurn("hi", "Earlier reply", repo, config, store, new AbortController().signal, () => {}, extra);
  expect(await turn()).toBe("Salom!");
  expect(switches).toEqual(["claude → codex (gpt-x)"]);
  expect(prompts[0]).toContain("Earlier reply");
  expect(prompts[0]).toContain("User:\nhi");
  expect(store.spentSeats()).toContain("claude");
  expect(store.recentMemory(1, repo)[0].author).toBe("codex");
  expect(await turn()).toBe("Salom!");
  expect(prompts).toHaveLength(2);
});
const writes = (cli: CliName, seen?: string[]) => agent(cli, () => `mkdir -p a && echo by-${cli} > a/f && echo '{"ok":true,"text":"a/f — done"}'`, seen);
const plan: Plan = { tasks: [{ id: "a", title: "write a", role: "backend", prompt: "write", paths: ["a/**"], dependsOn: [] }] };
const run = (config: Config, adapters: Partial<Record<CliName, AgentAdapter>>, ready: CliName[]) => runPlan({
  repo, goal: "goal", plan, config, store, logDir: join(dir, "logs"), merge: false, adapters,
  readyAgents: async () => ready,
});

test("the agent with the most limit left takes over, and everyone is told", async () => {
  const usage = (cli: CliName, utilization?: number, tokens = 0) => ({ cli, quota: utilization === undefined ? {} : { "5h": { utilization, resetsAt: 0 } },
    rolling: { tokens } }) as any;
  expect(standIns(Config.parse({ enabledAgents: ["claude", "codex", "opencode", "qwen"] }), ["claude", "codex", "opencode", "qwen", "kimi"],
    [usage("claude", .9), usage("codex", 1), usage("opencode", undefined, 500), usage("qwen", .2)], new Set()))
    .toEqual(["qwen", "claude", "opencode"]); // codex is used up, kimi is not enabled, opencode reports no quota
  expect(standIns(Config.parse({ planner: { cli: "claude" }, roles: { docs: { cli: "codex" } } }),
    ["kimi", "qwen", "claude", "codex"], [], new Set(["claude"]))).toEqual(["codex"]);

  const config = Config.parse({ roles: { backend: { cli: "codex", model: "gpt-x" }, docs: { cli: "claude", model: "claude-y", effort: "high" } } });
  const report = await run(config, { codex: limited("codex"), claude: writes("claude") }, ["claude", "codex"]);
  expect(report.tasks).toEqual({ a: "DONE" });
  expect(store.run(report.runId)!.tasks[0]).toMatchObject({ cli: "claude", model: "claude-y", effort: "high", replaced: { cli: "codex", model: "gpt-x" } });
  const memory = store.recentMemory(40, store.run(report.runId)!.root).map((m) => m.content).join("\n");
  expect(memory).toContain('codex (gpt-x) hit its limit on "write a"; claude (claude-y, high) is taking over.');

  store.addMemory("other-run", "other", "codex", "private to a different run", repo);
  store.addUsage("codex", "gpt-x", report.runId, "a",
    { type: "usage", inputTokens: 123, outputTokens: 4, cacheReadTokens: 0, cacheWriteTokens: 0, costUsd: 0.25 });
  store.addUsage("claude", "claude-y", report.runId, "a",
    { type: "usage", inputTokens: 100, outputTokens: 2, cacheReadTokens: 0, cacheWriteTokens: 0 });
  const paths = exportRun(store, store.run(report.runId)!, dir);
  const markdown = readFileSync(paths.markdown, "utf8");
  expect(markdown).toContain("| claude (claude-y, high) | 1/1 | 1 | +1 −0 |");
  expect(markdown).toContain("Limit hand-over: codex (gpt-x) → claude (claude-y, high)");
  expect(markdown).toContain("| codex (gpt-x) | 0/1 | 0 | +0 −0 | 123 / 4 | $0.2500 |");
  expect(markdown).toContain("| claude (claude-y, high) | 1/1 | 1 | +1 −0 | 100 / 2 | — |");
  expect(markdown).not.toContain("private to a different run");
  expect(readFileSync(paths.html, "utf8")).not.toContain("private to a different run");
  expect(readFileSync(paths.html, "utf8")).toContain("a/f");
});

test("handover can be switched off, and agents that all ran out fail the task", async () => {
  const roles = { backend: { cli: "codex" as const } };
  const off = await run(Config.parse({ roles, handover: false }), { codex: limited("codex"), claude: writes("claude") }, ["claude"]);
  expect(off.tasks).toEqual({ a: "FAILED" });
  git("worktree", "list"); // the failed tree stays for inspection
  rmSync(join(repo, ".worktrees"), { recursive: true, force: true });
  git("worktree", "prune");
  const none = await run(Config.parse({ roles }), { codex: limited("codex"), claude: limited("claude") }, ["claude", "codex"]);
  expect(none.tasks).toEqual({ a: "FAILED" });
});

test("a limited planner hands over, and a revision carries the old plan and the request", async () => {
  const seen: string[] = [], notices: string[] = [];
  const reply = JSON.stringify({ ok: true, text: JSON.stringify(plan) }).replaceAll("'", "");
  let calls = 0;
  const planner = agent("claude", () => calls++ ? `printf '%s\\n' '${reply}'` : `echo '{"limit":true}'`, seen);
  const config = Config.parse({ planner: { cli: "claude" }, roles: { backend: { cli: "codex", model: "gpt-x" } } });
  const actual: string[] = [];
  const result = await planGoal("goal", repo, config, undefined, store, planner,
    { revise: { plan, feedback: ["use one file"] }, notify: (m) => notices.push(m), readyAgents: async () => ["claude", "codex"],
      plannedBy: (role) => actual.push(role.cli + "/" + role.model) });
  expect(actual).toEqual(["codex/gpt-x"]);
  expect(config.planner.cli).toBe("claude"); // the setting for a future run is independent
  expect(result.tasks[0].id).toBe("a");
  expect(notices).toEqual(["claude hit its limit; codex (gpt-x) is planning instead."]);
  expect(seen[0]).toContain("did not approve it and asked for these changes:\n- use one file");
});

test("a side question is answered without touching the shared memory", async () => {
  const seen: string[] = [];
  const answer = agent("claude", () => `echo '{"ok":true,"text":"two files"}'`, seen);
  const config = Config.parse({});
  expect(await askAside("how many files?", repo, config, store, undefined, undefined, answer)).toEqual({ text: "two files", by: "claude" });
  expect(seen[0]).toContain("QUESTION: how many files?");
  expect(store.recentMemory(10)).toEqual([]);
  expect(git("worktree", "list").split("\n")).toHaveLength(1);
});

test("every agent's MCP format is read, and passed on without secrets on the command line", () => {
  const found = [
    ...jsonServers({ mcpServers: { a: { command: "a-server", env: { API_KEY: "s3cret" } }, off: { command: "x", disabled: true }, web: { httpUrl: "https://h/mcp", headers: { Authorization: "Bearer t0ken" } } } }, "claude"),
    ...opencodeServers({ mcp: { b: { type: "local", command: ["npx", "b"], environment: { K: "{env:FROM}" } } } }, { FROM: "value" }),
    ...opencodeServers({ mcp: { servers: { c: { type: "remote", url: "https://c/mcp" } } } }),
    ...codexServers([{ name: "d", enabled: true, transport: { type: "stdio", command: "d", env: { HOME: "/h", TOKEN: "zzz" } } }, { name: "e", enabled: false, transport: {} }]),
  ];
  expect(found.map((s) => s.name)).toEqual(["a", "web", "b", "c", "d"]);
  expect(found[2].env).toEqual({ K: "value" });
  const args = codexMcp(found).args.join(" ");
  expect(args).toContain('mcp_servers.a.command="a-server"');
  expect(args).toContain('mcp_servers.a.env_vars=["API_KEY"]');
  expect(args).toContain('mcp_servers.d.env.HOME="/h"'); // codex's own HOME is not overridden
  expect(args).not.toMatch(/s3cret|t0ken|zzz/);
  expect(codexMcp(found).env).toMatchObject({ API_KEY: "s3cret", TOKEN: "zzz", NEXUS_MCP_HEADER_0: "Bearer t0ken" });
  // Each agent already loads its own; claude is started strict, so it is handed its own too.
  expect(mcpFor("codex", found).map((s) => s.name)).not.toContain("d");
  expect(mcpFor("claude", found)).toHaveLength(5);
  expect(mcpFor("kimi", found)).toEqual([]);
  expect(mcpFor("kimi", found, "acp")).toHaveLength(5);
});

test("servers, compaction and auto mode reach each CLI in its own form", () => {
  const mcp: McpServer[] = [{ name: "probe", owner: "nexus", command: "node", args: ["p.js"], env: { API_KEY: "s3cret" } }];
  const request = (cli: CliName, extra = {}) => ({ cwd: dir, prompt: "p", role: { cli }, timeoutMs: 1000, mcp, autoCompact: 200_000, auto: true, ...extra });
  const c = claude.command(request("claude"));
  expect(c.args.join(" ")).toMatch(/--permission-mode auto --mcp-config \S+ --allowedTools .*mcp__probe/);
  const file = c.args[c.args.indexOf("--mcp-config") + 1];
  expect(JSON.parse(readFileSync(file, "utf8")).mcpServers.probe.env.API_KEY).toBe("s3cret");
  c.cleanup!();
  expect(existsSync(file)).toBe(false);
  expect(agentEnv("claude", request("claude")).CLAUDE_CODE_AUTO_COMPACT_WINDOW).toBe("200000");
  expect(agentEnv("claude", request("claude", { autoCompact: "off" })).DISABLE_AUTO_COMPACT).toBe("1");
  expect(codex.command(request("codex")).args).toContain("model_auto_compact_token_limit=200000");
  expect(agentEnv("codex", request("codex")).API_KEY).toBe("s3cret");
  expect(JSON.parse(agentEnv("opencode", request("opencode", { autoCompact: "off" })).OPENCODE_CONFIG_CONTENT!))
    .toMatchObject({ mcp: { probe: { type: "local", command: ["node", "p.js"] } }, compaction: { auto: false } });
  expect(opencode.command(request("opencode")).args).toContain("--auto");
  const q = qwen.command(request("qwen"));
  expect(q.args.join(" ")).toContain("--approval-mode auto");
  q.cleanup!();
  // A read-only role gets no server at all, and plan mode is never loosened.
  const readOnly = claude.command(request("claude", { role: { cli: "claude", readOnly: true } }));
  expect(readOnly.args).not.toContain("--mcp-config");
  expect(readOnly.args.join(" ")).not.toContain("mcp__");
  expect(agentEnv("codex", request("codex", { role: { cli: "codex", readOnly: true } })).API_KEY).toBeUndefined();
});

test("skills are found per agent and lent only to those without them", () => {
  expect(skillHeader("---\nname: a\ndescription: >\n  one\n  two\n---\n")).toEqual({ name: "a", description: "one two" });
  expect(skillHeader("---\nname: 'b'\ndescription: 'starts here\n  and ends here'\n---\n").description).toBe("starts here and ends here");
  const skill = (path: string, name: string) => {
    mkdirSync(join(dir, path, name), { recursive: true });
    writeFileSync(join(dir, path, name, "SKILL.md"), `---\nname: ${name}\ndescription: does ${name}\n---\nbody\n`);
  };
  skill("home/.claude/skills", "from-claude");
  skill("home/.codex/skills/.system", "from-codex");
  skill("repo/.claude/skills", "from-project");
  const found = discoverSkills(repo, join(dir, "home"));
  expect(found.map((s) => [s.name, s.owners])).toEqual([["from-claude", ["claude"]], ["from-codex", ["codex"]], ["from-project", ["project"]]]);
  expect(hasSkill("opencode", found[0])).toBe(true); // opencode reads claude's folder
  expect(hasSkill("claude", found[2])).toBe(false); // claude runs without project settings
  const tree = join(dir, "tree");
  const prompt = lendSkills(tree, "codex", found);
  expect(prompt).toContain("from-claude: does from-claude → .nexus-skills/from-claude/SKILL.md");
  expect(prompt).not.toContain("from-codex");
  expect(existsSync(join(tree, ".nexus-skills/from-project/SKILL.md"))).toBe(true);
});

test("a plugin's skills, commands, subagents and servers can be handed to another agent", () => {
  const home = join(dir, "home");
  const write = (path: string, text: string) => {
    mkdirSync(join(home, path, ".."), { recursive: true });
    writeFileSync(join(home, path), text);
  };
  const kit = join(home, "kit");
  write("kit/.claude-plugin/plugin.json", JSON.stringify({ name: "kit", description: "a kit" }));
  write("kit/skills/review/SKILL.md", "---\nname: kit-review\ndescription: reviews\n---\n");
  write("kit/commands/ship.md", "---\ndescription: ships it\n---\nShip.\n");
  write("kit/agents/critic.md", "---\ndescription: finds faults\n---\nCriticise.\n");
  write("kit/hooks/hooks.json", "{}");
  write("kit/.mcp.json", JSON.stringify({ mcpServers: { kitd: { command: "node", args: ["${CLAUDE_PLUGIN_ROOT}/s.js", "./t.js"] } } }));
  write(".claude/plugins/installed_plugins.json", JSON.stringify({ plugins: { "kit@m": [{ installPath: kit }] } }));
  write(".claude/settings.json", JSON.stringify({ enabledPlugins: { "kit@m": true } }));
  write(".codex/plugins/cache/m/docs/1.9.0/.codex-plugin/plugin.json", JSON.stringify({ name: "docs", apps: "./.app.json" }));
  write(".codex/plugins/cache/m/docs/1.10.0/.codex-plugin/plugin.json", JSON.stringify({ name: "docs", skills: "./skills/" }));
  write(".codex/plugins/cache/m/docs/1.10.0/skills/pdf/SKILL.md", "---\nname: kit-pdf\ndescription: pdfs\n---\n");
  write(".config/opencode/plugins/mem.js", "");
  write(".config/opencode/opencode.json", JSON.stringify({ plugin: ["./plugins/mem.js"] }));

  const [docs, found, mem] = discoverPlugins(home);
  expect(found).toMatchObject({ name: "kit", owners: ["claude"], stays: ["hooks"] });
  expect([...found.skills, ...found.commands, ...found.agents].map((s) => s.name)).toEqual(["kit-review", "kit:ship", "kit:critic"]);
  expect(found.servers[0]).toMatchObject({ name: "kitd", owner: "claude", args: [join(kit, "s.js"), join(kit, "t.js")] });
  expect(docs.dir).toContain("1.10.0"); // the newest version, not the last in text order
  expect([mem.name, mem.skills.length, mem.stays]).toEqual(["mem", 0, ["its code"]]);

  const tree = join(dir, "tree");
  const prompt = lendSkills(tree, "codex", [...found.skills, ...found.commands, ...docs.skills]);
  expect(readFileSync(join(tree, ".nexus-skills/kit-ship/SKILL.md"), "utf8")).toContain("Ship.");
  expect(prompt).toContain(`(other files it names are in ${kit})`);
  expect(prompt).not.toContain("kit-pdf"); // codex has its own
  // Claude's plugin folders are read by claude alone, so even opencode is lent the copy.
  expect(hasSkill("opencode", found.skills[0])).toBe(false);

  write(".claude/settings.json", "{}");
  const off = discoverPlugins(home)[1];
  expect([off.owners, off.off, off.servers[0].owner]).toEqual([[], ["claude"], "nexus"]);
  expect(discoverSkills(undefined, home).find((s) => s.name === "kit-review")!.owners).toEqual([]);
});

test("borrowed skills never end up in a commit", async () => {
  mkdirSync(join(repo, ".agents/skills/style"), { recursive: true });
  writeFileSync(join(repo, ".agents/skills/style/SKILL.md"), "---\nname: nexus-test-style\ndescription: d\n---\n");
  git("add", "-A");
  git("commit", "-qm", "skill");
  const seen: string[] = [];
  const report = await run(Config.parse({ skills: ["nexus-test-style"] }), { claude: writes("claude", seen) }, []);
  expect(report.tasks).toEqual({ a: "DONE" });
  expect(seen[0]).toContain(".nexus-skills/nexus-test-style/SKILL.md");
  expect(git("ls-tree", "-r", "--name-only", report.integrationBranch)).not.toContain(".nexus-skills");
});

test("autocompact sizes and MCP server lines are parsed strictly", () => {
  expect([parseCompact("200k"), parseCompact("1m"), parseCompact("150000"), parseCompact("off"), parseCompact("auto")])
    .toEqual([200_000, 1_000_000, 150_000, "off", undefined]);
  for (const bad of ["50k", "3m", "soon"]) expect(() => parseCompact(bad)).toThrow();
  expect(serverEntry('API_KEY=env:MY_KEY npx -y "some server"')).toEqual({ command: "npx", args: ["-y", "some server"], env: { API_KEY: "env:MY_KEY" } });
  expect(serverEntry("https://example.com/mcp")).toEqual({ url: "https://example.com/mcp" });
  expect(() => serverEntry("API_KEY=sk-123 npx x")).toThrow("env:VARIABLE_NAME");
});

test("plan mode makes a chat turn read-only and reports a plan that waits for approval", async () => {
  const config = Config.parse({ enabledAgents: ["claude"] });
  const roles: boolean[] = [], prompts: string[] = [];
  const claudeFake = agent("claude", () => `printf '%s\\n' '{"ok":true,"text":"1. Edit a.ts\\nNEXUS_PLAN_READY"}'`, prompts);
  const extra = (planned: () => void) => ({ planReady: planned, adapters: { claude: { ...claudeFake,
    command: (request: Parameters<typeof claudeFake.command>[0]) => { roles.push(!!request.role.readOnly); return claudeFake.command(request); } } } });
  const turn = (mode: "plan" | "accept", planned: () => void) => chatTurn("add login", "", repo, { ...config, mode }, store,
    new AbortController().signal, () => {}, extra(planned));

  let ready = 0;
  expect(await turn("plan", () => ready++)).toBe("1. Edit a.ts");
  expect(await turn("accept", () => ready++)).toBe("1. Edit a.ts");
  expect(roles).toEqual([true, false]);
  expect(ready).toBe(1);
  expect(prompts[0]).toContain("Plan mode is on");
  expect(prompts[1]).not.toContain("Plan mode is on");
});

test("shift+tab, feedback on a plan, and the new commands work from the keyboard", async () => {
  const configPath = join(dir, "config.json");
  const config = Config.parse({ llamaEndpoint: "http://127.0.0.1:9", enabledAgents: ["claude"] });
  const sent: EngineAction[] = [];
  const engine: EnginePort = { persistent: false, send: async (a) => { sent.push(a); return { busy: false, pending: [] }; }, subscribe: () => () => {}, close: () => {} };
  const input = Object.assign(new PassThrough(), { isTTY: true, isRaw: false, setRawMode: () => input });
  const output = Object.assign(new PassThrough(), { columns: 140, rows: 44 });
  let screen = "";
  output.on("data", (chunk) => { screen = (screen + chunk).slice(-60_000); });
  const stdin = vi.spyOn(process, "stdin", "get").mockReturnValue(input as any);
  const stdout = vi.spyOn(process, "stdout", "get").mockReturnValue(output as any);
  vi.stubEnv("HOME", dir); // no agent has a server or a skill here
  const pause = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));
  const type = async (text: string) => { for (const key of text) { input.write(key); await pause(4); } await pause(60); };
  const press = async (sequence: string) => { input.write(sequence); await pause(80); };
  const shows = async (text: string) => { for (let i = 0; i < 100 && !screen.includes(text); i++) await pause(30); expect(screen).toContain(text); };
  const saved = () => JSON.parse(readFileSync(configPath, "utf8"));
  try {
    const session = runTui({ root: repo, branch: "main", store, config, engine, dataDir: dir, configPath, plan, goal: "ship it" });
    await shows("3. No, keep planning");
    await press("\x1b[B");
    await press("\r"); // the second answer: auto mode for these workers
    expect(sent.at(-1)).toMatchObject({ type: "start", goal: "ship it", config: { mode: "auto" } });
    // A session starts in accept edits.
    for (const mode of ["plan mode", "auto mode", "accept edits on"]) {
      screen = "";
      await press("\x1b[Z");
      await shows(mode);
    }

    await type("/autocompact 200k\r");
    expect(saved().autoCompact).toBe(200_000);
    await type("/mcp\r");
    await shows("[+] Add a server to NEXUS");
    await type("a");
    await type("probe\r");
    await type("node server.js\r");
    expect(saved().mcp).toEqual({ servers: { probe: { command: "node", args: ["server.js"], env: {} } }, shared: ["probe"] });
    await shows("[x] probe");
    await type(" "); // the added server is the only row: space unshares it
    expect(saved().mcp.shared).toEqual([]);
    await type("/skills\r");
    await shows("0 of 0 · 0 shared");
    await type("/plugins\r");
    await shows("0 of 0 · 0 shared");
    await type("/export\r");
    await shows("Nothing to export yet");
    await type("/exit\r");
    await session;
  } finally {
    stdin.mockRestore();
    stdout.mockRestore();
    vi.unstubAllEnvs();
  }
}, 30_000);
