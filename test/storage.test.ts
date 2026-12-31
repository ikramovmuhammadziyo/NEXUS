import { once } from "node:events";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { Worker } from "node:worker_threads";
import { afterEach, expect, test } from "vitest";
import { readConfig, Store, usageCsv, writeConfig } from "@nexus/storage";

const dirs: string[] = [];
const dir = () => {
  const root = mkdtempSync(join(tmpdir(), "nexus-db-"));
  dirs.push(root);
  return root;
};
afterEach(() => { for (const path of dirs.splice(0)) rmSync(path, { recursive: true, force: true }); });

test("old chat handoffs migrate only once and stay visibly partial", () => {
  const path = join(dir(), "legacy.db");
  const first = new Store(path);
  first.addMemory("manual", "chat", "codex", "Hello → Salom", "/a");
  first.addMemory("manual", "chat", "claude", "Other → Isolated", "/b");
  const version = Number(first.db.prepare("PRAGMA user_version").get()!.user_version);
  first.db.exec(`DROP TABLE turns; DROP TABLE chats; PRAGMA user_version=${version - 1}`);
  first.close();
  const migrated = new Store(path);
  const [session] = migrated.chats("/a");
  expect(session.goal).toContain("partial history");
  expect(migrated.transcript("/a", session.runId)).toEqual([
    expect.objectContaining({ question: "Hello", reply: "Salom", agent: "codex" }),
  ]);
  migrated.close();
  const reopened = new Store(path);
  expect(reopened.chats("/a")).toEqual([session]);
  reopened.close();
});

test("chat transcripts survive restart and stay scoped to their project", () => {
  const path = join(dir(), "chat.db");
  const first = new Store(path);
  const turn = { question: "hi", agent: "codex", reply: "", pending: true };
  const seq = first.saveTurn("/a", "one", turn);
  first.saveTurn("/a", "one", { ...turn, reply: "Salom 界\n" + "x".repeat(1200), pending: false }, seq);
  first.saveTurn("/a", "two", turn);
  first.close();
  const next = new Store(path);
  expect(next.chats("/b")).toEqual([]);
  expect(next.transcript("/b", "one")).toEqual([]);
  expect(next.transcript("/a", "one")[0].reply).toBe("Salom 界\n" + "x".repeat(1200));
  expect(next.transcript("/a", "two")[0].failed).toBe(true);
  next.editChat("/a", "one", "rename", "Project");
  next.editChat("/a", "one", "archive");
  expect(next.chats("/a")).toHaveLength(1);
  expect(next.chats("/a", true)[1].name).toBe("Project");
  next.editChat("/a", "one", "delete");
  expect(next.transcript("/a", "one")).toEqual([]);
  next.close();
});

test("an existing SQLite ledger migrates once, follows its repository and survives restart", () => {
  const db = join(dir(), "nexus.db");
  const old = new DatabaseSync(db);
  old.exec(`CREATE TABLE runs (run_id TEXT PRIMARY KEY, repo_root TEXT, base_branch TEXT, goal TEXT, status TEXT, created_at INTEGER, finished_at INTEGER);
    CREATE TABLE memory (id INTEGER PRIMARY KEY AUTOINCREMENT, ts_ms INTEGER, run_id TEXT, task_id TEXT, author TEXT, content TEXT);
    INSERT INTO runs VALUES('first','/a','main','old','MERGED',1,2);
    INSERT INTO memory VALUES(NULL,1,'first','api','claude','routes');`);
  old.close();
  const first = new Store(db);
  first.addMemory("new", "test", "codex", "completed Bearer abc.secrets123", "/a");
  first.addMemory("new", "*", "user", "another project", "/b");
  first.close();
  const next = new Store(db);
  expect(next.recentMemory(20, "/a").map((r) => r.content)).toEqual(["routes", "completed Bearer [redacted]"]);
  expect(next.recentMemory(20, "/b")).toHaveLength(1);
  next.close();
});

test("competing worker connections get a single successful claim", async () => {
  const file = join(dir(), "nexus.db");
  const store = new Store(file);
  store.createRun("r", "/a", "main", "goal", [{ id: "a", title: "a", role: "backend", prompt: "task", paths: ["a/**"], dependsOn: [] }]);
  const path = new URL("../packages/storage/src/index.ts", import.meta.url).href;
  const code = `import { Store } from ${JSON.stringify(path)};
    import { parentPort, workerData } from "node:worker_threads";
    const db = new Store(workerData);
    parentPort.postMessage(db.claim("r", "a"));
    db.close();`;
  const claims = await Promise.all(Array.from({ length: 5 }, async () => {
    const worker = new Worker(new URL("data:text/javascript," + encodeURIComponent(code)), { workerData: file });
    return (await once(worker, "message"))[0];
  }));
  expect(claims.filter(Boolean)).toHaveLength(1);
  expect(store.run("r")!.tasks[0].status).toBe("RUNNING");
  store.close();
});

test("rolling windows include the boundary, handle partial cost and drop expired provider quota", () => {
  const store = new Store(":memory:");
  const now = +new Date("2026-11-20T12:00:00");
  const hour = 3600_000;
  const write = (hours: number, costUsd?: number) => store.addUsage("claude", "m", "r", "t", {
    type: "usage", inputTokens: 10, outputTokens: 2, cacheReadTokens: 0, cacheWriteTokens: 0, costUsd,
  }, now - hours * hour);
  write(0);
  write(5, 1);
  write(5.1, 2);
  write(144, 3);
  write(168, 7);
  const [item] = store.usage([], now);
  expect(item.rolling).toMatchObject({ tokens: 24, cost: 1, partial: true });
  expect(item.week.tokens).toBe(48);
  expect(item.days.map((d) => d.tokens)).toEqual([12, 0, 0, 0, 0, 0, 36]);
  expect(item.expiresAt).toBe(now);
  expect(store.usage([], now + 1)[0].rolling.cost).toBeNull();
  expect(usageCsv([item])).toContain("claude,5h,20,4,1,true");
  const observed = Date.now();
  store.quota("claude", { type: "quota", window: "five_hour", utilization: 0.7, resetsAt: (observed + hour) / 1000 });
  expect(store.usage(["claude"], observed + 1000)[0].quota.five_hour.utilization).toBe(0.7);
  expect(store.usage(["claude"], observed + hour + 1)[0].quota).toEqual({});
  store.close();
});

test("a rejected configuration leaves the last valid file intact", () => {
  const path = join(dir(), "nested", "config.json");
  writeConfig(path, { maxWorkers: 7 });
  const old = readFileSync(path);
  expect(() => writeConfig(path, { maxWorkers: 0 })).toThrow();
  expect(readFileSync(path)).toEqual(old);
  expect(readConfig(path).maxWorkers).toBe(7);
});

test("local savings are priced from measured cloud usage, and stay unknown without it", () => {
  const store = new Store(":memory:");
  const now = Date.now();
  const use = (cli: string, model: string, inputTokens: number, costUsd?: number) =>
    store.addUsage(cli, model, "r", "t", { type: "usage", inputTokens, outputTokens: 0, cacheReadTokens: 0, cacheWriteTokens: 0, costUsd }, now);
  use("opencode", "nexus-local/small", 1000);
  expect(store.savings(now)).toEqual({ tokens: 1000, usd: undefined });
  use("opencode", "cloud/paid", 250);
  expect(store.usage([], now)[0].rolling).toMatchObject({ tokens: 1250, localTokens: 1000 });
  use("claude", "haiku", 500, 0.01);
  expect(store.savings(now).usd).toBeCloseTo(0.02);
  store.close();
});
