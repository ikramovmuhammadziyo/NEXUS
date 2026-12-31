import { randomUUID } from "node:crypto";
import { setTimeout as delay } from "node:timers/promises";
import {
  adapters as realAdapters, lendSkills, seatKey, llamaReady, LLAMA_ENDPOINT, localProvider, probeModels,
  runAcpAgent, runAgent, sharedServers, sharedSkills, SKILLS_DIR, type AgentAdapter, type RunResult,
} from "@nexus/adapters";
import type {
  AgentEvent, CliName, Config, LogEntry, PermissionRequest, Plan, RoleConfig, RunRecord, TaskSpec, TaskStatus,
} from "@nexus/protocol";
import { redact, type Store } from "@nexus/storage";
import { bootstrapFiles } from "./bootstrap.ts";
import { runCommand } from "./command.ts";
import { addWorktree, commitAll, exclude, git, gitNoHooks, openRepo } from "./git.ts";
import { liveProbe, nextAccount, nextStandIn, noProbe, noteLimit, readyAgents, spentAgents, who, type AccountProbe, type ReadyAgents } from "./handover.ts";
import { runLog } from "./log.ts";
import { annotate } from "./notes.ts";
import { sharedMemory } from "./memory.ts";
import { PermissionBroker, type PermissionPrompt } from "./permissions.ts";
import { checkPlan } from "./plan.ts";
import { cleanupTree, finalize, verifyHeads, verifyScope } from "./review.ts";
import { serialize, WorkerSlots } from "./slots.ts";

export interface RunOptions {
  repo: string;
  goal: string;
  plan: Plan;
  config: Config;
  store: Store;
  logDir: string;
  merge: boolean;
  signal?: AbortSignal;
  taskSignal?: (taskId: string) => AbortSignal;
  adapters?: Partial<Record<CliName, AgentAdapter>>;
  llamaReady?: () => Promise<boolean>;
  /** Who could take over from a rate-limited agent. Fake adapters have no one unless this says so. */
  readyAgents?: ReadyAgents;
  /** How sign-ins and their limits are checked before switching to them. */
  probe?: AccountProbe;
  onRun?: (runId: string) => void;
  onPermission?: PermissionPrompt;
  onStatus?: (taskId: string, status: TaskStatus, detail?: string) => void;
  onEvent?: (taskId: string, event: AgentEvent) => void;
  onLog?: (taskId: string, entry: LogEntry) => void;
}

export interface RunReport {
  runId: string;
  tasks: Record<string, TaskStatus>;
  integrationBranch: string;
  merged: boolean;
  error?: string;
}

export function reportOf(run: RunRecord): RunReport {
  return {
    runId: run.runId, tasks: Object.fromEntries(run.tasks.map((t) => [t.id, t.status])),
    integrationBranch: run.integrationBranch, merged: run.status === "MERGED", error: run.error,
  };
}

export async function runPlan(options: RunOptions): Promise<RunReport> {
  const { config, store } = options;
  const checked = checkPlan(options.plan, config);
  if (!checked.plan) throw new Error(checked.problems.join("; "));
  options.signal?.throwIfAborted();
  const { root, branch, head } = await openRepo(options.repo);
  const runId = randomUUID().slice(0, 8);
  const integration = await addWorktree(root, `${runId}-integration`, `nexus/${runId}/integration`, head);
  store.createRun(runId, root, branch, options.goal, checked.plan.tasks, config, head, integration);
  store.addMemory(runId, "*", "nexus", `goal: ${options.goal}`);
  store.addMemory(runId, "*", "nexus", `Approved plan: ${checked.plan.tasks.map((t) => t.id + " → " + t.role).join(", ")}`);
  return schedule({ ...options, plan: checked.plan }, store.run(runId)!);
}

/** Keep previously integrated siblings. Failed and quarantined branches are preserved separately. */
export async function retryRun(runId: string, options: Omit<RunOptions, "repo" | "goal" | "plan" | "config">): Promise<RunReport> {
  const run = options.store.run(runId);
  if (!run || !["FAILED", "CANCELLED"].includes(run.status) || run.tasks.every((t) => t.status === "DONE"))
    throw new Error("No failed tasks to retry");
  await verifyHeads(run);
  options.store.takeRun(runId, run.status, "RUNNING");
  options.store.addMemory(runId, "*", "nexus", "Retrying unfinished tasks on the staged integration branch");
  return schedule({ ...options, repo: run.root, goal: run.goal, plan: { tasks: run.tasks }, config: run.config }, run, true);
}

