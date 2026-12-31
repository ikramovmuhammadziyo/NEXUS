import { execFileSync } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, realpathSync, rmSync, unlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, expect, test, vi } from "vitest";
import type { AgentAdapter } from "@nexus/adapters";
import { approveTask, checkChange, planGoal, readLog, reconcile, retryRun, reviewRun, runPlan, WorkerSlots, workingDiff } from "@nexus/core";
import { Config, type TaskSpec } from "@nexus/protocol";
import { Store, testCounts } from "@nexus/storage";

let repo: string, data: string, store: Store;
const git = (...args: string[]) => execFileSync("git", args, { cwd: repo, encoding: "utf8" }).trim();
const job = (id: string, dependsOn: string[] = []): TaskSpec =>
  ({ id, role: "backend", paths: [id + "/**"], title: id, prompt: "make " + id, dependsOn });
const worker = (script: string, summary = "created") : AgentAdapter => ({
  cli: "claude",
  command: () => ({ cmd: "sh", args: ["-c", script + " && echo '{}'"] }),
  parse: () => [{ type: "done", text: summary }],
});
const start = (tasks: TaskSpec[], agent: AgentAdapter, config = Config.parse({})) => runPlan({
  repo, goal: "test goal", plan: { tasks }, config, store, merge: false, logDir: data, adapters: { claude: agent },
});
beforeEach(() => {
  repo = realpathSync(mkdtempSync(join(tmpdir(), "nexus-gate-")));
  data = mkdtempSync(join(tmpdir(), "nexus-service-"));
  store = new Store(join(data, "nexus.db"));
  git("init", "-qb", "main");
  git("config", "user.name", "test");
  git("config", "user.email", "test@example.org");
  writeFileSync(join(repo, "base"), "initial\n");
  git("add", "base");
  git("commit", "-qm", "init");
});
afterEach(() => {
  vi.unstubAllEnvs();
  store.close();
  for (const path of [repo, data]) rmSync(path, { recursive: true, force: true });
});

test("the planner and a different CLI see one persistent repository memory, including the previous summary", async () => {
  const r = await start([job("api")], worker("mkdir api && echo v2 > api/version", "Use /v2 for clients"));
  expect((await reviewRun(store, r.runId, true)).status).toBe("MERGED");
  store.close();
  store = new Store(join(data, "nexus.db"));
  store.addMemory("elsewhere", "*", "user", "another project's goal", "/elsewhere");
  const config = Config.parse({ planner: { cli: "codex" }, roles: { frontend: { cli: "qwen", paths: ["ui/**"] } } });
  const prompts: string[] = [];
  const spy = (agent: AgentAdapter): AgentAdapter => ({ ...agent, command(req) {
    prompts.push(req.prompt);
    return agent.command(req);
  } });
  const plan = await planGoal("client", repo, config, undefined, store,
    spy(worker(":", JSON.stringify({ tasks: [{ ...job("ui"), role: "frontend" }] }))));
  const result = await runPlan({ repo, plan, goal: "client", config, store, logDir: data, merge: true,
    adapters: { qwen: spy(worker("mkdir ui && cat api/version > ui/version")) } });
  expect(result.merged).toBe(true);
  expect(prompts).toHaveLength(2);
  for (const prompt of prompts) {
    expect(prompt).toContain("[claude/api] api: changed api/version");
    expect(prompt).toContain("Use /v2 for clients");
    expect(prompt).not.toContain("another project's goal");
  }
  expect(store.recentMemory(5, repo).some((m) => m.author === "qwen" && m.content.includes("ui/version"))).toBe(true);
});

test("staged runs cannot merge after their branch or base is changed externally", async () => {
  const r = await start([job("api")], worker("mkdir api && echo ok > api/ok"));
  const run = store.run(r.runId)!;
  expect(run.status).toBe("READY");
  writeFileSync(join(run.integration, "surprise"), "not reviewed");
  git("-C", run.integration, "add", ".");
  git("-C", run.integration, "commit", "-qm", "extra");
  expect((await reviewRun(store, r.runId, true)).error).toMatch(/commit changed/);
  expect(git("rev-parse", "HEAD")).toBe(run.baseCommit);
  expect(existsSync(join(repo, "surprise"))).toBe(false);
});

test("a passing test command that edits staged files blocks merge", async () => {
  const r = await start([job("api")], worker("mkdir api && echo ok > api/ok"), Config.parse({ testCommand: "echo dirty > base" }));
  expect(r.error).toContain("uncommitted");
  expect(readFileSync(join(repo, "base"), "utf8")).toBe("initial\n");
  expect(store.run(r.runId)?.tests).toBe("passed");
});

