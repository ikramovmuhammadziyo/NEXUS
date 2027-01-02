import type { DatabaseSync } from "node:sqlite";

// Keep the original columns intact so work and usage from pre-TUI installations survive.
const initial = `
CREATE TABLE IF NOT EXISTS runs (run_id TEXT PRIMARY KEY, repo_root TEXT, base_branch TEXT, goal TEXT, status TEXT, created_at INTEGER, finished_at INTEGER);
CREATE TABLE IF NOT EXISTS tasks (run_id TEXT REFERENCES runs, task_id TEXT, title TEXT, role TEXT, status TEXT, error TEXT, updated_at INTEGER, PRIMARY KEY (run_id, task_id));
CREATE TABLE IF NOT EXISTS usage_events (id INTEGER PRIMARY KEY, ts_ms INTEGER, cli TEXT, model TEXT, run_id TEXT, task_id TEXT, input_tokens INTEGER, output_tokens INTEGER, cache_read_tokens INTEGER, cache_write_tokens INTEGER, cost_usd REAL);
CREATE INDEX IF NOT EXISTS usage_ts ON usage_events (ts_ms);
CREATE TABLE IF NOT EXISTS memory (id INTEGER PRIMARY KEY AUTOINCREMENT, ts_ms INTEGER, run_id TEXT, task_id TEXT, author TEXT, content TEXT);
CREATE INDEX IF NOT EXISTS memory_ts ON memory (ts_ms);
CREATE TABLE IF NOT EXISTS permission_requests (req_id TEXT PRIMARY KEY, run_id TEXT, task_id TEXT, tool_name TEXT, command_or_path TEXT, decision TEXT, decided_at INTEGER);
CREATE INDEX IF NOT EXISTS permission_run ON permission_requests (run_id);
`;

