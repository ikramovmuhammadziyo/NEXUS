import { execFileSync } from "node:child_process";
import { chmodSync, existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { PassThrough } from "node:stream";
import { afterEach, beforeEach, expect, test, vi } from "vitest";
import {
  addAccount, agentEnv, childEnv, claudeLimits, codexLimits, dropAccount, listAccounts, readLimits, resetTime, saveKey,
  storedKeys, useAccountDir, useKeyFile, type AgentAdapter,
} from "@nexus/adapters";
import { liveProbe, runPlan, type EnginePort } from "@nexus/core";
import { Config, type CliName, type Plan } from "@nexus/protocol";
import { Store } from "@nexus/storage";
import { runTui } from "@nexus/tui";

let dir: string, repo: string, bin: string, store: Store;
const git = (...args: string[]) => execFileSync("git", args, { cwd: repo, encoding: "utf8" }).trim();

/** Stand-ins for the CLIs: each keeps its sign-in in the home it is pointed at, as the real ones do. */
function fake(name: string, body: string) {
  writeFileSync(join(bin, name), `#!/bin/sh\nhere="$(dirname "$0")"\n${body}\n`);
  chmodSync(join(bin, name), 0o755);
}
const home = (cli: CliName, account?: string) => account ? join(dir, "accounts", cli, account) : bin;
const signIn = (cli: CliName, account?: string) => writeFileSync(join(home(cli, account), cli + ".in"), "");
const used = (account: string | undefined, percent: number) => writeFileSync(join(home("codex", account), "used"), String(percent));

beforeEach(() => {
  dir = realpathSync(mkdtempSync(join(tmpdir(), "nexus-acc-")));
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
  useAccountDir(join(dir, "accounts"));
  fake("codex", `home="\${CODEX_HOME:-$here}"
case "$*" in
  --version) echo "codex 1.0.0";;
  "login status") test -f "$home/codex.in";;
  login) touch "$home/codex.in";;
  app-server) while read -r line; do case "$line" in
    *'"initialize"'*) echo '{"id":1,"result":{}}';;
    *rateLimits*) echo "{\\"id\\":2,\\"result\\":{\\"accountId\\":\\"$home\\",\\"rateLimits\\":{\\"primary\\":{\\"usedPercent\\":$(cat "$home/used" 2>/dev/null || echo 10),\\"windowDurationMins\\":300,\\"resetsAt\\":$(($(date +%s) + 3600))}}}}";;
  esac; done;;
esac`);
  fake("claude", `home="\${CLAUDE_CONFIG_DIR:-$here}"
case "$*" in
  --version) echo "2.0.0";;
  "auth status") test -f "$home/claude.in" && echo "{\\"loggedIn\\":true,\\"email\\":\\"$home\\"}";;
  "auth login"*) touch "$home/claude.in";;
  "auth logout") echo "$home" >> "$here/logouts"; rm -f "$home/claude.in";;
  "-p /usage"*) test -f "$home/claude.in" && printf '%s\\n' '{"num_turns":0,"result":"Current session: 25% used · resets 11:59pm (UTC)\\nCurrent week (all models): 34% used"}';;
esac`);
  fake("opencode", `case "$*" in --version) echo "2.0.0";; "auth list") echo "No authenticated integrations";; esac`);
  fake("qwen", `echo "1.0.0"`);
  vi.stubEnv("PATH", bin + ":" + process.env.PATH);
  for (const name of ["ANTHROPIC_API_KEY", "ANTHROPIC_AUTH_TOKEN", "OPENAI_API_KEY", "CODEX_API_KEY", "CODEX_HOME", "CLAUDE_CONFIG_DIR"])
    vi.stubEnv(name, "");
});
afterEach(() => {
  store.close();
  useKeyFile(undefined);
  useAccountDir(undefined);
  vi.unstubAllEnvs();
  rmSync(dir, { recursive: true, force: true });
});

test("an added account is its own home, with its own keys and none of the first one's", () => {
  vi.stubEnv("HOME", dir);
  mkdirSync(join(dir, ".claude", "skills"), { recursive: true });
  writeFileSync(join(dir, ".claude", "settings.json"), "{}");
  addAccount("claude", "work");
  const work = home("claude", "work");
  expect(statSync(work).mode & 0o777).toBe(0o700);
  expect(lstatSync(join(work, "skills")).isSymbolicLink()).toBe(true);
  // Settings can carry a key that would override the account's own sign-in.
  expect(existsSync(join(work, "settings.json"))).toBe(false);
  expect(listAccounts("claude")).toEqual(["work"]);
  expect(() => addAccount("claude", "work")).toThrow(/already/);
  for (const bad of ["main", "../x", "A B", ""]) expect(() => addAccount("claude", bad)).toThrow(/Name an account/);

  vi.stubEnv("ANTHROPIC_API_KEY", "sk-from-the-shell-123");
  saveKey("claude", "ANTHROPIC_AUTH_TOKEN", "token-of-main-123456");
  expect(childEnv("claude").ANTHROPIC_API_KEY).toBe("sk-from-the-shell-123");
  const env = childEnv("claude", undefined, "work");
  expect(env.CLAUDE_CONFIG_DIR).toBe(work);
  expect(env.ANTHROPIC_API_KEY).toBeUndefined();
  expect(env.ANTHROPIC_AUTH_TOKEN).toBeUndefined();
  saveKey("claude", "ANTHROPIC_API_KEY", "sk-of-work-1234567", "work");
  expect(childEnv("claude", undefined, "work").ANTHROPIC_API_KEY).toBe("sk-of-work-1234567");
  expect(storedKeys("claude")).toEqual({ ANTHROPIC_AUTH_TOKEN: "token-of-main-123456" });

  // The role names the account; a role's own env references stay with the first one.
  const role = { cli: "claude" as const, account: "work", env: { ANTHROPIC_API_KEY: "env:MISSING_VARIABLE" } };
  expect(agentEnv("claude", { role }).CLAUDE_CONFIG_DIR).toBe(work);
  expect(() => childEnv("claude", undefined, "gone")).toThrow(/Add it with \/login/);

  dropAccount("claude", "work");
  expect(listAccounts("claude")).toEqual([]);
  expect(existsSync(join(dir, ".claude", "skills"))).toBe(true);
});

test("limits are read the way each CLI words them", async () => {
  const now = new Date(2026, 11, 31, 18, 0).getTime();
  expect(claudeLimits("Current session: 25% used · 1h 2m of 5h · resets Dec 31 at 10:10pm (Asia/Tashkent)\n" +
    "Current week (all models): 100% used · day 2 of 7 · resets Jan 6, 2027 at 3pm (Asia/Tashkent)\nCurrent week (Fable): 3% used", now)).toEqual([
    { window: "five_hour", utilization: 0.25, resetsAt: new Date(2026, 11, 31, 22, 10).getTime() },
    { window: "seven_day", utilization: 1, resetsAt: new Date(2027, 0, 6, 15, 0).getTime() },
  ]);
  expect(claudeLimits("Total cost: $0.0000")).toEqual([]);
  expect(resetTime("9am", now)).toBe(new Date(2027, 0, 1, 9, 0).getTime());

  expect(codexLimits({ rateLimits: { primary: { usedPercent: 100, windowDurationMins: 300, resetsAt: 1798725534 },
    secondary: { usedPercent: 37, windowDurationMins: 10080, resetsAt: 1799202023 } } })).toEqual([
    { window: "five_hour", utilization: 1, resetsAt: 1798725534000 },
    { window: "seven_day", utilization: 0.37, resetsAt: 1799202023000 },
  ]);

  addAccount("codex", "second");
  used("second", 64);
  expect((await readLimits("codex", "second"))?.limits).toMatchObject([{ window: "five_hour", utilization: 0.64 }]);
  signIn("claude");
  expect((await readLimits("claude"))?.limits.map((l) => l.utilization)).toEqual([0.25, 0.34]);
}, 30_000);

const plan: Plan = { tasks: [{ id: "a", title: "write a", role: "backend", prompt: "write", paths: ["a/**"], dependsOn: [] }] };
/** A worker that is out of limit in the homes named, and writes a file elsewhere. */
const worker = (cli: CliName, limitedIn: (account: string) => boolean, tried: string[], prompts: string[] = []): AgentAdapter => ({
  cli,
  command: ({ prompt, role }) => {
    const account = role.account ?? "main";
    tried.push(`${cli}:${account}`);
    prompts.push(prompt);
    return { cmd: "sh", args: ["-c", limitedIn(account) ? `echo '{"limit":true}'`
      : `mkdir -p a && echo by-${account} >> a/f && echo '{"ok":true}'`] };
  },
  parse: (m) => m.limit ? [{ type: "error", message: "You've hit your usage limit", rateLimited: true }]
    : m.ok ? [{ type: "done", text: "a/f — done" }] : [],
});
const go = (config: Config, tried: string[], limitedIn: (seat: string) => boolean, prompts?: string[]) => runPlan({
  repo, goal: "goal", plan, config, store, logDir: join(dir, "logs"), merge: false, probe: liveProbe,
  adapters: {
    codex: worker("codex", (a) => limitedIn("codex:" + a), tried, prompts),
    claude: worker("claude", (a) => limitedIn("claude:" + a), tried, prompts),
  },
  readyAgents: async () => ["codex", "claude"],
});
const settings = { enabledAgents: ["codex", "claude"] as CliName[], maxRetries: 0, roles: { backend: { cli: "codex" as const, model: "gpt-x" } } };

test("a limit moves the work to the next account of the same agent, then to another agent", async () => {
  for (const name of ["second", "third"]) { addAccount("codex", name); signIn("codex", name); }
  addAccount("codex", "asleep"); // added, never signed in
  used("third", 100);
  const tried: string[] = [], prompts: string[] = [];
  const first = await go(Config.parse(settings), tried, (seat) => seat === "codex:main", prompts);
  expect(first.tasks).toEqual({ a: "DONE" });
  // "asleep" has no sign-in and "third" no limit left, so neither is even started.
  expect(tried).toEqual(["codex:main", "codex:second"]);
  const task = store.run(first.runId)!.tasks[0]!;
  expect(task).toMatchObject({ cli: "codex", account: "second", model: "gpt-x", replaced: { cli: "codex", model: "gpt-x" } });
  expect(prompts[1]).toContain("Another agent began this task here");
  expect(prompts[1]).toContain('codex (gpt-x) hit its limit on "write a"; codex · second (gpt-x) is taking over.');

  // The first account is remembered as out of limit, so the next task does not knock on it.
  tried.length = 0;
  expect((await go(Config.parse(settings), tried, () => false)).tasks).toEqual({ a: "DONE" });
  expect(tried).toEqual(["codex:second"]);

  // The last codex account runs out in the middle of a task: the agent with limit left takes over.
  tried.length = 0;
  const last = await go(Config.parse(settings), tried, (seat) => seat.startsWith("codex:"));
  expect(last.tasks).toEqual({ a: "DONE" });
  expect(tried).toEqual(["codex:second", "claude:main"]);

  // Every codex account is checked before it is tried, and one with no limit left is not started.
  tried.length = 0;
  store.setLimits("codex@second", []);
  used("second", 100);
  expect((await go(Config.parse(settings), tried, () => false)).tasks).toEqual({ a: "DONE" });
  expect(tried).toEqual(["claude:main"]);
}, 60_000);

test("with auto-switch off a limit goes straight to another agent", async () => {
  addAccount("codex", "second");
  signIn("codex", "second");
  const tried: string[] = [];
  const report = await go(Config.parse({ ...settings, switchAccounts: false }), tried, (seat) => seat === "codex:main");
  expect(report.tasks).toEqual({ a: "DONE" });
  expect(tried).toEqual(["codex:main", "claude:main"]);
}, 30_000);

test("/login adds a second account, shows what it has left and removes it", async () => {
  const configPath = join(dir, "config.json");
  const config = Config.parse({});
  writeFileSync(configPath, JSON.stringify(config));
  const engine: EnginePort = { persistent: false, send: async () => ({ busy: false, pending: [] }), subscribe: () => () => {}, close: () => {} };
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
  const down = "\x1b[B", enter = "\r";
  try {
    const session = runTui({ root: repo, branch: "main", store, config, engine, dataDir: dir, configPath });
    await pause(300);

    await type("/login claude\r");
    await shows("Add another account");
    await type("Add another"); await press(enter);
    await shows("New claude account");
    await type("work"); await press(enter);
    await shows("Sign in · Claude Code · work");
    screen = "";
    await press(enter);
    await shows("claude · work: signed in");
    expect(existsSync(join(home("claude", "work"), "claude.in"))).toBe(true);
    expect(existsSync(join(bin, "claude.in"))).toBe(false); // the first account was not touched
    await shows("└ work");
    await shows("used 5h 25% · week 34%");
    expect(screen).not.toContain("@");

    await press("a");
    await shows("auto-switch: off");
    expect(JSON.parse(readFileSync(configPath, "utf8")).switchAccounts).toBe(false);

    screen = "";
    await press("x"); // the cursor rests on the account just added
    await shows("Signs this account out");
    await press(down); await press(enter);
    await shows("Removed claude · work");
    expect(listAccounts("claude")).toEqual([]);
    expect(readFileSync(join(bin, "logouts"), "utf8").trim()).toBe(home("claude", "work"));

    await press("\x1b");
    await type("/quit\r");
    await session;
  } finally {
    stdin.mockRestore();
    stdout.mockRestore();
  }
}, 60_000);
