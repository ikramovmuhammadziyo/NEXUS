import { lstatSync, mkdirSync, readFileSync, realpathSync } from "node:fs";
import { basename, dirname, join, resolve } from "node:path";
import { DatabaseSync, type StatementSync } from "node:sqlite";
import {
  Config, type AgentEvent, type CliName, type FileStat, type PermissionDecision, type PermissionRequest,
  type RoleConfig, type RunRecord, type RunStatus, type TaskSpec, type TaskStatus, type ThinkingPart, type ToolCall,
} from "@nexus/protocol";
import { redact } from "./config.ts";
import { migrate } from "./schema.ts";
import { loadRun, type TreeRow } from "./runs.ts";
import { localSavings, summarizeUsage } from "./usage.ts";

export * from "./config.ts";
export * from "./usage.ts";
export type { TreeRow } from "./runs.ts";
export { testCounts } from "./runs.ts";

export interface MemoryRow { tsMs: number; runId: string; taskId: string; author: string; content: string }

/** Run ownership is checkout-specific. Only memory is shared with all linked Git worktrees. */
export function memoryRoot(root: string) {
  try {
    const pointer = join(root, ".git");
    const marker = lstatSync(pointer);
    if (!marker.isFile() || marker.size > 8192) return root;
    const target = readFileSync(pointer, "utf8").trim().match(/^gitdir: (.+)$/)?.[1];
    if (!target) return root;
    const gitDir = resolve(root, target);
    const common = realpathSync(resolve(gitDir, readFileSync(join(gitDir, "commondir"), "utf8").trim()));
    return basename(common) === ".git" ? dirname(common) : common;
  } catch { return root; } // Non-Git or a submodule with a separate gitdir.
}

export interface ChatTokenUsage {
  inputTokens: number; outputTokens: number;
  cacheReadTokens?: number; cacheWriteTokens?: number;
  costUsd?: number;
}

export interface ChatMessage {
  question: string; agent: string; reply: string; pending: boolean; failed?: boolean;
  parts?: (string | ToolCall | ThinkingPart)[];
  /** The planner seat that answered (after any limit hand-over). */
  cli?: CliName; model?: string; effort?: string;
  startedAt?: number; durationMs?: number;
  usage?: ChatTokenUsage;
}

function serializeTurn(turn: ChatMessage) {
  return JSON.stringify(turn, (_, value) => typeof value === "string" ? redact(value) : value);
}

export class Store {
  readonly db: DatabaseSync;
  readonly directory?: string;
  private statements = new Map<string, StatementSync>();
  private scopes = new Map<string, string>();

  private scope(root: string) {
    if (!this.scopes.has(root)) this.scopes.set(root, memoryRoot(root));
    return this.scopes.get(root)!;
  }

  constructor(path: string) {
    if (path !== ":memory:") {
      this.directory = dirname(resolve(path));
      mkdirSync(this.directory, { recursive: true, mode: 0o700 });
    }
    this.db = new DatabaseSync(path);
    migrate(this.db);
  }

  close() { this.db.close(); }

  chats(root: string, archived = false) {
    return this.sql(`SELECT id runId,title goal,name,updated createdAt,archived,parent,fork_turn FROM chats
      WHERE root=? AND (archived=0 OR ?) ORDER BY updated DESC,rowid DESC`)
      .all(this.scope(root), Number(archived)).map((r) => ({
        parent: r.parent ? String(r.parent) : undefined, forkTurn: r.parent ? Number(r.fork_turn) : undefined,
        runId: String(r.runId), goal: String(r.goal), name: r.name ? String(r.name) : undefined,
        createdAt: Number(r.createdAt), archived: !!r.archived, status: "CHAT" as const,
      }));
  }

  transcript(root: string, id: string): ChatMessage[] {
    return this.sql("SELECT body FROM turns JOIN chats ON chats.id=turns.chat WHERE root=? AND chat=? ORDER BY seq")
      .all(this.scope(root), id).map((r) => {
        const turn = JSON.parse(String(r.body)) as ChatMessage;
        if (turn.pending) return { ...turn, pending: false, failed: true, reply: "Interrupted before the answer was saved." };
        return turn;
      });
  }

