import { execFileSync } from "node:child_process";
import { chmodSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, expect, test } from "vitest";
import type { AgentAdapter } from "@nexus/adapters";
import { runPlan } from "@nexus/core";
import { Config, type TaskSpec } from "@nexus/protocol";
import { Store } from "@nexus/storage";

let repo: string;
let logs: string;
let store: Store;
const git = (...args: string[]) => execFileSync("git", args, { cwd: repo, encoding: "utf8" }).trim();

beforeEach(() => {
  repo = mkdtempSync(join(tmpdir(), "nexus-repo-"));
  logs = mkdtempSync(join(tmpdir(), "nexus-logs-"));
  store = new Store(":memory:"); // one store = the one shared memory across runs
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

/** Runs the task prompt's first line, then emits a completion event (memory lines never reach sh). */
const worker = (): AgentAdapter => ({
  cli: "claude",
  command: ({ prompt }) => ({ cmd: "sh", args: ["-c", `${prompt.split("\n")[0]} && echo '{"ok":true}'`] }),
  parse: (m) => (m.ok ? [{ type: "done" }] : []),
});

const run = (tasks: Partial<TaskSpec>[], adapters: Partial<Record<string, AgentAdapter>>, config = Config.parse({})) =>
  runPlan({
    repo, goal: "test goal", logDir: logs, merge: true, config, store,
    plan: { tasks: tasks.map((t) => ({ title: t.id!, role: "backend", paths: [`${t.id}/**`], dependsOn: [], ...t }) as TaskSpec) },
    adapters: adapters as any,
  });

test("memory rows round-trip oldest-first and are bounded by content length", () => {
  store.addMemory("r1", "a", "claude", "x".repeat(1000));
  store.addMemory("r1", "b", "codex", "second");
  const rows = store.recentMemory();
  expect(rows).toHaveLength(2);
  expect(rows[0].taskId).toBe("a");
  expect(rows[1]).toMatchObject({ runId: "r1", author: "codex", content: "second" });
  expect(rows[0].content).toHaveLength(600); // prompt pastes stay bounded
  expect(store.recentMemory(1)).toHaveLength(1);
});

test("the shared memory carries the goal, successes and failures to later agents", async () => {
  const first = await run([{ id: "a", prompt: "mkdir a && echo hi > a/f" }], { claude: worker(), opencode: worker() });
  expect(first.tasks.a).toBe("DONE");

  const failing: AgentAdapter = { cli: "claude", command: () => ({ cmd: "sh", args: ["-c", "echo boom >&2; exit 3"] }), parse: () => [] };
  const second = await run([{ id: "b", prompt: "x" }], { claude: failing, opencode: failing });
  expect(second.tasks.b).toBe("FAILED");

  let prompt = "";
  const spy: AgentAdapter = { cli: "claude", command: (r) => { prompt = r.prompt; return { cmd: "sh", args: ["-c", `: && echo '{"ok":true}'`] }; }, parse: (m) => (m.ok ? [{ type: "done" }] : []) };
  // The spy changes no files, so the run fails at the boundary gate — the memory assertions are on its prompt.
  const third = await run([{ id: "c", prompt: ":" }], { claude: spy, opencode: spy });
  expect(prompt).toContain("SHARED MEMORY");
  expect(prompt).toContain("goal: test goal");
  expect(prompt).toContain("[claude/a] a: changed a/f"); // what the first agent produced
  expect(prompt).toContain("[claude/b] b FAILED: exit 3"); // so the next agent does not retry blindly
  expect(third.tasks.c).toBe("FAILED");
});
