import type { DatabaseSync } from "node:sqlite";
import { Config, type RunRecord, type RunStatus, type TaskRecord, type TaskStatus } from "@nexus/protocol";

export interface TreeRow {
  path: string;
  branch: string;
  root: string;
  taskId: string;
  runId: string;
  state: "ACTIVE" | "MERGED" | "DIRTY" | "MISSING" | "REMOVED";
}

const optionalString = (v: unknown) => v == null ? undefined : String(v);
const optionalNumber = (v: unknown) => v == null ? undefined : Number(v);

/** Passed/total as the usual test runners print it (vitest, jest, node:test, pytest, mocha). */
export function testCounts(output: string): string | undefined {
  const text = output.replace(/\x1b\[[0-9;]*m/g, "");
  const last = (re: RegExp) => [...text.matchAll(re)].at(-1);
  const vitest = last(/^\s*Tests\s+(?:\d+ failed \| )?(\d+) passed(?: \| \d+ \w+)* \((\d+)\)/gm);
  if (vitest) return `${vitest[1]}/${vitest[2]}`;
  const jest = last(/^Tests:\s+.*?(\d+) passed, (\d+) total/gm);
  if (jest) return `${jest[1]}/${jest[2]}`;
  const tap = last(/^(?:#|ℹ) tests (\d+)[\s\S]*?^(?:#|ℹ) pass (\d+)/gm);
  if (tap) return `${tap[2]}/${tap[1]}`;
  const passed = last(/(\d+) (?:passed|passing)\b/g);
  if (!passed) return;
  const failed = Number(last(/(\d+) (?:failed|failing)\b/g)?.[1] ?? 0);
  return `${passed[1]}/${Number(passed[1]) + failed}`;
}

export function loadRun(db: DatabaseSync, runId: string): RunRecord | undefined {
  const r = db.prepare("SELECT * FROM runs WHERE run_id=? AND config_json IS NOT NULL").get(runId);
  if (!r) return;
  const config = Config.parse(JSON.parse(String(r.config_json)));
  const rows = db.prepare(`
    SELECT t.*,u.input,u.output,u.cost FROM tasks t LEFT JOIN (
      SELECT task_id, SUM(input_tokens) input, SUM(output_tokens) output, SUM(cost_usd) cost
      FROM usage_events WHERE run_id=? GROUP BY task_id
    ) u ON t.task_id=u.task_id WHERE t.run_id=? ORDER BY t.rowid`).all(runId, runId);
  const latest = (kind: string) => new Map(db.prepare("SELECT task_id, payload_json FROM events WHERE run_id=? AND kind=? ORDER BY seq")
    .all(runId, kind).map((e) => [String(e.task_id), JSON.parse(String(e.payload_json))]));
  const agents = latest("agent"), handovers = latest("handover");
  const tasks = rows.map((t): TaskRecord => ({
    effort: agents.get(String(t.task_id))?.effort, account: agents.get(String(t.task_id))?.account,
    replaced: handovers.get(String(t.task_id))?.from,
    id: String(t.task_id), title: String(t.title), role: String(t.role), prompt: String(t.prompt),
    paths: JSON.parse(String(t.allowed_paths_json)), dependsOn: JSON.parse(String(t.depends_on_json)),
    cli: t.assigned_cli as TaskRecord["cli"], model: optionalString(t.assigned_model),
    status: t.status as TaskStatus, detail: optionalString(t.error), updatedAt: Number(t.updated_at),
    worktree: optionalString(t.worktree_path), branch: optionalString(t.branch_name),
    from: optionalString(t.base_commit), commit: optionalString(t.commit_id), files: JSON.parse(String(t.files_json ?? "[]")), approved: !!t.approved,
    pid: optionalNumber(t.pid), exitCode: optionalNumber(t.exit_code), startedAt: optionalNumber(t.started_at),
    input: Number(t.input), output: Number(t.output), cost: optionalNumber(t.cost),
  }));
  const output = db.prepare("SELECT payload_json FROM events WHERE run_id=? AND kind='test_output' ORDER BY seq DESC LIMIT 1").get(runId);
  const testSummary = output && r.tests === "passed" ? testCounts(String(JSON.parse(String(output.payload_json)).result)) : undefined;
  return {
    testSummary,
    runId, root: String(r.repo_root), base: String(r.base_branch), goal: String(r.goal), status: r.status as RunStatus,
    createdAt: Number(r.created_at), finishedAt: optionalNumber(r.finished_at), ownerPid: Number(r.owner_pid),
    head: String(r.head), baseCommit: String(r.base_commit), integration: String(r.integration),
    integrationBranch: `nexus/${runId}/integration`, tests: r.tests as RunRecord["tests"],
    error: optionalString(r.error), tasks, config,
  };
}
