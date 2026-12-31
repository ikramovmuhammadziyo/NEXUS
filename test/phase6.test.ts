import { execFileSync } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { PassThrough } from "node:stream";
import { afterEach, beforeEach, expect, test, vi } from "vitest";
import {
  accountStatus, childEnv, discoverAgents, discoverHooks, interactive, removeKeys, saveKey, sendKey, storedKeys, useKeyFile, type AgentAdapter,
} from "@nexus/adapters";
import { archiveRun, checkChange, lastMerge, pastRuns, pickReviewer, removeRun, renameRun, revertMerge, type EngineAction, type EnginePort } from "@nexus/core";
import { Config } from "@nexus/protocol";
import { Store } from "@nexus/storage";
import { runTui } from "@nexus/tui";

let dir: string, repo: string, bin: string, store: Store;
const git = (...args: string[]) => execFileSync("git", args, { cwd: repo, encoding: "utf8" }).trim();

/** Stand-ins for the CLIs, so no real account is ever touched. */
function fake(name: string, body: string) {
  writeFileSync(join(bin, name), `#!/bin/sh\nhere="$(dirname "$0")"\necho "$@" >> "$here/${name}.args"\n${body}\n`);
  chmodSync(join(bin, name), 0o755);
}
const argsOf = (name: string) => readFileSync(join(bin, name + ".args"), "utf8");

beforeEach(() => {
  dir = realpathSync(mkdtempSync(join(tmpdir(), "nexus-p6-")));
  repo = join(dir, "repo");
  bin = join(dir, "bin");
  mkdirSync(repo);
  mkdirSync(bin);
  git("init", "-q", "-b", "main");
  git("config", "user.email", "test@example.com");
  git("config", "user.name", "test");
  writeFileSync(join(repo, "README.md"), "hi\n");
  git("add", "-A");
  git("commit", "-qm", "init");
  store = new Store(":memory:");
  useKeyFile(join(dir, "keys.json"));
  fake("claude", `case "$*" in --version) echo "2.0.0";; "auth status") test -f "$here/claude.in";; "auth login"*) touch "$here/claude.in";; "auth logout") rm -f "$here/claude.in";; esac`);
  fake("codex", `case "$*" in --version) echo "codex 1.0.0";; "login status") test -f "$here/codex.key";; "login --with-api-key") cat > "$here/codex.key";; logout) rm -f "$here/codex.key";; esac`);
  fake("opencode", `case "$*" in --version) echo "2.0.0";; "auth list") echo "No authenticated integrations";; esac`);
  fake("qwen", `echo "1.0.0"`);
  for (const name of ["pbcopy", "wl-copy", "xclip", "clip"]) fake(name, `cat > "$here/clipboard"`);
  vi.stubEnv("PATH", bin + ":" + process.env.PATH);
  for (const name of ["ANTHROPIC_API_KEY", "ANTHROPIC_AUTH_TOKEN", "OPENAI_API_KEY", "DASHSCOPE_API_KEY", "QWEN_API_KEY", "OPENROUTER_API_KEY"])
    vi.stubEnv(name, "");
});
afterEach(() => {
  store.close();
  useKeyFile(undefined);
  vi.unstubAllEnvs();
  rmSync(dir, { recursive: true, force: true });
});

test("a key NEXUS keeps is private and reaches only its own agent", async () => {
  saveKey("claude", "ANTHROPIC_API_KEY", "  sk-test-0123456789 ");
  expect(statSync(join(dir, "keys.json")).mode & 0o777).toBe(0o600);
  expect(childEnv("claude").ANTHROPIC_API_KEY).toBe("sk-test-0123456789");
  expect(childEnv("codex").ANTHROPIC_API_KEY).toBeUndefined();
  const health = (await discoverAgents()).find((a) => a.cli === "claude")!;
  expect(health).toMatchObject({ auth: "unknown", status: "Ready" });
  expect((await accountStatus(health)).state).toBe("configured");
  // The CLI's own login must not see it, or it would think it is signed in already.
  expect(interactive("claude", ["auth", "login"]).env.ANTHROPIC_API_KEY).toBeFalsy();
  expect(() => saveKey("claude", "OPENAI_API_KEY", "sk-test-0123456789")).toThrow(/does not take/);
  expect(() => saveKey("claude", "ANTHROPIC_API_KEY", "two words here")).toThrow(/without whitespace/);
  expect(removeKeys("claude")).toEqual(["ANTHROPIC_API_KEY"]);
  expect(storedKeys("claude")).toEqual({});
});