test("a retry preserves the previous failed worktree and does not dispatch completed siblings", async () => {
  const agent = worker("mkdir a && echo ready > a/status");
  const bad = worker("mkdir b && echo partial > b/old && exit 2");
  const r = await start([job("a"), job("b", ["a"])], { ...agent, command: (req) =>
    req.prompt.startsWith("make a") ? agent.command(req) : bad.command(req) });
  const saved = store.run(r.runId)!.tasks[1].worktree!;
  expect(r.tasks).toEqual({ a: "DONE", b: "FAILED" });
  const prompts: string[] = [];
  const good = worker("mkdir b && cat a/status > b/status");
  const next = await retryRun(r.runId, { store, logDir: data, merge: true,
    adapters: { claude: { ...good, command(req) { prompts.push(req.prompt); return good.command(req); } } } });
  expect(next.merged).toBe(true);
  expect(prompts).toHaveLength(1);
  expect(prompts[0]).toContain("[claude/b] b FAILED");
  expect(readFileSync(join(saved, "b/old"), "utf8")).toBe("partial\n");
  expect(readFileSync(join(repo, "b/status"), "utf8")).toBe("ready\n");
});

test("owner death leaves an auditable interrupted job and skips unanswered permissions", async () => {
  store.createRun("lost", repo, "main", "work", [job("a")]);
  store.claim("lost", "a");
  store.recordPermission("lost", "a", { reqId: "perm", toolName: "sh", commandOrPath: "date", options: [] });
  store.db.exec("UPDATE runs SET owner_pid=0");
  expect((await reconcile(store, repo))[0]).toContain("interrupted");
  expect(store.run("lost")?.tasks[0].status).toBe("FAILED");
  expect(store.permissionRequests("lost")[0].decision).toBe("SKIP");
});

test("a failed job's stderr and handoff are redacted", async () => {
  const r = await start([job("api")], worker("echo 'Bearer never-print-this' >&2 && exit 3"));
  const text = JSON.stringify([store.recentMemory(), readLog(data, r.runId, "api"), store.run(r.runId)]);
  expect(text).not.toContain("never-print-this");
  expect(text).toContain("[redacted]");
});

test("per-CLI waiters are FIFO, cancellable and leave room for other CLIs", async () => {
  const slots = new WorkerSlots({ maxWorkers: 2, cliLimits: { claude: 1 } });
  const cancel = new AbortController();
  const signal = new AbortController().signal;
  const first = await slots.acquire("claude", signal);
  const second = slots.acquire("claude", cancel.signal);
  const third = slots.acquire("claude", signal);
  const other = await slots.acquire("opencode", signal);
  cancel.abort();
  await expect(second).rejects.toThrow();
  first();
  (await third)();
  other();
});

