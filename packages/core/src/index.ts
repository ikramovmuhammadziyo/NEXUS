import { exec } from "node:child_process";
import { randomUUID } from "node:crypto";
import { appendFileSync, mkdirSync } from "node:fs";
import { join } from "node:path";
import { promisify } from "node:util";
import { adapters as realAdapters, llamaReady as llamaIsReady, runAgent, type AgentAdapter } from "@nexus/adapters";
import type { AgentEvent, CliName, Config, Plan, TaskSpec, TaskStatus } from "@nexus/protocol";
import type { Store } from "@nexus/storage";
import { addWorktree, commitAll, git, gitNoHooks, openRepo, removeWorktree } from "./git.ts";
import { matchesAny } from "./plan.ts";

export * from "./plan.ts";
export { openRepo } from "./git.ts";
export { planGoal } from "./planner.ts";

const shell = promisify(exec);

export interface RunOptions {
  repo: string;
  goal: string;
  plan: Plan; // already validated with checkPlan
  config: Config;
  store: Store;
  logDir: string;
  merge: boolean;
  signal?: AbortSignal;
  adapters?: Partial<Record<CliName, AgentAdapter>>;
  /** Fallback gate: is the local llama-server ready? Defaults to GET /health on NEXUS_LLAMA_ENDPOINT. */
  llamaReady?: () => Promise<boolean>;
  onStatus?: (taskId: string, status: TaskStatus, detail?: string) => void;
  onEvent?: (taskId: string, event: AgentEvent) => void;
}

export interface RunReport {
  runId: string;
  tasks: Record<string, TaskStatus>;
  integrationBranch: string;
  merged: boolean;
  error?: string;
}

/** The one shared memory: everything earlier agents finished, pasted into the next prompt. */
function sharedMemory(store: Store): string {
  const rows = store.recentMemory();
  if (!rows.length) return "";
  return "SHARED MEMORY — work other agents already finished or failed at (context for this task; do not redo):\n"
    + rows.map((m) => `- [${m.author}/${m.taskId}] ${m.content}`).join("\n");
}

function semaphore(size: number) {
  const queue: (() => void)[] = [];
  let free = size;
  return async () => {
    if (free > 0) free--;
    else await new Promise<void>((next) => queue.push(next));
    return () => { const next = queue.shift(); if (next) next(); else free++; };
  };
}

