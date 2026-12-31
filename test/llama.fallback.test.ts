import { execFileSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, expect, test } from "vitest";
import type { AgentAdapter } from "@nexus/adapters";
import { runPlan } from "@nexus/core";
import { Config, type TaskSpec } from "@nexus/protocol";
import { Store } from "@nexus/storage";

// The fallback gate: a rate-limited cloud task only swaps to the local CLI when
// llama-server GET /health says the local model can actually serve it (spec §113).

let repo: string;
let logs: string;
const git = (...args: string[]) => execFileSync("git", args, { cwd: repo, encoding: "utf8" }).trim();

beforeEach(() => {
  repo = mkdtempSync(join(tmpdir(), "nexus-llama-repo-"));
  logs = mkdtempSync(join(tmpdir(), "nexus-llama-logs-"));
  git("init", "-q", "-b", "main");
  git("config", "user.email", "test@example.com");
  git("config", "user.name", "test");
  writeFileSync(join(repo, "README.md"), "hi\n");
  git("add", "-A");
  git("commit", "-qm", "init");
});
afterEach(() => {
  rmSync(repo, { recursive: true, force: true });
  rmSync(logs, { recursive: true, force: true });
});

/** Rate-limited on the first CLI; the fallback CLI does the work in the same worktree. */
const limited: AgentAdapter = {
  cli: "claude",
  command: () => ({ cmd: "sh", args: ["-c", "mkdir a && echo partial > a/cloud && echo '{}'"] }),
  parse: () => [{ type: "error", message: "API Error: 429 rate limit", rateLimited: true }],
};
const worker: AgentAdapter = {
  cli: "opencode",
  command: ({ prompt }) => ({ cmd: "sh", args: ["-c", `${prompt.split("\n")[0]} && echo '{"ok":true}'`] }),
  parse: (m: any) => (m.ok ? [{ type: "done" }] : []),
};

const run = (llamaReady: () => Promise<boolean>) => {
  const statuses: string[] = [];
  let attempts = 0;
  const counting = { ...limited, command: (r: any) => { attempts++; return limited.command(r); } };
  return runPlan({
    repo, goal: "test", logDir: logs, merge: true, store: new Store(":memory:"),
    plan: { tasks: [{ id: "a", title: "a", role: "backend", prompt: "grep -q partial a/cloud && echo hi > a/f", paths: ["a/**"], dependsOn: [] }] as TaskSpec[] },
    config: Config.parse({ fallback: { cli: "opencode", autoApprove: true } }),
    adapters: { claude: counting, opencode: worker },
    llamaReady,
    onStatus: (_id, s, d) => statuses.push(`${s}:${d ?? ""}`),
  }).then((report) => ({ report, statuses, attempts }));
};

test("llama-server ready: the rate-limited task falls back to the local CLI and merges", async () => {
  const { report, statuses, attempts } = await run(async () => true);

  expect(report.error).toBeUndefined();
  expect(report.tasks.a).toBe("DONE");
  expect(attempts).toBe(1); // cloud CLI tried once, then abandoned
  expect(statuses).toContain("RUNNING:fallback to opencode");
  expect(report.merged).toBe(true);
}, 20000);

test("llama-server down: the fallback is skipped and the task fails with the reason", async () => {
  const { report, statuses, attempts } = await run(async () => false);

  expect(report.tasks.a).toBe("FAILED");
  expect(attempts).toBe(1); // no blind swap to a dead endpoint
  expect(statuses.some((s) => s.startsWith("RUNNING:fallback"))).toBe(false);
  expect(statuses).toContain("FAILED:API Error: 429 rate limit (llama-server unreachable: fallback skipped)");
  expect(report.merged).toBe(false);
}, 20000);

test("a role routed straight to a local model gets the llama-server provider, not only on fallback", async () => {
  let seen: unknown;
  const spy: AgentAdapter = { ...worker, command: (r) => { seen = r.local; return worker.command(r); } };
  const report = await runPlan({
    repo, goal: "test", logDir: logs, merge: true, store: new Store(":memory:"),
    plan: { tasks: [{ id: "a", title: "a", role: "docs", prompt: "mkdir a && echo hi > a/f", paths: ["a/**"], dependsOn: [] }] as TaskSpec[] },
    config: Config.parse({ llamaEndpoint: "http://127.0.0.1:9999", roles: { docs: { cli: "opencode", model: "nexus-local/small" } } }),
    adapters: { opencode: spy },
  });
  expect(report.tasks.a).toBe("DONE");
  expect(seen).toEqual({ endpoint: "http://127.0.0.1:9999", model: "small" });
}, 20000);