  /** Create a copy in one transaction. Imported conversations have no local parent. */
  copyChat(root: string, id: string, turns: ChatMessage[], parent?: string) {
    if (!turns.length || turns.some(turn => turn.pending)) throw new Error("Expected a finished conversation");
    const scope = this.scope(root);
    this.transaction(() => {
      if (parent && !this.sql("SELECT id FROM chats WHERE id=? AND root=?").get(parent, scope))
        throw new Error("Parent chat unavailable for this project");
      this.sql("INSERT INTO chats(id,root,title,updated,parent,fork_turn) VALUES (?,?,?,?,?,?)")
        .run(id, scope, redact(turns[0].question).slice(0, 160), Date.now(), parent ?? null, parent ? turns.length : null);
      const insert = this.sql("INSERT INTO turns(chat,body) VALUES (?,?)");
      for (const turn of turns) insert.run(id, serializeTurn(turn));
    });
  }

  saveTurn(root: string, id: string, turn: ChatMessage, seq?: number) {
    const scope = this.scope(root);
    const body = serializeTurn(turn);
    return this.transaction(() => {
      if (seq === undefined) this.sql("INSERT OR IGNORE INTO chats(id,root,title,updated) VALUES (?,?,?,?)")
        .run(id, scope, redact(turn.question).slice(0, 160), Date.now());
      if (!this.sql("UPDATE chats SET updated=? WHERE root=? AND id=?").run(Date.now(), scope, id).changes)
        throw new Error("Chat unavailable for this project");
      if (seq === undefined) return Number(this.sql("INSERT INTO turns(chat,body) VALUES (?,?)").run(id, body).lastInsertRowid);
      this.sql("UPDATE turns SET body=? WHERE chat=? AND seq=?").run(body, id, seq);
      return seq;
    });
  }

  editChat(root: string, id: string, action: "delete" | "archive" | "rename", value?: string) {
    const where = " WHERE root=? AND id=?";
    const scope = this.scope(root);
    if (action === "delete") this.sql("DELETE FROM chats" + where).run(scope, id);
    else if (action === "archive") this.sql("UPDATE chats SET archived=1-archived" + where).run(scope, id);
    else this.sql("UPDATE chats SET name=?" + where).run(redact(value ?? "").trim() || null, scope, id);
  }

  private sql(query: string) {
    if (!this.statements.has(query)) this.statements.set(query, this.db.prepare(query));
    return this.statements.get(query)!;
  }

  private transaction<T>(fn: () => T): T {
    this.db.exec("BEGIN IMMEDIATE");
    try {
      const result = fn();
      this.db.exec("COMMIT");
      return result;
    } catch (error) {
      this.db.exec("ROLLBACK");
      throw error;
    }
  }

  createRun(runId: string, repo: string, base: string, goal: string, tasks: TaskSpec[],
    config: Config = Config.parse({}), baseCommit = "", integration = "") {
    this.transaction(() => {
      this.sql(`INSERT INTO runs (run_id, repo_root, base_branch, goal, status, created_at, owner_pid,
        base_commit, head, integration, config_json, tests, planner_cli, planner_model)
        VALUES (?,?,?,?,'RUNNING',?,?,?,?,?,?,?,?,?)`)
        .run(runId, repo, base, redact(goal), Date.now(), process.pid, baseCommit, baseCommit, integration,
          JSON.stringify(config), config.testCommand ? "pending" : "unconfigured", config.planner.cli, config.planner.model ?? null);
      const insert = this.sql(`INSERT INTO tasks (run_id,task_id,title,role,status,updated_at,prompt,allowed_paths_json,
        depends_on_json,assigned_cli,assigned_model) VALUES (?,?,?,?,'PENDING',?,?,?,?,?,?)`);
      for (const t of tasks) {
        const role = config.roles[t.role];
        insert.run(runId, t.id, redact(t.title), t.role, Date.now(), redact(t.prompt), JSON.stringify(t.paths),
          JSON.stringify(t.dependsOn), role?.cli ?? null, role?.model ?? null);
      }
      this.event(runId, "*", "run", { status: "RUNNING" });
      if (integration) this.trackTree(runId, "*", repo, integration, `nexus/${runId}/integration`, baseCommit);
    });
  }

  run(runId: string) { return loadRun(this.db, runId); }

  latest(root: string) {
    const row = this.sql("SELECT run_id FROM runs WHERE repo_root=? AND config_json IS NOT NULL ORDER BY created_at DESC, rowid DESC LIMIT 1").get(root);
    return row ? this.run(String(row.run_id)) : undefined;
  }