export async function runPlan(options: RunOptions): Promise<RunReport> {
  const { plan, config, store, signal } = options;
  const adapters = { ...realAdapters, ...options.adapters };
  for (const t of plan.tasks) if (!config.roles[t.role]) throw new Error(`task ${t.id}: unknown role ${t.role}`);

  const { root, branch: base } = await openRepo(options.repo);
  const runId = randomUUID().slice(0, 8);
  const integrationBranch = `nexus/${runId}/integration`;
  const integration = await addWorktree(root, `${runId}-integration`, integrationBranch, base);
  const logs = join(options.logDir, runId);
  mkdirSync(logs, { recursive: true });
  store.createRun(runId, root, base, options.goal, plan.tasks);
  store.addMemory(runId, "*", "nexus", `goal: ${options.goal}`);

  const tasks: Record<string, TaskStatus> = {};
  const set = (id: string, status: TaskStatus, detail?: string) => {
    tasks[id] = status;
    store.setStatus(runId, id, status, detail ?? null);
    options.onStatus?.(id, status, detail);
  };

  const global = semaphore(config.maxWorkers);
  const perCli = new Map<CliName, ReturnType<typeof semaphore>>();
  const slot = (cli: CliName) => {
    if (!perCli.has(cli)) perCli.set(cli, semaphore(config.cliLimits[cli] ?? 2));
    return perCli.get(cli)!;
  };
  // Git writes touching the shared integration branch run one at a time.
  const gitLock = semaphore(1);
  const locked = async <T>(work: () => Promise<T>) => {
    const release = await gitLock();
    try { return await work(); } finally { release(); }
  };

  async function execute(task: TaskSpec) {
    let role = config.roles[task.role]!;
    let releaseCli = await slot(role.cli)();
    const releaseGlobal = await global();
    try {
      if (signal?.aborted) return set(task.id, "CANCELLED", "aborted");
      if (!store.claim(runId, task.id)) return;
      set(task.id, "RUNNING");
      const branch = `nexus/${runId}/${task.id}`;
      // Branch from the integration branch so finished dependencies are visible.
      const { path, from } = await locked(async () => ({
        from: await git(integration, "rev-parse", "HEAD"),
        path: await addWorktree(root, `${runId}-${task.id}`, branch, integrationBranch),
      }));
      if (config.bootstrapCommand) await shell(config.bootstrapCommand, { cwd: path });

      const attempt = () => runAgent(adapters[role.cli], {
        cwd: path,
        role,
        signal,
        timeoutMs: config.taskTimeoutMs,
        prompt: [role.instructions, task.prompt, sharedMemory(store),
          `Only create or edit files matching: ${task.paths.join(", ")}. Work inside the current directory. Do not commit.`,
        ].filter(Boolean).join("\n\n"),
        onEvent: (event, raw) => {
          appendFileSync(join(logs, `${task.id}.jsonl`), raw + "\n");
          if (event.type === "usage") store.addUsage(role.cli, role.model, runId, task.id, event);
          options.onEvent?.(task.id, event);
        },
      });

      let result = await attempt();
      if (result.rateLimited && config.fallback && config.fallback.cli !== role.cli) {
        // Spec: check llama-server GET /health before swapping to the local CLI —
        // a dead endpoint would just fail the retry and burn the semaphore.
        if (await (options.llamaReady ?? llamaIsReady)()) {
          releaseCli();
          role = { ...config.fallback, paths: role.paths, instructions: role.instructions };
          releaseCli = await slot(role.cli)();
          options.onStatus?.(task.id, "RUNNING", `fallback to ${role.cli}`);
          result = await attempt(); // same worktree, so partial edits survive
        } else {
          result = { ...result, error: `${result.error ?? "rate limited"} (llama-server unreachable: fallback skipped)` };
        }
      }
      const fail = (message: string) => {
        store.addMemory(runId, task.id, role.cli, `${task.title} FAILED: ${message}`);
        return set(task.id, "FAILED", message);
      };
      if (!result.ok) return fail(result.error ?? "agent failed");

      const changed = await commitAll(path, from, `nexus(${task.id}): ${task.title}`);
      const rolePaths = config.roles[task.role]!.paths;
      const outside = changed.filter((f) => !matchesAny(task.paths, f) || (rolePaths && !matchesAny(rolePaths, f)));
      if (outside.length) return fail(`boundary violation: ${outside.join(", ")}`);
      if (!changed.length) return fail("agent changed no files");

      await locked(async () => {
        try {
          await gitNoHooks(integration, "merge", "--no-ff", "-m", `nexus: merge ${task.id}`, branch);
        } catch (error) {
          await git(integration, "merge", "--abort").catch(() => {});
          throw error;
        }
        await removeWorktree(root, path, branch);
      });
      store.addMemory(runId, task.id, role.cli, `${task.title}: changed ${changed.slice(0, 12).join(", ")}${changed.length > 12 ? ` (+${changed.length - 12} more)` : ""}`);
      set(task.id, "DONE");
    } catch (error) {
      const message = (error as Error).message;
      store.addMemory(runId, task.id, role.cli, `${task.title} FAILED: ${message}`);
      set(task.id, "FAILED", message);
    } finally {
      releaseGlobal();
      releaseCli();
    }
  }

  const running = new Map<string, Promise<void>>();
  const start = (task: TaskSpec): Promise<void> => {
    let promise = running.get(task.id);
    if (!promise) {
      promise = (async () => {
        if (task.dependsOn.length) {
          set(task.id, "WAIT_DEP");
          await Promise.all(task.dependsOn.map((id) => start(plan.tasks.find((t) => t.id === id)!)));
          if (task.dependsOn.some((id) => tasks[id] !== "DONE")) return set(task.id, "CANCELLED", "dependency failed");
        }
        set(task.id, "WAIT_SLOT");
        await execute(task);
      })();
      running.set(task.id, promise);
    }
    return promise;
  };
  await Promise.all(plan.tasks.map(start));

  const report: RunReport = { runId, tasks, integrationBranch, merged: false };
  try {
    if (Object.values(tasks).some((s) => s !== "DONE")) throw new Error("some tasks did not finish");
    if (config.testCommand) await shell(config.testCommand, { cwd: integration, maxBuffer: 16 * 1024 * 1024 });
    if (options.merge) {
      // Re-check: the base checkout may have changed while agents were running.
      const current = await openRepo(root);
      if (current.branch !== base) throw new Error(`checkout moved from ${base} to ${current.branch}`);
      try {
        await git(root, "merge", "--no-ff", "-m", `nexus: ${options.goal}`, integrationBranch);
      } catch (error) {
        await git(root, "merge", "--abort").catch(() => {});
        throw error;
      }
      report.merged = true;
      await removeWorktree(root, integration, integrationBranch);
    }
  } catch (error) {
    report.error = (error as Error).message;
  }
  store.finishRun(runId, report.error ? "FAILED" : report.merged ? "MERGED" : "READY");
  return report;
}