test("sign-in state comes from each CLI, and a key given to codex goes on stdin", async () => {
  const state = async () => Object.fromEntries((await Promise.all((await discoverAgents()).map((a) => accountStatus(a, dir)))).map((a) => [a.cli, a.state]));
  expect(await state()).toMatchObject({ claude: "not signed in", codex: "not signed in", opencode: "not signed in", qwen: "not signed in" });
  await sendKey("codex", ["login", "--with-api-key"], "sk-codex-9876543210");
  expect(readFileSync(join(bin, "codex.key"), "utf8").trim()).toBe("sk-codex-9876543210");
  expect(argsOf("codex")).not.toContain("sk-codex");
  saveKey("qwen", "DASHSCOPE_API_KEY", "sk-qwen-0123456789");
  expect(await state()).toMatchObject({ codex: "signed in", qwen: "configured" });
}, 30_000);

/** A run whose work was merged into main the way NEXUS merges it. */
function mergedRun(runId: string, goal = "add a greeting") {
  const base = git("rev-parse", "HEAD");
  store.createRun(runId, repo, "main", goal, [{ id: "one", title: "Greet", role: "backend", prompt: "p", paths: ["**"], dependsOn: [] }],
    Config.parse({}), base, join(repo, ".worktrees", runId + "-integration"));
  git("checkout", "-qb", "side");
  writeFileSync(join(repo, "hello.txt"), "hello\n");
  git("add", "-A");
  git("commit", "-qm", "work");
  const head = git("rev-parse", "HEAD");
  git("checkout", "-q", "main");
  git("merge", "-q", "--no-ff", "-m", "nexus: " + goal, head);
  git("branch", "-qD", "side");
  store.integrated(runId, "one", head);
  store.finishRun(runId, "MERGED");
  return store.run(runId)!;
}

test("past runs can be named, archived, rewound and deleted", async () => {
  const run = mergedRun("run-aaaa");
  renameRun(store, run.runId, "greeting");
  expect(pastRuns(store, repo)[0]).toMatchObject({ name: "greeting", status: "MERGED" });
  archiveRun(store, run.runId);
  expect(pastRuns(store, repo)).toEqual([]);
  expect(pastRuns(store, repo, true)[0].archived).toBe(true);

  const found = (await lastMerge(store, repo))!;
  writeFileSync(join(repo, "README.md"), "mine\n");
  await expect(revertMerge(store, found.run, found.commit)).rejects.toThrow(/Commit or stash/);
  git("checkout", "-q", "README.md");
  await revertMerge(store, found.run, found.commit);
  expect(existsSync(join(repo, "hello.txt"))).toBe(false);
  expect(git("log", "--oneline")).toContain("Revert");
  expect(await lastMerge(store, repo)).toBeUndefined();

  git("worktree", "add", "-q", "-b", "nexus/run-aaaa/one", join(repo, ".worktrees", "run-aaaa-one"));
  store.trackTree(run.runId, "one", repo, join(repo, ".worktrees", "run-aaaa-one"), "nexus/run-aaaa/one", run.baseCommit);
  await removeRun(store, store.run(run.runId)!);
  expect(store.run(run.runId)).toBeUndefined();
  expect(git("branch", "--list", "nexus/*")).toBe("");
  expect(existsSync(join(repo, ".worktrees", "run-aaaa-one"))).toBe(false);
});

test("a reviewer is someone who did not write the change", () => {
  const config = Config.parse({});
  const run = mergedRun("run-bbbb"); // written by claude
  expect(pickReviewer(config, run, ["claude", "codex", "opencode"]).cli).toBe("opencode"); // already configured for a role
  expect(pickReviewer(config, run, ["claude", "codex"]).cli).toBe("codex");
  expect(pickReviewer(config, run, ["claude"]).cli).toBe("claude"); // nobody else is ready
});