  /** Past runs of a workspace, newest first. */
  runs(root: string, limit = 100) {
    return this.sql(`SELECT run_id runId, goal, status, created_at createdAt FROM runs
      WHERE repo_root=? AND config_json IS NOT NULL ORDER BY created_at DESC, rowid DESC LIMIT ?`).all(root, limit)
      .map((r) => ({ runId: String(r.runId), goal: String(r.goal), status: r.status as RunStatus, createdAt: Number(r.createdAt) }));
  }

  /** Removes a run's records. Usage totals and shared memory stay. */
  forget(runId: string) {
    this.transaction(() => {
      for (const table of ["events", "tasks", "worktrees", "permission_requests", "runs"])
        this.sql(`DELETE FROM ${table} WHERE run_id=?`).run(runId);
    });
  }

  unfinished(root: string) {
    return this.sql("SELECT run_id FROM runs WHERE repo_root=? AND status IN ('RUNNING','REVIEWING') AND config_json IS NOT NULL")
      .all(root).map((r) => this.run(String(r.run_id))!);
  }

  /** A second attached client cannot merge, retest or retry a run already being operated on. */
  takeRun(runId: string, previous: RunStatus, status: "RUNNING" | "REVIEWING") {
    const row = this.sql("UPDATE runs SET status=?, owner_pid=?, finished_at=NULL WHERE run_id=? AND status=? RETURNING run_id")
      .get(status, process.pid, runId, previous);
    if (!row) throw new Error("Another operator has already updated this run");
  }

  finishRun(runId: string, status: RunStatus, error?: string) {
    this.sql("UPDATE runs SET status=?, error=?, finished_at=? WHERE run_id=?")
      .run(status, error ? redact(error) : null, Date.now(), runId);
    this.event(runId, "*", "run", { status, error });
  }

  tests(runId: string, result: RunRecord["tests"]) {
    this.sql("UPDATE runs SET tests=? WHERE run_id=?").run(result, runId);
    this.event(runId, "*", "tests", { result });
  }

  event(runId: string, taskId: string, kind: string, data: unknown) {
    this.sql("INSERT INTO events(run_id,task_id,ts_ms,kind,payload_json) VALUES (?,?,?,?,?)")
      .run(runId, taskId, Date.now(), kind, JSON.stringify(data, (_, v) => typeof v === "string" ? redact(v) : v));
  }

  setStatus(runId: string, taskId: string, status: TaskStatus, detail: string | null = null) {
    this.sql("UPDATE tasks SET status=?, error=?, updated_at=? WHERE run_id=? AND task_id=?")
      .run(status, detail ? redact(detail) : null, Date.now(), runId, taskId);
    this.event(runId, taskId, "status", { status, detail });
  }

  /** Claim with one conditional update. Do not split this into a read and a write. */
  claim(runId: string, taskId: string): boolean {
    return this.transaction(() => {
      const now = Date.now();
      return !!this.sql(`UPDATE tasks SET status='RUNNING', updated_at=?, started_at=?
        WHERE run_id=? AND task_id=? AND status IN ('PENDING','WAIT_DEP','WAIT_SLOT') RETURNING task_id`).get(now, now, runId, taskId);
    });
  }

  assign(runId: string, taskId: string, role: RoleConfig) {
    this.sql("UPDATE tasks SET assigned_cli=?,assigned_model=? WHERE run_id=? AND task_id=?")
      .run(role.cli, role.model ?? null, runId, taskId);
    this.event(runId, taskId, "agent", { cli: role.cli, account: role.account, model: role.model, effort: role.effort });
  }

  /** The run's audit trail, oldest first. */
  events(runId: string, kind?: string) {
    const rows = this.sql("SELECT task_id taskId, ts_ms tsMs, kind, payload_json data FROM events WHERE run_id=? ORDER BY seq").all(runId);
    return rows.filter((r) => !kind || r.kind === kind).map((r) => ({
      taskId: String(r.taskId), tsMs: Number(r.tsMs), kind: String(r.kind), data: JSON.parse(String(r.data)) as any,
    }));
  }

  processInfo(runId: string, taskId: string, pid: number | null, code: number | null = null) {
    this.sql("UPDATE tasks SET pid=?,exit_code=? WHERE run_id=? AND task_id=?").run(pid, code, runId, taskId);
  }

  trackTree(runId: string, taskId: string, root: string, path: string, branch: string, from: string) {
    this.sql("INSERT INTO worktrees VALUES (?,?,?,?,?,?,'ACTIVE')").run(path, runId, taskId, branch, root, from);
    if (taskId !== "*") this.sql(`UPDATE tasks SET worktree_path=?,branch_name=?,base_commit=?,files_json=NULL,
      commit_id=NULL WHERE run_id=? AND task_id=?`).run(path, branch, from, runId, taskId);
  }

