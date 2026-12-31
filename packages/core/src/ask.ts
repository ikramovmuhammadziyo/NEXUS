import { randomUUID } from "node:crypto";
import { join } from "node:path";
import { adapters, lendSkills, seatKey, localProvider, runAcpAgent, runAgent, sharedSkills, type AgentAdapter } from "@nexus/adapters";
import type { AgentEvent, CliName, Config, RoleConfig, RunRecord } from "@nexus/protocol";
import { redact, type Store } from "@nexus/storage";
import { bootstrapFiles } from "./bootstrap.ts";
import { runCommand } from "./command.ts";
import { applyInCheckout, ensureWorktreeDirectory, exclude, git, gitNoHooks, inspectRepo, workingPatch } from "./git.ts";
import { liveProbe, nextStandIn, noProbe, noteLimit, readyAgents, spentAgents, standInRole, who, type AccountProbe, type ReadyAgents } from "./handover.ts";
import { sharedMemory } from "./memory.ts";

const PLAN_MARK = "NEXUS_PLAN_READY";
export const withoutPlanMark = (text: string) => text.replace(/\s*NEXUS_PLAN_READY\s*$/, "");
const PLAN_MODE = "Plan mode is on: do not create, change or delete files, and run nothing that changes the project or the system. " +
  "Read what you need and answer. If your answer is a plan of changes waiting for approval, end it with a line containing only " + PLAN_MARK + ".";

/** A normal conversation runs in the operator's checkout, including uncommitted files. */
export async function chatTurn(message: string, history: string, root: string, config: Config, store: Store,
  signal: AbortSignal, stream: (chunk: string) => void, extra: {
    adapters?: Partial<Record<CliName, AgentAdapter>>; ready?: ReadyAgents; probe?: AccountProbe;
    switched?: (from: string, to: string, seat?: RoleConfig) => void;
    tool?: (call: import("@nexus/protocol").ToolCall) => void;
    thinking?: (text: string) => void;
    usage?: (event: Extract<AgentEvent, { type: "usage" }>) => void;
    /** In plan mode: the agent answered with a plan that waits for approval. */
    planReady?: () => void;
    /** Housekeeping such as /compact is not work to remember. */
    quiet?: boolean;
  } = {}) {
  const planning = config.mode === "plan";
  const original = { ...config.planner, readOnly: planning, autoApprove: false, allowedTools: undefined };
  let role: RoleConfig = original;
  if (config.enabledAgents && !config.enabledAgents.includes(role.cli)) throw new Error(role.cli + " is disabled");
  const spent = spentAgents(store);
  const probe = extra.probe ?? (extra.adapters ? noProbe : liveProbe);
  const ready = extra.ready ?? (extra.adapters ? async () => [] : readyAgents);
  async function replace() {
    signal.throwIfAborted();
    const next = await nextStandIn(config, original, store, spent, ready, role, probe);
    signal.throwIfAborted();
    if (!next) return false;
    extra.switched?.(who(role), who(next), next);
    role = next;
    return true;
  }
  if (spent.has(seatKey(role.cli, role.account))) await replace();
  for (;;) {
    signal.throwIfAborted();
    // Kimi's print mode has no read-only setting, so plan mode cannot be promised there.
    if (planning && role.cli === "kimi") throw new Error("kimi cannot run read-only. Leave plan mode with Shift+Tab or pick another planner in /model.");
    const request = {
      cwd: root, signal,
      // ACP has no auto flag of its own: it asks, and auto mode says yes.
      role: config.mode === "auto" && role.transport === "acp" ? { ...role, autoApprove: true } : role, timeoutMs: config.taskTimeoutMs, dataDir: store.directory,
      local: localProvider(role, config.llamaEndpoint), autoCompact: config.autoCompact, auto: config.mode === "auto",
      prompt: [role.instructions, sharedMemory(store, root), "You are the user's coding assistant in their current project. Respond in their language. Answer questions directly. When asked to implement changes, edit the working files and verify your work. Preserve existing edits. Do not commit, stash or reset unless explicitly asked.", planning && PLAN_MODE,
        history && "Earlier conversation (context only):\n" + history, "User:\n" + message].filter(Boolean).join("\n\n"),
      onEvent(event: AgentEvent) {
        if (event.type === "tool") extra.tool?.(event.call ?? { id: randomUUID(), kind: "Tool", title: event.name, status: "completed" });
        if (event.type === "thinking") extra.thinking?.(event.text);
        if (event.type === "text") stream(event.text);
        if (event.type === "usage") { extra.usage?.(event); store.addUsage(role.cli, role.model, "chat", "chat", event); }
        if (event.type === "quota") store.quota(seatKey(role.cli, role.account), event);
      },
    };
    const result = role.transport === "acp" ? await runAcpAgent(request) : await runAgent(extra.adapters?.[role.cli] ?? adapters[role.cli], request);
    signal.throwIfAborted();
    if (!result.ok && result.rateLimited) {
      store.addRateLimit(role.cli, role.model, "chat", "chat");
      await noteLimit(store, role, result.error, spent, probe);
      if (await replace()) continue;
      throw new Error(role.cli + ": " + redact(result.error ?? "Usage limit") +
        (config.handover ? " · No available replacement. Check /login and /agents." : " · Handover disabled in /settings limits."));
    }
    if (!result.ok) throw new Error(role.cli + ": " + redact(result.error ?? "Agent failed"));
    const text = redact(result.text.trim()), answer = withoutPlanMark(text);
    if (planning && answer !== text) extra.planReady?.();
    if (answer && !extra.quiet) store.addMemory("manual", "chat", role.cli, message.slice(0, 160) + " → " + answer.slice(-420), root);
    return answer;
  }
}

