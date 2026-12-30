import { mkdirSync } from "node:fs";
import { dirname } from "node:path";
import { DatabaseSync } from "node:sqlite";
import type { AgentEvent, PermissionDecision, PermissionRequest, TaskSpec, TaskStatus } from "@nexus/protocol";

const SCHEMA = `
CREATE TABLE IF NOT EXISTS runs (run_id TEXT PRIMARY KEY, repo_root TEXT, base_branch TEXT, goal TEXT, status TEXT, created_at INTEGER, finished_at INTEGER);
CREATE TABLE IF NOT EXISTS tasks (run_id TEXT REFERENCES runs, task_id TEXT, title TEXT, role TEXT, status TEXT, error TEXT, updated_at INTEGER, PRIMARY KEY (run_id, task_id));
CREATE TABLE IF NOT EXISTS usage_events (id INTEGER PRIMARY KEY, ts_ms INTEGER, cli TEXT, model TEXT, run_id TEXT, task_id TEXT, input_tokens INTEGER, output_tokens INTEGER, cache_read_tokens INTEGER, cache_write_tokens INTEGER, cost_usd REAL);
CREATE INDEX IF NOT EXISTS usage_ts ON usage_events (ts_ms);
CREATE TABLE IF NOT EXISTS memory (id INTEGER PRIMARY KEY AUTOINCREMENT, ts_ms INTEGER, run_id TEXT, task_id TEXT, author TEXT, content TEXT);
CREATE INDEX IF NOT EXISTS memory_ts ON memory (ts_ms);
CREATE TABLE IF NOT EXISTS permission_requests (req_id TEXT PRIMARY KEY, run_id TEXT, task_id TEXT, tool_name TEXT, command_or_path TEXT, decision TEXT, decided_at INTEGER);
CREATE INDEX IF NOT EXISTS permission_run ON permission_requests (run_id);
`;

/** One row of the single shared memory every agent reads and writes. */
export interface MemoryRow { tsMs: number; runId: string; taskId: string; author: string; content: string }

export class Store {
  db: DatabaseSync;

  constructor(path: string) {
    if (path !== ":memory:") mkdirSync(dirname(path), { recursive: true });
    this.db = new DatabaseSync(path);
    this.db.exec("PRAGMA journal_mode=WAL; PRAGMA busy_timeout=5000; PRAGMA foreign_keys=ON;" + SCHEMA);
  }

  createRun(runId: string, repo: string, base: string, goal: string, tasks: TaskSpec[]) {
    this.db.prepare("INSERT INTO runs VALUES (?,?,?,?,'RUNNING',?,NULL)").run(runId, repo, base, goal, Date.now());
    const insert = this.db.prepare("INSERT INTO tasks VALUES (?,?,?,?,'PENDING',NULL,?)");
    for (const t of tasks) insert.run(runId, t.id, t.title, t.role, Date.now());
  }

  finishRun(runId: string, status: string) {
    this.db.prepare("UPDATE runs SET status=?, finished_at=? WHERE run_id=?").run(status, Date.now(), runId);
  }

  setStatus(runId: string, taskId: string, status: TaskStatus, error: string | null = null) {
    this.db.prepare("UPDATE tasks SET status=?, error=?, updated_at=? WHERE run_id=? AND task_id=?")
      .run(status, error, Date.now(), runId, taskId);
  }

  /** Atomic claim: a single conditional UPDATE, never SELECT then UPDATE. */
  claim(runId: string, taskId: string): boolean {
    this.db.exec("BEGIN IMMEDIATE");
    try {
      const row = this.db.prepare(
        "UPDATE tasks SET status='RUNNING', updated_at=? WHERE run_id=? AND task_id=? AND status IN ('PENDING','WAIT_DEP','WAIT_SLOT') RETURNING task_id",
      ).get(Date.now(), runId, taskId);
      this.db.exec("COMMIT");
      return row !== undefined;
    } catch (error) {
      this.db.exec("ROLLBACK");
      throw error;
    }
  }

  addUsage(cli: string, model: string | undefined, runId: string, taskId: string, u: Extract<AgentEvent, { type: "usage" }>) {
    this.db.prepare("INSERT INTO usage_events VALUES (NULL,?,?,?,?,?,?,?,?,?,?)").run(
      Date.now(), cli, model ?? null, runId, taskId,
      u.inputTokens, u.outputTokens, u.cacheReadTokens, u.cacheWriteTokens, u.costUsd ?? null,
    );
  }

  usageSince(sinceMs: number) {
    return this.db.prepare(
      "SELECT cli, SUM(input_tokens) AS input, SUM(output_tokens) AS output, SUM(cost_usd) AS cost FROM usage_events WHERE ts_ms >= ? GROUP BY cli",
    ).all(sinceMs);
  }

  /** Appends to the one shared memory; every worker and planner sees the same ledger. */
  addMemory(runId: string, taskId: string, author: string, content: string) {
    this.db.prepare("INSERT INTO memory VALUES (NULL,?,?,?,?,?)").run(Date.now(), runId, taskId, author, content.slice(0, 600));
  }

  /** Newest `limit` entries, oldest first, ready to paste into a prompt. */
  recentMemory(limit = 40): MemoryRow[] {
    const rows = this.db.prepare(
      "SELECT ts_ms, run_id, task_id, author, content FROM memory ORDER BY id DESC LIMIT ?",
    ).all(limit) as Array<{ ts_ms: number; run_id: string; task_id: string; author: string; content: string }>;
    return rows.reverse().map((r) => ({ tsMs: r.ts_ms, runId: r.run_id, taskId: r.task_id, author: r.author, content: r.content }));
  }

  /** Audit trail: a cooperative permission request arrives as PENDING (spec §2.3). */
  recordPermission(runId: string, taskId: string, request: PermissionRequest) {
    this.db.prepare("INSERT OR REPLACE INTO permission_requests VALUES (?,?,?,?,?, 'PENDING', NULL)")
      .run(request.reqId, runId, taskId, request.toolName, request.commandOrPath.slice(0, 500));
  }

  /** Closes the audit row with the operator's decision and timestamp. */
  decidePermission(reqId: string, decision: PermissionDecision) {
    this.db.prepare("UPDATE permission_requests SET decision=?, decided_at=? WHERE req_id=?")
      .run(decision, Date.now(), reqId);
  }

  permissionRequests(runId: string): Array<PermissionRequest & { taskId: string; decision: PermissionDecision; decidedAt: number | null }> {
    const rows = this.db.prepare(
      "SELECT req_id, task_id, tool_name, command_or_path, decision, decided_at FROM permission_requests WHERE run_id=? ORDER BY rowid",
    ).all(runId) as Array<{ req_id: string; task_id: string; tool_name: string; command_or_path: string; decision: string; decided_at: number | null }>;
    return rows.map((r) => ({
      reqId: r.req_id, taskId: r.task_id, toolName: r.tool_name, commandOrPath: r.command_or_path,
      options: [], decision: r.decision as PermissionDecision, decidedAt: r.decided_at,
    }));
  }
}