  recordDiff(runId: string, taskId: string, commit: string, files: FileStat[]) {
    this.sql("UPDATE tasks SET commit_id=?,files_json=? WHERE run_id=? AND task_id=?").run(commit, JSON.stringify(files), runId, taskId);
  }

  integrated(runId: string, taskId: string, head: string) {
    this.transaction(() => {
      this.sql("UPDATE runs SET head=? WHERE run_id=?").run(head, runId);
      this.setStatus(runId, taskId, "DONE");
      this.event(runId, taskId, "integrated", { head });
    });
  }

  /** The operator accepted a quarantined task; its commit is now part of the integration branch. */
  approve(runId: string, taskId: string, head: string, detail: string) {
    this.transaction(() => {
      this.sql("UPDATE runs SET head=?, error=NULL WHERE run_id=?").run(head, runId);
      this.sql("UPDATE tasks SET approved=1 WHERE run_id=? AND task_id=?").run(runId, taskId);
      this.setStatus(runId, taskId, "DONE", detail);
      this.event(runId, taskId, "approved", { head, detail });
    });
  }

  treeState(path: string, state: TreeRow["state"]) {
    this.sql("UPDATE worktrees SET state=? WHERE worktree_path=?").run(state, path);
  }

  trees(root: string): TreeRow[] {
    return this.sql(`SELECT worktree_path path, branch_name branch, repo_root root, task_id taskId, run_id runId, state
      FROM worktrees WHERE repo_root=? AND state!='REMOVED' ORDER BY rowid`).all(root) as unknown as TreeRow[];
  }

  workerAt(path: string) {
    return this.sql(`SELECT w.repo_root root, w.run_id runId, w.task_id taskId, t.assigned_cli author, t.status
      FROM worktrees w JOIN tasks t ON w.run_id=t.run_id AND w.task_id=t.task_id WHERE w.worktree_path=?`)
      .get(path) as { root: string; runId: string; taskId: string; author: string; status: TaskStatus } | undefined;
  }

  addUsage(cli: string, model: string | undefined, runId: string, taskId: string, u: Extract<AgentEvent, { type: "usage" }>, ts = Date.now()) {
    this.sql(`INSERT INTO usage_events(ts_ms,cli,model,run_id,task_id,input_tokens,output_tokens,cache_read_tokens,cache_write_tokens,cost_usd)
      VALUES (?,?,?,?,?,?,?,?,?,?)`).run(ts, cli, model ?? null, runId, taskId, u.inputTokens,
        u.outputTokens, u.cacheReadTokens, u.cacheWriteTokens, u.costUsd ?? null);
  }

  addRateLimit(cli: CliName, model: string | undefined, runId: string, taskId: string) {
    this.sql("INSERT INTO usage_events(ts_ms,cli,model,run_id,task_id,is_rate_limit_error) VALUES (?,?,?,?,?,1)")
      .run(Date.now(), cli, model ?? null, runId, taskId);
  }

  /** `seat` is an agent, or one of its added accounts as "cli@name". */
  quota(seat: string, e: Extract<AgentEvent, { type: "quota" }>) {
    if (!Number.isFinite(e.utilization) || !Number.isFinite(e.resetsAt)) return;
    this.sql("INSERT OR REPLACE INTO quota VALUES (?,?,?,?,?)")
      .run(seat, e.window, e.utilization, e.resetsAt < 1e12 ? e.resetsAt * 1000 : e.resetsAt, Date.now());
  }

  /** The limit windows still running for one sign-in. */
  limits(seat: string, now = Date.now()) {
    return this.sql("SELECT window,utilization,resets_at AS resetsAt FROM quota WHERE cli=? AND resets_at>?")
      .all(seat, now) as unknown as Array<{ window: string; utilization: number; resetsAt: number }>;
  }

  spentSeats(now = Date.now()) {
    return this.sql("SELECT DISTINCT cli FROM quota WHERE resets_at>? AND utilization>=1").all(now).map((r) => String(r.cli));
  }

  /** Replaces what was remembered with what the CLI says now. */
  setLimits(seat: string, limits: Array<{ window: string; utilization: number; resetsAt: number }>) {
    this.sql("DELETE FROM quota WHERE cli=?").run(seat);
    for (const limit of limits) this.quota(seat, { type: "quota", ...limit });
  }

