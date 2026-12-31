import { existsSync } from "node:fs";
import type { FileStat, Plan, RunRecord, TaskSpec } from "@nexus/protocol";
import { redact, type Store } from "@nexus/storage";
import { bootstrapFiles } from "./bootstrap.ts";
import { runCommand } from "./command.ts";
import { diffStats, git, gitNoHooks, openRepo, removeWorktree } from "./git.ts";
import { ancestry, matchesAny } from "./plan.ts";

export function verifyScope(task: TaskSpec, files: FileStat[], role: { paths?: string[]; readOnly?: boolean }) {
  const outside = files.map((f) => f.path).filter((file) =>
    role.readOnly || !matchesAny(task.paths, file) || (role.paths && !matchesAny(role.paths, file)));
  if (outside.length) throw new Error(`boundary violation: ${outside.join(", ")}`);
  if (!role.readOnly && !files.length) throw new Error("agent changed no files");
}

export const isQuarantined = (task: { status: string; detail?: string; commit?: string }) =>
  task.status === "FAILED" && !!task.commit && !!task.detail?.startsWith("boundary violation");

export async function verifyHeads(run: RunRecord) {
  const current = await openRepo(run.root);
  if (current.branch !== run.base || current.head !== run.baseCommit)
    throw new Error("Base branch or commit changed since planning. Review the integration branch before proceeding.");
  const [branch, head, dirty] = await Promise.all([
    git(run.integration, "branch", "--show-current"),
    git(run.integration, "rev-parse", "HEAD"),
    git(run.integration, "status", "--porcelain"),
  ]);
  if (branch !== run.integrationBranch || head !== run.head) throw new Error("Integration branch or commit changed after review");
  if (dirty) throw new Error("Integration worktree has uncommitted changes");
}

/** Re-read the commits, not the cached file list. Siblings must have disjoint actual diffs. */
async function verifyDiff(run: RunRecord) {
  const graph = ancestry(run as Plan);
  const owners = new Map<string, string[]>();
  for (const t of run.tasks) {
    if (!t.from || !t.commit) throw new Error(`Missing commit for ${t.id}`);
    await git(run.root, "merge-base", "--is-ancestor", t.commit, run.head);
    const files = await diffStats(run.root, t.from, t.commit);
    if (!t.approved) verifyScope(t, files, run.config.roles[t.role]);
    for (const { path } of files) {
      const peers = owners.get(path) ?? [];
      for (const peer of peers) {
        if (!graph.get(t.id)?.has(peer) && !graph.get(peer)?.has(t.id)) throw new Error(`Conflicting edits to ${path}: ${peer}, ${t.id}`);
      }
      owners.set(path, [...peers, t.id]);
    }
  }
  const unknown = (await diffStats(run.root, run.baseCommit, run.head)).filter((f) => !owners.has(f.path));
  if (unknown.length) throw new Error(`Unexpected integration paths: ${unknown.map((f) => f.path).join(", ")}`);
}

export async function cleanupTree(store: Store, root: string, path: string, branch: string, commit: string) {
  store.treeState(path, "MERGED");
  if (await git(path, "rev-parse", "HEAD") !== commit) throw new Error(`Keeping changed branch ${branch}`);
  await removeWorktree(root, path, branch, commit);
  store.treeState(path, "REMOVED");
}

export async function reviewRun(store: Store, runId: string, merge: boolean, signal = new AbortController().signal) {
  const run = store.run(runId);
  if (!run || !["READY", "FAILED"].includes(run.status) || run.tasks.some((t) => t.status !== "DONE"))
    throw new Error("Only a completed, unmerged run can be reviewed");
  store.takeRun(runId, run.status, "REVIEWING");
  return finalize(store, run, merge, signal);
}

/**
 * Spec 4.1: an out-of-bounds diff stays quarantined until a person accepts it. Accepting merges that
 * exact commit into the integration branch; the base branch is still only written by a later review.
 */