interface SideJob {
  role: RoleConfig;
  prompt: string;
  run?: RunRecord;
  working?: Awaited<ReturnType<typeof workingPatch>>;
  /** The agent may run commands. Whatever it changes is thrown away with the checkout. */
  write?: boolean;
}

/** One agent in a throwaway checkout beside the swarm: no worker slot, nothing merged. */
async function sideRun(job: SideJob, repo: string, config: Config, store: Store, signal?: AbortSignal, adapter?: AgentAdapter,
  ready: ReadyAgents = adapter ? async () => [] : readyAgents, probe: AccountProbe = adapter ? noProbe : liveProbe) {
  const dress = (from: RoleConfig) => ({ ...from, readOnly: !job.write, autoApprove: false, ...(job.write ? { allowedTools: undefined } : {}) });
  let role = dress(job.role);
  // As for workers and the planner: an agent out of limit is replaced, and the answer says so.
  const spent = spentAgents(store);
  const limited: string[] = [];
  const handOver = async () => {
    const next = await nextStandIn(config, job.role, store, spent, ready, role, probe);
    if (next) { limited.push(seatKey(role.cli, role.account).replace("@", " · ")); role = dress(next); }
    return !!next;
  };
  if (config.enabledAgents && !config.enabledAgents.includes(role.cli)) throw new Error(`${role.cli} is disabled`);
  const { root } = await inspectRepo(repo);
  const id = "side-" + randomUUID().slice(0, 8);
  const cwd = join(root, ".worktrees", id);
  ensureWorktreeDirectory(root);
  await exclude(root, "/.worktrees/");
  // The run's staged head, so finished tasks are visible before they are merged.
  signal?.throwIfAborted();
  await gitNoHooks(root, "worktree", "add", "--detach", cwd, job.run?.head ?? job.working?.base ?? "HEAD");
  try {
    if (job.working) await applyInCheckout(cwd, job.working.patch);
    if (job.write) {
      await bootstrapFiles(root, cwd, config);
      if (config.bootstrapCommand) await runCommand(config.bootstrapCommand, cwd, config.taskTimeoutMs, signal ?? new AbortController().signal);
    }
    if (spent.has(seatKey(role.cli, role.account))) await handOver();
    for (;;) {
      signal?.throwIfAborted();
      const local = localProvider(role, config.llamaEndpoint);
      const request = {
        cwd, role, local, signal, timeoutMs: config.taskTimeoutMs, dataDir: store.directory, autoCompact: config.autoCompact, auto: job.write,
        prompt: [lendSkills(cwd, role.cli, sharedSkills(config, root), !!local), sharedMemory(store, root), job.prompt].filter(Boolean).join("\n\n"),
        onEvent: (event: AgentEvent) => {
          if (event.type === "usage") store.addUsage(role.cli, role.model, id, "side", event);
          if (event.type === "quota") store.quota(seatKey(role.cli, role.account), event);
        },
      };
      const result = role.transport === "acp" ? await runAcpAgent(request) : await runAgent(adapter ?? adapters[role.cli], request);
      if (result.rateLimited) {
        store.addRateLimit(role.cli, role.model, job.run?.runId ?? id, "side");
        await noteLimit(store, role, result.error, spent, probe);
        if (await handOver()) continue;
      }
      if (!result.ok) throw new Error(`${role.cli}: ${result.error}`);
      return { text: result.text.trim(), by: who(role) + (limited.length ? ` — ${limited.join(", ")} hit its limit` : "") };
    }
  } finally {
    await gitNoHooks(root, "worktree", "remove", "--force", cwd);
  }
}