  forgetLimit(seat: string, window: string) {
    this.sql("DELETE FROM quota WHERE cli=? AND window=?").run(seat, window);
  }

  usageSince(sinceMs: number) {
    return this.sql(`SELECT cli, SUM(input_tokens) AS input, SUM(output_tokens) AS output, SUM(cost_usd) AS cost
      FROM usage_events WHERE ts_ms >= ? AND is_rate_limit_error=0 GROUP BY cli`).all(sinceMs);
  }

  usage(include: CliName[] = [], now = Date.now()) { return summarizeUsage(this.db, now, include); }
  savings(now = Date.now()) { return localSavings(this.db, now); }

  /** Keep metered attempts separate even if a different provider finished the task. */
  runUsage(runId: string) {
    return this.sql(`SELECT task_id AS taskId,cli,model,SUM(input_tokens) AS input,SUM(output_tokens) AS output,
      SUM(cost_usd) AS cost,COUNT(cost_usd)<COUNT(*) AS partial FROM usage_events
      WHERE run_id=? AND is_rate_limit_error=0 GROUP BY task_id,cli,model`).all(runId) as unknown as Array<{
        taskId: string; cli: CliName; model: string | null; input: number; output: number; cost: number | null; partial: number;
      }>;
  }

  /** The same ledger follows the worker into its worktree and back across runs. */
  addMemory(runId: string, taskId: string, author: string, content: string, repo?: string) {
    const root = repo ?? this.sql("SELECT repo_root FROM runs WHERE run_id=?").get(runId)?.repo_root as string | undefined;
    this.sql(`INSERT INTO memory(ts_ms,run_id,task_id,author,content,repo_root)
      VALUES (?,?,?,?,?,?)`)
      .run(Date.now(), runId, taskId, author, redact(content).replace(/[\x00-\x1f\x7f]/g, " ").slice(0, 600), root ? this.scope(root) : null);
  }

  recentMemory(limit = 40, root?: string): MemoryRow[] {
    const cols = "SELECT ts_ms tsMs,run_id runId,task_id taskId,author,content FROM memory";
    const rows = root === undefined
      ? this.sql(cols + " ORDER BY id DESC LIMIT ?").all(limit)
      : this.sql(cols + " WHERE repo_root=? ORDER BY id DESC LIMIT ?").all(this.scope(root), limit);
    return rows.reverse() as unknown as MemoryRow[];
  }

  runMemory(run: RunRecord) {
    return this.sql(`SELECT ts_ms tsMs,run_id runId,task_id taskId,author,content FROM memory
      WHERE repo_root=? AND (run_id=? OR (run_id='manual' AND ts_ms BETWEEN ? AND ?)) ORDER BY id`)
      .all(this.scope(run.root), run.runId, run.createdAt, run.finishedAt ?? Date.now()) as unknown as MemoryRow[];
  }

  handoff(runId: string, taskId: string) {
    return this.sql("SELECT content FROM memory WHERE run_id=? AND task_id=? ORDER BY id DESC LIMIT 1")
      .get(runId, taskId)?.content as string | undefined;
  }

  /** Audit trail: a cooperative permission request arrives as PENDING. */
  recordPermission(runId: string, taskId: string, request: PermissionRequest) {
    this.sql("INSERT INTO permission_requests VALUES (?,?,?,?,?, 'PENDING', NULL)")
      .run(request.reqId, runId, taskId, request.toolName, redact(request.commandOrPath).slice(0, 4096));
  }

  /** Closes the audit row with the operator's decision and timestamp. */
  decidePermission(reqId: string, decision: PermissionDecision) {
    this.sql("UPDATE permission_requests SET decision=?, decided_at=? WHERE req_id=? AND decision='PENDING'")
      .run(decision, Date.now(), reqId);
  }

  permissionRequests(runId: string): Array<PermissionRequest & { taskId: string; decision: PermissionDecision; decidedAt: number | null }> {
    const rows = this.sql(
      "SELECT req_id, task_id, tool_name, command_or_path, decision, decided_at FROM permission_requests WHERE run_id=? ORDER BY rowid",
    ).all(runId) as Array<{ req_id: string; task_id: string; tool_name: string; command_or_path: string; decision: string; decided_at: number | null }>;
    return rows.map((r) => ({
      reqId: r.req_id, taskId: r.task_id, toolName: r.tool_name, commandOrPath: r.command_or_path,
      options: [], decision: r.decision as PermissionDecision, decidedAt: r.decided_at,
    }));
  }
}
