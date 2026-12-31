import { execFileSync } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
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

// The task prompt is a shell script; the fake agent runs it and leaves changes uncommitted.
const fake: AgentAdapter = {
  cli: "claude",
  command: ({ prompt }) => ({ cmd: "sh", args: ["-c", `${prompt.split("\n")[0]} && echo '{"ok":true}'`] }),
  parse: (m) => (m.ok ? [{ type: "done" }] : []),
};

const run = (tasks: Partial<TaskSpec>[]) => runPlan({
  repo, goal: "test", logDir: logs, merge: true,
  plan: { tasks: tasks.map((t) => ({ title: t.id!, role: "backend", paths: [`${t.id}/**`], dependsOn: [], ...t }) as TaskSpec) },
  config: Config.parse({}), store: new Store(":memory:"), adapters: { claude: fake, opencode: fake },
});

test("parallel tasks and a dependent task merge into main and are pruned", async () => {
  const report = await run([
    { id: "a", prompt: "mkdir a && echo 1 > a/f" },
    { id: "b", prompt: "mkdir b && echo 2 > b/f" },
    { id: "c", prompt: "mkdir c && cat a/f b/f > c/f", dependsOn: ["a", "b"] },
  ]);
  expect(report.error).toBeUndefined();
  expect(readFileSync(join(repo, "c/f"), "utf8")).toBe("1\n2\n");
  expect(git("worktree", "list").split("\n")).toHaveLength(1);
  expect(git("branch", "--list", "nexus/*")).toBe("");
});

test("an out-of-bounds edit blocks the merge and cancels dependents", async () => {
  const report = await run([
    { id: "a", prompt: "echo bad >> README.md" },
    { id: "b", prompt: "mkdir b && echo 2 > b/f", dependsOn: ["a"] },
  ]);
  expect(report.tasks).toEqual({ a: "FAILED", b: "CANCELLED" });
  expect(report.merged).toBe(false);
  expect(readFileSync(join(repo, "README.md"), "utf8")).toBe("hi\n");
  expect(existsSync(join(repo, "b"))).toBe(false);
});

test("worktrees get the ignored files they need, never anything git would commit", async () => {
  writeFileSync(join(repo, ".gitignore"), ".env*\nnode_modules/\n");
  git("add", ".gitignore"); git("commit", "-qm", "ignore");
  writeFileSync(join(repo, ".env.local"), "KEY=1\n");
  writeFileSync(join(repo, "local.txt"), "not ignored\n");
  mkdirSync(join(repo, "node_modules"));
  writeFileSync(join(repo, "node_modules/dep"), "dep\n");
  const sourceOnly = "git -C \"$PWD\" status --porcelain >/dev/null";
  git("stash", "push", "-u", "--", "local.txt"); git("stash", "drop", "-q");
  const report = await runPlan({
    repo, goal: "test", logDir: logs, merge: true, store: new Store(":memory:"),
    plan: { tasks: [{ id: "a", title: "a", role: "backend", dependsOn: [], paths: ["a/**"],
      prompt: `${sourceOnly} && mkdir a && cat .env.local node_modules/dep > a/f` }] },
    config: Config.parse({ bootstrapCopy: [".env*"], bootstrapLink: ["node_modules"] }), adapters: { claude: fake },
  });
  expect(report.error).toBeUndefined();
  expect(readFileSync(join(repo, "a/f"), "utf8")).toBe("KEY=1\ndep\n");
  expect(git("ls-files")).toBe(".gitignore\nREADME.md\na/f"); // neither the secret nor the link was committed
  expect(readFileSync(join(repo, "node_modules/dep"), "utf8")).toBe("dep\n"); // removing the worktree left the source alone
});

test("worktrees get the ignored files they need, never anything git would commit", async () => {
  writeFileSync(join(repo, ".gitignore"), ".env*\nnode_modules/\n");
  git("add", ".gitignore");
  git("commit", "-qm", "ignore");
  writeFileSync(join(repo, ".env.local"), "KEY=1\n");
  mkdirSync(join(repo, "node_modules"));
  writeFileSync(join(repo, "node_modules/dep"), "dep\n");
  const report = await runPlan({
    repo, goal: "test", logDir: logs, merge: true, store: new Store(":memory:"),
    plan: { tasks: [{ id: "a", title: "a", role: "backend", dependsOn: [], paths: ["a/**"],
      prompt: "mkdir a && cat .env.local node_modules/dep > a/f" }] },
    config: Config.parse({ bootstrapCopy: [".env*"], bootstrapLink: ["node_modules"] }), adapters: { claude: fake },
  });
  expect(report.error).toBeUndefined();
  expect(readFileSync(join(repo, "a/f"), "utf8")).toBe("KEY=1\ndep\n");
  expect(git("ls-files")).toBe(".gitignore\nREADME.md\na/f"); // neither the secret nor the link was committed
  expect(readFileSync(join(repo, "node_modules/dep"), "utf8")).toBe("dep\n"); // removing the worktree left the source alone
});