test("hooks are listed by name, never by command", () => {
  mkdirSync(join(dir, ".claude"), { recursive: true });
  writeFileSync(join(dir, ".claude", "settings.json"), JSON.stringify({ hooks: { PreToolUse: [{ hooks: [{ command: "SECRET-COMMAND" }] }] } }));
  writeFileSync(join(repo, ".git", "hooks", "pre-commit"), "#!/bin/sh\n");
  const found = discoverHooks(repo, ".git/hooks", dir);
  expect(found.map((h) => h.names)).toEqual([["pre-commit"], ["PreToolUse"]]);
  expect(JSON.stringify(found)).not.toContain("SECRET");
});

test("the workspace signs agents in and out and runs the everyday commands", async () => {
  mergedRun("run-cccc");
  const configPath = join(dir, "config.json");
  const config = Config.parse({ keys: { "ctrl+k": "/help" } });
  writeFileSync(configPath, JSON.stringify(config));
  const sent: EngineAction[] = [];
  const engine: EnginePort = {
    persistent: false,
    send: async (action) => { sent.push(action); return { busy: false, pending: [], run: action.type === "open" && action.runId ? store.run(action.runId) : undefined }; },
    subscribe: () => () => {},
    close: () => {},
  };
  const input = Object.assign(new PassThrough(), { isTTY: true, isRaw: false, setRawMode() {} });
  const output = Object.assign(new PassThrough(), { columns: 140, rows: 44 });
  let screen = "";
  output.on("data", (chunk) => { screen = (screen + chunk).slice(-200_000); });
  const stdin = vi.spyOn(process, "stdin", "get").mockReturnValue(input as any);
  const stdout = vi.spyOn(process, "stdout", "get").mockReturnValue(output as any);
  vi.stubEnv("HOME", dir);
  const pause = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));
  const press = async (key: string) => { input.write(key); await pause(150); };
  const type = async (text: string) => { for (const key of text) { input.write(key); await pause(4); } await pause(150); };
  const shows = async (text: string) => { for (let i = 0; i < 300 && !screen.includes(text); i++) await pause(30); expect(screen).toContain(text); };
  const saved = () => JSON.parse(readFileSync(configPath, "utf8"));
  const down = "\x1b[B", enter = "\r";
  try {
    const session = runTui({ root: repo, branch: "main", store, config, engine, dataDir: dir, configPath });
    await pause(300);

    await type("/login\r");
    await shows("Not signed in:");
    await press("\x1b");

    // The CLI's own sign-in, run with the terminal handed over.
    screen = "";
    await type("/login claude\r");
    await shows("Sign in with a Claude subscription");
    await press(enter);
    await shows("claude: signed in");
    expect(argsOf("claude")).toContain("auth login --claudeai");

    screen = "";
    await type("/logout claude\r");
    await shows("for the whole computer");
    await press(down); await press(enter);
    await shows("claude: not signed in");

    // A pasted key is drawn as dots and kept outside the configuration.
    screen = "";
    await type("/login claude\r");
    await shows("Sign in with a Claude subscription");
    await type("Paste"); await press(enter);
    await shows("Claude Code · API key");
    await type("sk-test-TOPSECRET42");
    await press(enter);
    await shows("claude: configured · API key kept by NEXUS");
    expect(screen).not.toContain("TOPSECRET");
    expect(storedKeys("claude").ANTHROPIC_API_KEY).toBe("sk-test-TOPSECRET42");
    expect(readFileSync(configPath, "utf8")).not.toContain("TOPSECRET");
    await press("\x1b");

    screen = "";
    await type("/resume\r");
    await shows("add a greeting");
    await press("r");
    await type("greeting"); await press(enter);
    await shows("Named greeting");
    await press(enter);
    await shows("Mode: Merge Review");
    expect(sent).toContainEqual({ type: "open", runId: "run-cccc" });

    screen = "";
    await type("/diff run-cccc\r");
    await shows("+hello");
    await type("/copy\r");
    await shows("line(s)");
    expect(readFileSync(join(bin, "clipboard"), "utf8")).toContain("+hello");

    screen = "";
    await type("/permissions\r");
    await shows("What each role may do:");
    await press("a");
    await type("Read"); await press(enter);
    await shows("Read is allowed");
    expect(saved().permissions.autoAllowTools).toEqual(["Read"]);

    screen = "";
    await type("/hooks\r");
    await shows("Names only");
    await type("/keymap\r");
    await shows("ctrl+k");
    await press("\x0b"); // ctrl+k
    await shows("Shift+Tab switches");

    await type("/theme light\r");
    expect(saved().theme).toBe("light");
    await type("/statusline\r");
    await type("usage"); await press(enter);
    expect(saved().statusline).toEqual(["agents", "worktrees", "slots", "memory", "cpu", "context", "branch"]);
    await press("\x1b");

    screen = "";
    await type("/doctor\r");
    await shows("llama-server");

    screen = "";
    await type("/init\r");
    await shows("maintainer");
    await press("\x1b");

    screen = "";
    await type("/rewind\r");
    await shows("Adds a commit");
    await press(down); await press(enter);
    await shows("Reverted merge");

    screen = "";
    await type("/delete run-cccc\r");
    await shows("Delete run run-cccc");
    await press(down); await press(enter);
    await shows("Deleted run");
    expect(store.run("run-cccc")).toBeUndefined();

    screen = "";
    await type("/clear\r");
    await shows("shared memory is kept");
    await type("/quit\r");
    await session;
  } finally {
    stdin.mockRestore();
    stdout.mockRestore();
  }
}, 90_000);