export async function approveTask(store: Store, runId: string, taskId: string, signal = new AbortController().signal) {
  const run = store.run(runId);
  const task = run?.tasks.find((t) => t.id === taskId);
  if (!run || run.status !== "FAILED" || !task || !isQuarantined(task)) throw new Error("No quarantined diff to approve for " + taskId);
  await verifyHeads(run);
  store.takeRun(runId, "FAILED", "REVIEWING");
  try {
    await gitNoHooks(run.integration, "merge", "--no-ff", "-m", `nexus: merge ${taskId} (approved)`, task.commit!);
  } catch (error) {
    await gitNoHooks(run.integration, "merge", "--abort").catch(() => {});
    store.finishRun(runId, "FAILED", `${taskId} conflicts with the integration branch`);
    throw error;
  }
  const head = await git(run.integration, "rev-parse", "HEAD");
  const detail = "operator approved: " + task.detail!.replace("boundary violation: ", "");
  store.approve(runId, taskId, head, detail);
  store.addMemory(runId, taskId, "user", `${task.title} ${detail} [staged ${runId}]`);
  if (task.worktree && existsSync(task.worktree)) {
    store.treeState(task.worktree, "MERGED");
    if (run.config.autoCleanup) await cleanupTree(store, run.root, task.worktree, task.branch!, task.commit!)
      .catch((error) => store.event(runId, taskId, "cleanup_warning", { message: (error as Error).message }));
  }
  const next = store.run(runId)!;
  if (next.tasks.every((t) => t.status === "DONE")) return finalize(store, next, false, signal);
  store.finishRun(runId, "FAILED", "some tasks did not finish");
  return store.run(runId)!;
}

/** Only the owner of a RUNNING or REVIEWING run calls this gate. */
export async function finalize(store: Store, run: RunRecord, merge: boolean, signal: AbortSignal) {
  const { runId, config } = run;
  try {
    signal.throwIfAborted();
    await verifyHeads(run);
    await verifyDiff(run);
    if (config.testCommand) {
      store.tests(runId, "pending");
      try {
        await bootstrapFiles(run.root, run.integration, config);
        if (config.bootstrapCommand) await runCommand(config.bootstrapCommand, run.integration, config.taskTimeoutMs, signal);
        const result = await runCommand(config.testCommand, run.integration, config.taskTimeoutMs, signal);
        store.event(runId, "*", "test_output", { result });
        store.tests(runId, "passed");
      } catch (error) {
        store.tests(runId, "failed");
        throw error;
      }
    }
    await verifyHeads(run);
    signal.throwIfAborted();
    if (merge) {
      try {
        await git(run.root, "merge", "--no-ff", "-m", `nexus: ${run.goal}`, run.head);
      } catch (error) {
        // Only abort a merge started by this invocation.
        if (await git(run.root, "rev-parse", "--verify", "MERGE_HEAD").catch(() => "") === run.head)
          await git(run.root, "merge", "--abort").catch(() => {});
        throw error;
      }
    }
  } catch (error) {
    const detail = redact((error as Error).message);
    store.finishRun(runId, "FAILED", detail);
    store.addMemory(runId, "*", "nexus", `Integration blocked: ${detail}`);
    return store.run(runId)!;
  }

  store.finishRun(runId, merge ? "MERGED" : "READY");
  store.addMemory(runId, "*", "nexus", merge ? `Merged ${runId} into ${run.base}` : `${runId} staged on ${run.integrationBranch}, awaiting merge`);
  if (merge && existsSync(run.integration)) {
    store.treeState(run.integration, "MERGED");
    if (config.autoCleanup) {
      try {
        await cleanupTree(store, run.root, run.integration, run.integrationBranch, run.head);
      } catch (error) {
        // Cleanup must never turn a completed merge into a retry.
        store.event(runId, "*", "cleanup_warning", { message: (error as Error).message });
      }
    }
  }
  return store.run(runId)!;
}