async function schedule(options: RunOptions, run: RunRecord, retry = false): Promise<RunReport> {
  // Discovery or logging can fail before any worker starts. Do not leave a live-looking
  // RUNNING record owned by an idle, long-lived service.
  const { runId } = run;
  const { store } = options;
  try {
    options.onRun?.(runId);
    return await dispatch(options, run, retry);
  } catch (error) {
    const detail = redact((error as Error).message || String(error));
    const latest = store.run(runId);
    if (!latest || latest.status !== "RUNNING") throw error;
    for (const task of latest.tasks) {
      if (!["DONE", "FAILED", "CANCELLED"].includes(task.status)) store.setStatus(runId, task.id, "CANCELLED", detail);
    }
    store.finishRun(runId, options.signal?.aborted ? "CANCELLED" : "FAILED", detail);
    store.addMemory(runId, "*", "nexus", `Run ${runId} stopped: ${detail}`);
    return reportOf(store.run(runId)!);
  }
}

async function dispatch(options: RunOptions, run: RunRecord, retry: boolean): Promise<RunReport> {
  const { plan, config, store } = options;
  const { runId, integration, root } = run;
  const adapters = { ...realAdapters, ...options.adapters };
  const broker = new PermissionBroker(store, runId, options.onPermission, config.permissions?.autoAllowTools);
  const slots = new WorkerSlots(config);
  const locked = serialize();
  const signal = options.signal ?? new AbortController().signal;
  let head = run.head;
  // What the operator shares with every agent, read once per run.
  const mcp = await sharedServers(config);
  const skills = sharedSkills(config, root);
  if (skills.length) await exclude(root, `/${SKILLS_DIR}/`);
  const spent = spentAgents(store);
  let ready: Promise<CliName[]> | undefined;
  const probe = options.probe ?? (options.adapters ? noProbe : liveProbe);
  const others: ReadyAgents = () => ready ??= (options.readyAgents ?? (options.adapters ? async () => [] : readyAgents))(config);
  const tasks = new Map(run.tasks.map((t) => [t.id, t.status]));
  const set = (id: string, status: TaskStatus, detail?: string) => {
    tasks.set(id, status);
    if (status !== "DONE") store.setStatus(runId, id, status, detail);
    options.onStatus?.(id, status, detail && redact(detail));
  };
  const log = runLog(options.logDir, runId);

  async function execute(task: TaskSpec, worker: AbortSignal) {
    const id = task.id;
    const original = config.roles[task.role];
    let role: RoleConfig = original;
    let path: string | undefined;
    let release: (() => void) | undefined;
    const suffix = retry ? "-retry-" + randomUUID().slice(0, 6) : "";
    const branch = `nexus/${runId}/${id}${suffix}`;
    const reserve = async (detail?: string) => {
      set(id, "WAIT_SLOT", detail);
      release = await slots.acquire(role.cli, worker);
      worker.throwIfAborted();
    };
    const free = () => { release?.(); release = undefined; };
    let resetAt = 0;
    let tookOver = false;
    const onEvent = (event: AgentEvent, raw: string) => {
      const entry = log.append(id, event, raw);
      if (event.type === "usage") store.addUsage(role.cli, role.model, runId, id, event);
      if (event.type === "quota") {
        store.quota(seatKey(role.cli, role.account), event);
        if (event.utilization >= 1) resetAt = event.resetsAt < 1e12 ? event.resetsAt * 1000 : event.resetsAt;
      }
      options.onEvent?.(id, entry.event);
      options.onLog?.(id, entry);
    };
    let waiting = 0;
    const onPermission = (request: PermissionRequest, permissionSignal: AbortSignal) =>
      broker.decide(id, request, !!role.autoApprove || config.mode === "auto", permissionSignal, (paused) => {
        waiting += paused ? 1 : -1;
        if (waiting === 0 || (paused && waiting === 1)) set(id, waiting ? "WAIT_PERM" : "RUNNING");
      }, path, original.readOnly);

    const endpoint = config.llamaEndpoint ?? LLAMA_ENDPOINT;
    let local = localProvider(original, endpoint);
    // Moves the task to another agent and says so: status line, shared memory and audit trail.
    const handOver = (to: RoleConfig) => {
      const from = role;
      role = to;
      local = localProvider(role, endpoint);
      resetAt = 0;
      tookOver = true;
      const named = (r: RoleConfig) => ({ cli: r.cli, account: r.account, model: r.model, effort: r.effort });
      store.event(runId, id, "handover", { from: named(from), to: named(to) });
      store.addMemory(runId, id, "nexus", `${who(from)} hit its limit on "${task.title}"; ${who(to)} is taking over.`);
    };
    const attempt = async (): Promise<RunResult> => {
      worker.throwIfAborted();
      const borrowed = lendSkills(path!, role.cli, skills, !!local);
      const request = {
        cwd: path!, role, local, signal: worker, dataDir: store.directory, timeoutMs: config.taskTimeoutMs, onEvent, onPermission,
        mcp, autoCompact: config.autoCompact, auto: config.mode === "auto",
        prompt: [role.instructions, task.prompt, sharedMemory(store, root, runId, task.dependsOn), borrowed,
          tookOver ? "Another agent began this task here and ran out of limit. Check `git status`, keep what is sound and finish the rest." : "",
          original.readOnly ? "Read-only review. Do not edit files or commit. Report your findings." :
            `Only create or edit files matching: ${task.paths.join(", ")}. Work inside the current directory. Do not commit.`,
          "If you have a todo or plan tool, record your steps in it and keep it updated.",
          "End your reply with one line per changed file, `path — what it does`, then one sentence on how you verified it.",
        ].filter(Boolean).join("\n\n"),
        onSpawn: (pid: number) => store.processInfo(runId, id, pid),
        onExit: (code: number | null) => store.processInfo(runId, id, null, code),
      };
      const r = role.transport === "acp" ? await runAcpAgent(request) : await runAgent(adapters[role.cli], request);
      if (r.rateLimited) {
        store.addRateLimit(role.cli, role.model, runId, id);
        await noteLimit(store, role, r.error, spent, probe);
      } else if (r.ok) {
        // A retry that worked shows the limit was a passing one.
        spent.delete(seatKey(role.cli, role.account));
        store.forgetLimit(seatKey(role.cli, role.account), "limit");
      }
      return r;
    };

    try {
      // An agent that already ran out in this run is not worth starting again.
      if (spent.has(seatKey(role.cli, role.account))) {
        const next = await nextStandIn(config, original, store, spent, others, role, probe);
        if (next) handOver(next);
      }
      await reserve();
      if (!store.claim(runId, id)) throw new Error("task already claimed");
      store.assign(runId, id, role);
      const from = await locked(async () => {
        worker.throwIfAborted();
        path = await addWorktree(root, `${runId}-${id}${suffix}`, branch, head);
        store.trackTree(runId, id, root, path, branch, head);
        return head;
      });
      // Announced once the branch and worktree exist, so an attached screen can show them.
      set(id, "RUNNING");
      for (const problem of await bootstrapFiles(root, path!, config))
        store.event(runId, id, "bootstrap_warning", { message: problem });
      if (config.bootstrapCommand) await runCommand(config.bootstrapCommand, path!, config.taskTimeoutMs, worker);
      let result = await attempt();
      const switchTo = async (next: RoleConfig) => {
        free();
        const notice = `${who(role)} limit → ${who(next)}`;
        set(id, "RETRYING", notice);
        handOver(next);
        store.assign(runId, id, role);
        await reserve(notice);
        set(id, "RUNNING", notice);
        result = await attempt();
      };
      // Another sign-in of the same agent costs nothing to try, so it comes before any waiting.
      while (result.rateLimited) {
        const next = await nextAccount(config, role, store, spent, probe);
        if (!next) break;
        await switchTo(next);
      }
      for (let n = 0; result.rateLimited && n < config.maxRetries; n++) {
        free();
        const resetDelay = resetAt - Date.now();
        const ms = config.autoResume && resetDelay > 0 && resetDelay <= config.taskTimeoutMs
          ? resetDelay : Math.min(config.retryDelayMs * 2 ** n, 60_000);
        set(id, "RETRYING", `${role.cli} retry ${n + 1}/${config.maxRetries} in ${Math.ceil(ms / 1000)}s`);
        await delay(ms, undefined, { signal: worker });
        await reserve("retry");
        set(id, "RUNNING", `retry ${n + 1}`);
        result = await attempt();
      }
      while (result.rateLimited) {
        const next = await nextStandIn(config, original, store, spent, others, role, probe);
        if (!next) break;
        await switchTo(next);
      }
      const fallback = config.fallback;
      if (result.rateLimited && fallback && (fallback.cli !== role.cli || fallback.model !== role.model)) {
        free();
        set(id, "RETRYING", "Checking local llama-server");
        worker.throwIfAborted();
        if (config.enabledAgents && !config.enabledAgents.includes(fallback.cli)) throw new Error(`Fallback CLI ${fallback.cli} is disabled`);
        if (!await (options.llamaReady?.() ?? llamaReady(endpoint))) {
          throw new Error(`${result.error ?? "rate limited"} (llama-server unreachable: fallback skipped)`);
        }
        store.addMemory(runId, id, role.cli, `Rate limited. ${fallback.cli} will continue from the partial work in this worktree.`);
        const limited = { cli: role.cli, account: role.account, model: role.model, effort: role.effort };
        role = { ...fallback, paths: original.paths, instructions: original.instructions, readOnly: original.readOnly };
        local = undefined;
        if (role.cli === "opencode" && (role.model || !options.adapters?.opencode)) {
          const model = role.model?.replace(/^(?:local|nexus-local)\//, "") ?? (await probeModels(endpoint))[0];
          if (!model) throw new Error("Select a local fallback model in /settings limits");
          if (model) {
            local = { endpoint, model };
            role.model = `nexus-local/${model}`;
            delete role.effort; // a cloud model's variant means nothing to the local one
          }
        }
        store.event(runId, id, "handover", { from: limited, to: { cli: role.cli, model: role.model } });
        store.assign(runId, id, role);
        await reserve(`fallback to ${role.cli}`);
        set(id, "RUNNING", `fallback to ${role.cli}`);
        result = await attempt();
      }
      free();
      if (!result.ok && result.cancelled) {
        store.treeState(path!, "DIRTY");
        store.addMemory(runId, id, role.cli, `${task.title} CANCELLED: ${result.error ?? "cancelled"}`);
        return set(id, "CANCELLED", result.error ?? "cancelled");
      }
      if (!result.ok) throw new Error(result.error ?? "agent failed");
      worker.throwIfAborted();

      const { commit, files } = await commitAll(path!, from, branch, `nexus(${id}): ${task.title}`);
      const noted = annotate(files, result.text);
      store.recordDiff(runId, id, commit, noted);
      verifyScope(task, files, original);
      await locked(async () => {
        worker.throwIfAborted();
        if (await git(integration, "rev-parse", "HEAD") !== head) throw new Error("Unexpected change in integration branch");
        if (commit !== from) {
          try { await gitNoHooks(integration, "merge", "--no-ff", "-m", `nexus: merge ${id}`, commit); }
          catch (error) {
            await gitNoHooks(integration, "merge", "--abort").catch(() => {});
            throw error;
          }
          head = await git(integration, "rev-parse", "HEAD");
        }
        store.integrated(runId, id, head);
      });
      const changes = files.length ? "changed " + files.slice(0, 12).map((f) => f.path).join(", ") : "reviewed without edits";
      const said = result.text.trim();
      // The end of the reply says what was done; start it on a whole word.
      const summary = said.length > 320 ? "…" + said.slice(-320).replace(/^\S*\s+/, "") : said;
      store.addMemory(runId, id, role.cli,
        `${task.title}: ${changes} [staged ${runId} · ${commit.slice(0, 8)}]${summary ? " — " + summary : ""}`);
      store.treeState(path!, "MERGED");
      set(id, "DONE");
      if (config.autoCleanup) {
        try { await locked(() => cleanupTree(store, root, path!, branch, commit)); }
        catch (error) { store.event(runId, id, "cleanup_warning", { message: (error as Error).message }); }
      }
    } catch (error) {
      const cancelled = worker.aborted && !signal.aborted;
      const state = cancelled ? "CANCELLED" : "FAILED";
      const detail = worker.aborted ? "aborted" : redact((error as Error).message || String(error));
      if (path) store.treeState(path, "DIRTY");
      store.addMemory(runId, id, role.cli, `${task.title} ${state}: ${detail}`);
      set(id, state, detail);
    } finally { free(); }
  }

  const running = new Map<string, Promise<void>>();
  const byId = new Map(plan.tasks.map((t) => [t.id, t]));
  const start = (task: TaskSpec): Promise<void> => {
    if (tasks.get(task.id) === "DONE") return Promise.resolve();
    const pending = running.get(task.id);
    if (pending) return pending;
    const individual = options.taskSignal?.(task.id);
    const worker = individual ? AbortSignal.any([signal, individual]) : signal;
    const operation = (async () => {
      if (task.dependsOn.length) {
        set(task.id, "WAIT_DEP");
        const dependencies = Promise.all(task.dependsOn.map((id) => start(byId.get(id)!)));
        let cancel: () => void;
        const interrupted = new Promise<void>((resolve) => {
          cancel = resolve;
          if (worker.aborted) resolve();
          else worker.addEventListener("abort", cancel, { once: true });
        });
        await Promise.race([dependencies, interrupted]);
        worker.removeEventListener("abort", cancel!);
        if (worker.aborted) return set(task.id, "CANCELLED", "aborted");
        if (task.dependsOn.some((id) => tasks.get(id) !== "DONE")) return set(task.id, "CANCELLED", "dependency failed");
      }
      if (worker.aborted) return set(task.id, "CANCELLED", "aborted");
      await execute(task, worker);
    })();
    running.set(task.id, operation);
    return operation;
  };

  try {
    const results = await Promise.allSettled(plan.tasks.map(start));
    const failed = results.find((result) => result.status === "rejected");
    if (failed) throw failed.reason;
  } finally { log.close(); }
  if ([...tasks.values()].some((s) => s !== "DONE")) {
    store.finishRun(runId, signal.aborted ? "CANCELLED" : "FAILED", "some tasks did not finish");
    return reportOf(store.run(runId)!);
  }
  return reportOf(await finalize(store, store.run(runId)!, options.merge, signal));
}