test("a worker is announced as running only once its branch exists", async () => {
  const branches: (string | undefined)[] = [];
  let runId = "";
  await runPlan({
    repo, goal: "g", plan: { tasks: [job("a"), job("b")] }, config: Config.parse({}), store, merge: false, logDir: data,
    adapters: { claude: worker("mkdir -p a b && echo x > \"$(basename \"$PWD\" | sed 's/.*-//')\"/f") },
    onRun: (id) => { runId = id; },
    onStatus: (id, status) => { if (status === "RUNNING") branches.push(store.run(runId)!.tasks.find((t) => t.id === id)!.branch); },
  });
  expect(branches).toHaveLength(2);
  for (const branch of branches) expect(branch).toMatch(/^nexus\//);
});

test("an out-of-bounds diff waits for approval, then integrates and merges", async () => {
  const r = await start([job("api")], worker("mkdir api && echo ok > api/ok && echo note > EXTRA.md"));
  expect(r.tasks).toEqual({ api: "FAILED" });
  expect(existsSync(join(repo, "EXTRA.md"))).toBe(false);
  await expect(reviewRun(store, r.runId, true)).rejects.toThrow("completed");
  const approved = await approveTask(store, r.runId, "api");
  expect(approved.status).toBe("READY");
  expect(approved.tasks[0]).toMatchObject({ status: "DONE", approved: true });
  expect(existsSync(join(repo, "EXTRA.md"))).toBe(false); // the base branch waits for the review
  expect((await reviewRun(store, r.runId, true)).status).toBe("MERGED");
  expect(readFileSync(join(repo, "EXTRA.md"), "utf8")).toBe("note\n");
  expect(store.recentMemory(20, repo).some((m) => m.author === "user" && m.content.includes("EXTRA.md"))).toBe(true);
  await expect(approveTask(store, r.runId, "api")).rejects.toThrow("No quarantined");
});

test("the agent's own file descriptions and the test counts reach the review", async () => {
  const r = await start([job("api")], worker("mkdir api && echo 1 > api/a && echo 2 > api/b",
    "Done.\n- `api/a` — login route\n- [b](/tmp/x/api/b) — token refresh\nVerified by reading."),
  Config.parse({ testCommand: "printf ' Tests  7 passed (7)\\n'" }));
  const run = store.run(r.runId)!;
  expect(run.tasks[0].files.map((f) => f.note)).toEqual(["login route", "token refresh"]);
  expect(run.testSummary).toBe("7/7");
});

test("test runner summaries are read as passed/total", () => {
  expect(testCounts("Tests:       2 failed, 10 passed, 12 total")).toBe("10/12");
  expect(testCounts("ℹ tests 4\nℹ suites 0\nℹ pass 4")).toBe("4/4");
  expect(testCounts("==== 12 passed, 1 failed in 0.2s ====")).toBe("12/13");
  expect(testCounts("build ok")).toBeUndefined();
});

test("review and verify use actual work including staged, new, binary and deleted files without touching the user's index", async () => {
  writeFileSync(join(repo, "a file.txt"), "old\n");
  writeFileSync(join(repo, ".gitignore"), ".env\n");
  git("add", ".");
  git("commit", "-qm", "tracked");
  writeFileSync(join(repo, "a file.txt"), "staged\n");
  git("add", "a file.txt");
  writeFileSync(join(repo, "a file.txt"), "edited  \n");
  writeFileSync(join(repo, "fresh.bin"), Buffer.from([0, 128, 255]));
  writeFileSync(join(repo, "new.txt"), "new line\n");
  writeFileSync(join(repo, ".env"), "secret");
  unlinkSync(join(repo, "base"));
  const current = () => [git("rev-parse", "HEAD"), git("status", "--porcelain"), git("diff", "--cached")];
  const before = current();
  const diff = await workingDiff(repo);
  expect(diff).toContain("+new line");
  expect(diff).toContain("+edited  \n");
  expect(diff).not.toContain("secret");
  const agent = worker("test ! -f base && test ! -f .env && test -f new.txt && echo checked > new.txt", "PASS");
  for (const kind of ["review", "verify"] as const) {
    const result = await checkChange(kind, { cli: "claude" }, repo, Config.parse({}), store, undefined, undefined, {
      ...agent, command(request) {
        expect(request.cwd).not.toBe(repo);
        expect(request.role.readOnly).toBe(kind === "review");
        expect(readFileSync(join(request.cwd, "fresh.bin"))).toEqual(Buffer.from([0, 128, 255]));
        expect(readFileSync(join(request.cwd, "a file.txt"), "utf8")).toBe("edited  \n");
        expect(request.prompt).toContain("+new line");
        return agent.command(request);
      },
    });
    expect(result.text).toBe("PASS");
  }
  expect(readFileSync(join(repo, "new.txt"), "utf8")).toBe("new line\n");
  expect(current()).toEqual(before);
  expect(git("worktree", "list").split("\n")).toHaveLength(1);
  expect(store.recentMemory(10, repo)).toHaveLength(2);
});

test("bootstrap and integration checks inherit no provider credentials", async () => {
  vi.stubEnv("OPENAI_API_KEY", "credential-placeholder");
  vi.stubEnv("ANTHROPIC_API_KEY", "another-placeholder");
  const command = 'test -z "$OPENAI_API_KEY$ANTHROPIC_API_KEY"';
  const run = await start([job("api")], worker("mkdir api && echo ok > api/check"),
    Config.parse({ bootstrapCommand: command, testCommand: command }));
  expect(run.error).toBeUndefined();
  expect(store.run(run.runId)?.tests).toBe("passed");
});

test("run setup failure is terminal and auditable while the service owner is alive", async () => {
  const blocked = join(data, "not-a-directory");
  writeFileSync(blocked, "file");
  const report = await runPlan({ repo, goal: "setup", plan: { tasks: [job("a")] }, config: Config.parse({}),
    store, logDir: blocked, merge: false, adapters: { claude: worker("exit 1") } });
  expect(report.error).toMatch(/directory|ENOTDIR/i);
  expect(store.run(report.runId)).toMatchObject({ status: "FAILED", tasks: [{ status: "CANCELLED" }] });
  expect(store.unfinished(repo)).toHaveLength(0);
  expect(store.recentMemory(1, repo)[0].content).toContain("stopped");
});