const migrations = [initial + `
ALTER TABLE runs ADD COLUMN owner_pid INTEGER;
ALTER TABLE runs ADD COLUMN base_commit TEXT;
ALTER TABLE runs ADD COLUMN head TEXT;
ALTER TABLE runs ADD COLUMN integration TEXT;
ALTER TABLE runs ADD COLUMN config_json TEXT;
ALTER TABLE runs ADD COLUMN error TEXT;
ALTER TABLE runs ADD COLUMN tests TEXT;
ALTER TABLE runs ADD COLUMN planner_cli TEXT;
ALTER TABLE runs ADD COLUMN planner_model TEXT;
CREATE INDEX IF NOT EXISTS run_repo ON runs (repo_root, created_at);
ALTER TABLE tasks ADD COLUMN prompt TEXT;
ALTER TABLE tasks ADD COLUMN allowed_paths_json TEXT;
ALTER TABLE tasks ADD COLUMN depends_on_json TEXT;
ALTER TABLE tasks ADD COLUMN assigned_cli TEXT;
ALTER TABLE tasks ADD COLUMN assigned_model TEXT;
ALTER TABLE tasks ADD COLUMN worktree_path TEXT;
ALTER TABLE tasks ADD COLUMN branch_name TEXT;
ALTER TABLE tasks ADD COLUMN base_commit TEXT;
ALTER TABLE tasks ADD COLUMN commit_id TEXT;
ALTER TABLE tasks ADD COLUMN files_json TEXT;
ALTER TABLE tasks ADD COLUMN pid INTEGER;
ALTER TABLE tasks ADD COLUMN exit_code INTEGER;
ALTER TABLE tasks ADD COLUMN started_at INTEGER;
ALTER TABLE usage_events ADD COLUMN source TEXT DEFAULT 'reported';
ALTER TABLE usage_events ADD COLUMN is_rate_limit_error INTEGER DEFAULT 0;
CREATE INDEX IF NOT EXISTS usage_task ON usage_events (run_id,task_id);
ALTER TABLE memory ADD COLUMN repo_root TEXT;
UPDATE memory SET repo_root=(SELECT repo_root FROM runs WHERE runs.run_id=memory.run_id);
CREATE INDEX IF NOT EXISTS memory_repo ON memory (repo_root,id);
CREATE TABLE IF NOT EXISTS worktrees (
  worktree_path TEXT PRIMARY KEY, run_id TEXT REFERENCES runs, task_id TEXT, branch_name TEXT,
  repo_root TEXT, base_commit TEXT, state TEXT
);
CREATE INDEX IF NOT EXISTS tree_run ON worktrees (run_id);
CREATE TABLE IF NOT EXISTS events (
  seq INTEGER PRIMARY KEY AUTOINCREMENT, run_id TEXT REFERENCES runs, task_id TEXT, ts_ms INTEGER,
  kind TEXT, payload_json TEXT
);
CREATE INDEX IF NOT EXISTS event_run ON events (run_id,seq);
CREATE TABLE IF NOT EXISTS quota (
  cli TEXT, window TEXT, utilization REAL, resets_at INTEGER, reported_at INTEGER,
  PRIMARY KEY (cli,window)
);
`,
// An operator may accept a diff that left its task's paths (spec 4.1).
"ALTER TABLE tasks ADD COLUMN approved INTEGER;",
`CREATE TABLE chats (
  id TEXT PRIMARY KEY, root TEXT NOT NULL, title TEXT NOT NULL, name TEXT, archived INTEGER NOT NULL DEFAULT 0, updated INTEGER NOT NULL
);
CREATE INDEX chat_root ON chats(root,updated);
CREATE TABLE turns (
  seq INTEGER PRIMARY KEY, chat TEXT NOT NULL REFERENCES chats(id) ON DELETE CASCADE, body TEXT NOT NULL
);
CREATE INDEX chat_turn ON turns(chat,seq);
-- Earlier clients kept only short handoffs. Preserve them in one clearly labelled thread per repository.
INSERT INTO chats(id,root,title,updated)
  SELECT lower(hex(randomblob(16))),repo_root,'Recovered chat excerpts · partial history',MAX(ts_ms)
  FROM memory WHERE repo_root IS NOT NULL AND run_id='manual' AND task_id='chat' GROUP BY repo_root;
INSERT INTO turns(chat,body)
  SELECT c.id,json_object('question',CASE WHEN instr(m.content,' → ') THEN substr(m.content,1,instr(m.content,' → ')-1) ELSE 'Earlier note' END,
    'agent',m.author,'reply',CASE WHEN instr(m.content,' → ') THEN substr(m.content,instr(m.content,' → ')+3) ELSE m.content END,'pending',0)
  FROM memory m JOIN chats c ON c.root=m.repo_root WHERE m.run_id='manual' AND m.task_id='chat' ORDER BY m.id;`,
`ALTER TABLE chats ADD COLUMN parent TEXT REFERENCES chats(id) ON DELETE SET NULL;
ALTER TABLE chats ADD COLUMN fork_turn INTEGER;
CREATE INDEX chat_parent ON chats(parent);`];

export function migrate(db: DatabaseSync) {
  db.exec("PRAGMA busy_timeout=5000; PRAGMA foreign_keys=ON;");
  // A live agent reading another worker's handoff needs neither a DB write nor a write lock.
  const version = Number(db.prepare("PRAGMA user_version").get()!.user_version);
  if (version === migrations.length && db.prepare("PRAGMA journal_mode").get()!.journal_mode === "wal") return;
  db.exec("PRAGMA journal_mode=WAL;");
  db.exec("BEGIN IMMEDIATE");
  try {
    const current = Number(db.prepare("PRAGMA user_version").get()!.user_version);
    if (current > migrations.length) throw new Error("This NEXUS database requires a newer version");
    for (const sql of migrations.slice(current)) db.exec(sql);
    db.exec(`PRAGMA user_version=${migrations.length}; COMMIT`);
  } catch (e) {
    db.exec("ROLLBACK");
    throw e;
  }
}
