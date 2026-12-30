import { execFileSync } from "node:child_process";
import { chmodSync, existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, expect, test } from "vitest";
import type { AgentAdapter } from "@nexus/adapters";
import { runPlan } from "@nexus/core";
import { Config, type TaskSpec } from "@nexus/protocol";
import { Store } from "@nexus/storage";

let repo: string;
let logs: string;
const git = (...args: string[]) => execFileSync("git", args, { cwd: repo, encoding: "utf8" }).trim();

beforeEach(() => {
  repo = mkdtempSync(join(tmpdir(), "nexus-repo-"));
  logs = mkdtempSync(join(tmpdir(), "nexus-logs-"));
  git("init", "-q", "-b", "main");
  git("config", "user.email", "test@example.com");
  git("config", "user.name", "test");
  writeFileSync(join(repo, "README.md"), "hi\n");
  git("add", "-A");
  git("commit", "-qm", "init");
  const hook = join(repo, ".git/hooks/post-checkout"); // stands in for a broken Husky hook
  writeFileSync(hook, "#!/bin/sh\nexit 1\n");
  chmodSync(hook, 0o755);
});
afterEach(() => {
  rmSync(repo, { recursive: true, force: true });
  rmSync(logs, { recursive: true, force: true });
});

/** The prompt is a shell script; only its first line runs, so the trailing instructions are dropped. */
const shell = (extra = ""): AgentAdapter => ({
  cli: "claude",
  command: ({ prompt }) => ({ cmd: "sh", args: ["-c", `${prompt.split("\n")[0]}${extra}`] }),
  parse: () => [],
});

const until = async (check: () => boolean, ms = 8000) => {
  const start = Date.now();
  while (!check()) {
    if (Date.now() - start > ms) return false;
    await new Promise((next) => setTimeout(next, 25));
  }
  return true;
};

/** A pid that has exited but is not yet reaped reads as a zombie; that counts as dead. */
const alive = (pid: number) => {
  try {
    const state = execFileSync("ps", ["-o", "state=", "-p", String(pid)], { encoding: "utf8" }).trim();
    return state !== "" && !state.startsWith("Z");
  } catch {
    return false;
  }
};

const run = (tasks: Partial<TaskSpec>[], config: Config, extra: Partial<Parameters<typeof runPlan>[0]> = {}) =>
  runPlan({
    repo, goal: "test", logDir: logs, merge: true, config, store: new Store(":memory:"),
    plan: { tasks: tasks.map((t) => ({ title: t.id!, role: "backend", paths: [`${t.id}/**`], dependsOn: [], ...t }) as TaskSpec) },
    ...extra,
  });

// A child that outlives its parent unless the whole group is signalled.
const sleeper = (pidFile: string) =>
  shell(`; sleep 120 & echo $! > "${pidFile}"; wait`);

test("a timeout kills the spawned process tree, not just the direct child", async () => {
  const pidFile = join(logs, "sleep.pid");
  const statuses: string[] = [];
  const report = await run([{ id: "a", prompt: ":" }],
    Config.parse({ taskTimeoutMs: 400 }),
    { adapters: { claude: sleeper(pidFile), opencode: sleeper(pidFile) }, onStatus: (_id, s, d) => statuses.push(`${s}:${d ?? ""}`) });

  expect(report.tasks.a).toBe("FAILED");
  expect(statuses).toContain("FAILED:timed out after 400 ms");
  expect(report.merged).toBe(false);

  const pid = Number(readFileSync(pidFile, "utf8").trim());
  expect(pid).toBeGreaterThan(0);
  expect(await until(() => !alive(pid))).toBe(true); // the `sleep` grandchild died too
}, 20000);

test("aborting mid-run stops the task and kills its process", async () => {
  const pidFile = join(logs, "abort.pid");
  const controller = new AbortController();
  const statuses: string[] = [];
  const pending = run([{ id: "a", prompt: ":" }],
    Config.parse({}),
    { adapters: { claude: sleeper(pidFile), opencode: sleeper(pidFile) }, signal: controller.signal,
      onStatus: (_id, s, d) => statuses.push(`${s}:${d ?? ""}`) });

  // Abort only once the agent process exists, so the kill path is the one under test.
  expect(await until(() => existsSync(pidFile))).toBe(true);
  controller.abort();
  const report = await pending;

  expect(report.tasks.a).toBe("FAILED");
  expect(statuses).toContain("FAILED:aborted");
  const pid = Number(readFileSync(pidFile, "utf8").trim());
  expect(await until(() => !alive(pid))).toBe(true);
}, 20000);

test("a rate-limited task falls back to the configured local CLI and still merges", async () => {
  const limited: AgentAdapter = {
    cli: "claude",
    command: () => ({ cmd: "sh", args: ["-c", "echo '{}'"] }),
    parse: () => [{ type: "error", message: "API Error: 429 rate limit", rateLimited: true }],
  };
  const worker = shell(` && echo '{"ok":true}'`);
  worker.parse = (m: any) => (m.ok ? [{ type: "done" }] : []);
  const statuses: string[] = [];
  let attempts = 0;
  const counting = { ...limited, command: (r: any) => { attempts++; return limited.command(r); } };

  const report = await run([{ id: "a", prompt: "mkdir a && echo hi > a/f" }],
    Config.parse({ fallback: { cli: "opencode", autoApprove: true } }),
    { adapters: { claude: counting, opencode: worker }, llamaReady: async () => true, onStatus: (_id, s, d) => statuses.push(`${s}:${d ?? ""}`) });

  expect(report.error).toBeUndefined();
  expect(report.tasks.a).toBe("DONE");
  expect(attempts).toBe(1); // the cloud CLI was tried once, then abandoned
  expect(statuses).toContain("RUNNING:fallback to opencode");
  expect(readFileSync(join(repo, "a/f"), "utf8")).toBe("hi\n");
  expect(report.merged).toBe(true);
});

test("without a fallback a rate-limited task fails instead of retrying", async () => {
  const limited: AgentAdapter = {
    cli: "claude",
    command: () => ({ cmd: "sh", args: ["-c", "echo '{}'"] }),
    parse: () => [{ type: "error", message: "API Error: 429 rate limit", rateLimited: true }],
  };
  const statuses: string[] = [];
  const report = await run([{ id: "a", prompt: "mkdir a" }],
    Config.parse({}),
    { adapters: { claude: limited, opencode: limited }, onStatus: (_id, s, d) => statuses.push(`${s}:${d ?? ""}`) });

  expect(report.tasks.a).toBe("FAILED");
  expect(statuses).toContain("FAILED:API Error: 429 rate limit");
  expect(statuses.filter((s) => s.startsWith("RUNNING"))).toHaveLength(1); // one attempt, no fallback
  expect(report.merged).toBe(false);
});