test("deleting a run cannot remove a repurposed checkout or a similarly named user branch", async () => {
  const run = mergedRun("guard123");
  const path = join(repo, ".worktrees", "guard123-one");
  git("worktree", "add", "-q", "-b", "nexus/guard123/one", path);
  git("branch", "nexus/guard123/personal");
  store.trackTree(run.runId, "one", repo, path, "nexus/guard123/one", run.baseCommit);
  git("-C", path, "checkout", "-qb", "personal");
  writeFileSync(join(path, "notes.txt"), "keep");
  await expect(removeRun(store, run)).rejects.toThrow(/ownership changed/);
  expect(readFileSync(join(path, "notes.txt"), "utf8")).toBe("keep");
  expect(store.run(run.runId)?.status).toBe("MERGED");
  git("-C", path, "checkout", "-q", "nexus/guard123/one");
  await removeRun(store, run);
  expect(git("branch", "--list", "nexus/*")).toContain("nexus/guard123/personal");
});

test("rewind cannot revert an unrelated branch switched after confirmation opened", async () => {
  const run = mergedRun("guard234");
  const found = (await lastMerge(store, repo))!;
  git("checkout", "-qb", "different");
  await expect(revertMerge(store, run, found.commit)).rejects.toThrow(/changed/);
  expect(existsSync(join(repo, "hello.txt"))).toBe(true);
});

test("a failed key submission never echoes diagnostic secrets and damaged keys are not overwritten", async () => {
  fake("codex", 'cat >/dev/null; echo "not a valid key: secret-fragment" >&2; exit 1');
  await expect(sendKey("codex", ["login", "--with-api-key"], "not-a-real-key")).rejects.toThrow(/^codex did not accept the key \(1\)$/);
  const file = join(dir, "keys.json");
  writeFileSync(file, '{"claude": "secret-fragment"', { mode: 0o600 });
  expect(() => saveKey("claude", "ANTHROPIC_API_KEY", "another-test-key")).toThrow(/^Cannot read keys\.json/);
  expect(readFileSync(file, "utf8")).toContain("secret-fragment");
});

test("a side check whose agent is out of limit is handed to another", async () => {
  const run = mergedRun("run-dddd");
  // One stand-in for every CLI: codex answers with its limit, the others review.
  const adapter: AgentAdapter = {
    cli: "codex",
    command: (request) => ({ cmd: "sh", args: ["-c", `echo '{"limit":${request.role.cli === "codex"}}'`] }),
    parse: (line) => line.limit ? [{ type: "error", message: "usage limit", rateLimited: true }] : [{ type: "done", text: "looks right" }],
  };
  const result = await checkChange("review", { cli: "codex" }, repo, Config.parse({}), store, run, undefined, adapter, async () => ["claude"]);
  expect(result).toEqual({ text: "looks right", by: "claude — codex hit its limit" });
  expect(store.recentMemory(5, repo).at(-1)).toMatchObject({ author: "claude" });
  expect(git("worktree", "list").split("\n")).toHaveLength(1);
});
