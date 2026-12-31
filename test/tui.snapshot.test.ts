import { expect, test } from "vitest";
import { Config, type RunRecord, type TaskRecord } from "@nexus/protocol";
import { render, workspace } from "@nexus/tui";

// Rendered screens at the three sizes of spec 4.3, without colour, from a fixed state.
const config = Config.parse({});
const task = (id: string, extra: Partial<TaskRecord>): TaskRecord => ({
  id, title: "認証 API 🚀 " + id, role: "backend", prompt: "p", paths: [`src/${id}/**`], dependsOn: [], cli: "claude",
  status: "DONE", updatedAt: 9000, startedAt: 1000, files: [], input: 1200, output: 300, ...extra,
});
const run: RunRecord = {
  runId: "r1", root: "/repo", base: "main", baseCommit: "a".repeat(40), head: "b".repeat(40), integration: "/repo/.worktrees/r1",
  integrationBranch: "nexus/r1/integration", goal: "ログイン画面を作る 🔐", status: "READY", createdAt: 0, finishedAt: 9000,
  ownerPid: 1, tests: "passed", testSummary: "12/12", config,
  tasks: [
    task("api", { branch: "nexus/r1/api", files: [{ path: "src/api/routes.ts", added: 84, removed: 0, note: "ログイン routes" }] }),
    task("ui", { status: "WAIT_DEP", dependsOn: ["api"], startedAt: undefined }),
  ],
};

test("plan, status, merge and home render the same frames", () => {
  const ui = workspace("/repo", "main", "/repo/config.json", config);
  Object.assign(ui, { now: 10_000, rss: 40 * 1024 * 1024, scanning: false, goal: run.goal, host: "GPU: test" });
  ui.engine = { busy: false, run, pending: [] };
  ui.plan = { tasks: run.tasks };
  for (const screen of ["home", "plan", "status", "merge"] as const) {
    ui.screen = screen;
    for (const [cols, rows] of [[80, 24], [120, 36], [160, 48]]) {
      const text = render(ui, cols, rows, false).lines.map((line) => line.trimEnd()).join("\n");
      expect(text).toMatchSnapshot(`${screen} ${cols}x${rows}`);
    }
  }
});