/** /btw: the planner's agent answers, read-only, while any run goes on. Nothing is added to the shared memory. */
export function askAside(question: string, repo: string, config: Config, store: Store, signal?: AbortSignal,
  run?: RunRecord, adapter?: AgentAdapter) {
  const tasks = run?.tasks.map((t) => `- ${t.id} [${t.status}] ${t.role}/${t.cli}: ${t.title}${t.detail ? " (" + t.detail + ")" : ""}`);
  return sideRun({ role: config.planner, run, prompt: [
    "Answer this side question about the project briefly and directly. Do not edit files or run anything that changes them.",
    run ? `CURRENT RUN (${run.status}): ${run.goal}\n${tasks!.join("\n")}` : "",
    "QUESTION: " + question].filter(Boolean).join("\n\n") }, repo, config, store, signal, adapter);
}

export type CheckKind = "review" | "security" | "verify";
const asks: Record<CheckKind, string> = {
  review: "Review this change for correctness bugs, missing cases and needless complexity. List findings as file:line, what goes wrong and how to fix it, worst first. If it is sound, say so. Do not edit files.",
  security: "Review this change for security faults: injection, secrets, unsafe file or process handling, missing authorization. List only findings you can explain an attack for, as file:line, worst first. Do not edit files.",
  verify: "Check that this change works: build the project, run its tests and exercise the changed behaviour. Report PASS or FAIL first, then each command you ran and what it showed. Your file changes are discarded.",
};

/**
 * /review, /security-review and /verify: a second agent looks at a run's change, or at the uncommitted
 * one. The result goes to the shared memory, so whoever wrote the code learns of it.
 */
export async function checkChange(kind: CheckKind, role: RoleConfig, repo: string, config: Config, store: Store,
  run: RunRecord | undefined, signal?: AbortSignal, adapter?: AgentAdapter, ready?: ReadyAgents) {
  const { root } = await inspectRepo(repo);
  if (run && run.root !== root) throw new Error("Run unavailable for this workspace");
  const working = run ? undefined : await workingPatch(root);
  const diff = run ? await git(root, "diff", "--no-color", "--no-ext-diff", "--no-textconv", run.baseCommit, run.head, "--") : working!.text;
  if (!diff && kind !== "verify") throw new Error(run ? "That run changed nothing" : "There are no uncommitted changes to review");
  const limit = 32_000;
  const about = run ? `the change made for: ${run.goal}` : "the uncommitted change in this repository";
  const result = await sideRun({ role, run, working, write: kind === "verify", prompt: [asks[kind], `It is ${about}.`,
    diff ? "DIFF:\n" + redact(diff.slice(0, limit)) + (diff.length > limit ? "\n… diff cut here. Read the files for the rest." : "") : ""]
    .filter(Boolean).join("\n\n") }, root, config, store, signal, adapter, ready);
  store.addMemory(run?.runId ?? "manual", "*", result.by.split(" ")[0],
    `${kind === "verify" ? "Verified" : kind === "security" ? "Security-reviewed" : "Reviewed"} ${run ? "run " + run.runId : "uncommitted changes"}: ${result.text.slice(0, 600)}`, root);
  return result;
}

/** A second opinion: an agent that wrote none of the change, when one is ready. */
export function pickReviewer(config: Config, run: RunRecord | undefined, ready: CliName[]): RoleConfig {
  const authors = new Set(run?.tasks.map((t) => t.cli));
  const usable = (cli: CliName) => ready.includes(cli) && !authors.has(cli) && (!config.enabledAgents || config.enabledAgents.includes(cli));
  const own = [config.roles.reviewer, config.planner, ...Object.values(config.roles)].find((r) => r && usable(r.cli));
  if (own) return own;
  const other = ready.find(usable);
  return other ? standInRole(config, other, config.planner) : config.roles.reviewer ?? config.planner;
}
