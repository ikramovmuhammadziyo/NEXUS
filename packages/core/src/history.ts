import { existsSync, lstatSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import type { RunRecord, RunStatus } from "@nexus/protocol";
import type { Store } from "@nexus/storage";
import { ensureWorktreeDirectory, git, gitNoHooks, inspectRepo, listWorktrees, workingPatch } from "./git.ts";

export interface PastRun { runId: string; goal: string; name?: string; status: RunStatus; createdAt: number; archived: boolean }

/** Names and archive marks live in the run's audit trail, so no run record is rewritten. */
export const runName = (store: Store, runId: string): string | undefined => store.events(runId, "name").at(-1)?.data.name || undefined;
const isArchived = (store: Store, runId: string) => !!store.events(runId, "archived").at(-1)?.data.on;

export function pastRuns(store: Store, root: string, archived = false): PastRun[] {
  return store.runs(root).map((r) => ({ ...r, name: runName(store, r.runId), archived: isArchived(store, r.runId) }))
    .filter((r) => archived || !r.archived);
}

export const renameRun = (store: Store, runId: string, name: string) => store.event(runId, "*", "name", { name: name.trim().slice(0, 80) });
export const archiveRun = (store: Store, runId: string, on = true) => store.event(runId, "*", "archived", { on });

/** Removes a finished run with the worktrees and branches it kept, unmerged work included. */
export async function removeRun(store: Store, run: RunRecord) {
  if (run.status === "RUNNING" || run.status === "REVIEWING") throw new Error("This run is still active");
  ensureWorktreeDirectory(run.root);
  const current = store.run(run.runId);
  if (!current || current.root !== run.root || current.status !== run.status || current.head !== run.head || current.finishedAt !== run.finishedAt)
    throw new Error("This run changed. Open it again before deleting.");
  const registered = await listWorktrees(run.root);
  const trees = store.trees(run.root).filter((t) => t.runId === run.runId);
  const targets = [];
  for (const tree of trees) {
    // A matching branch prefix is not evidence of ownership. Only use tracked trees.
    const checkout = registered.find((w) => w.path === tree.path);
    const elsewhere = registered.some((w) => w.branch === tree.branch && w.path !== tree.path);
    if (elsewhere || !tree.branch.startsWith(`nexus/${run.runId}/`) || dirname(resolve(tree.path)) !== join(run.root, ".worktrees")
      || checkout && checkout.branch !== tree.branch ||
      existsSync(tree.path) && (!checkout || !lstatSync(tree.path).isDirectory()))
      throw new Error(`Worktree ownership changed. Keeping ${tree.path}`);
    const ref = "refs/heads/" + tree.branch;
    const head = await git(run.root, "rev-parse", "--verify", ref).catch(() => "");
    const recorded = tree.taskId === "*" ? run.head : run.tasks.find((t) => t.worktree === tree.path)?.commit;
    if (recorded && head && head !== recorded) throw new Error(`Branch changed since review. Keeping ${tree.branch}`);
    targets.push({ tree, ref, head, checkout });
  }
  store.takeRun(run.runId, run.status, "REVIEWING");
  try {
    for (const { tree, ref, head, checkout } of targets) {
      if (checkout) {
        if (existsSync(tree.path) && (await git(tree.path, "branch", "--show-current") !== tree.branch
          || await git(tree.path, "rev-parse", "HEAD") !== head)) throw new Error(`Worktree changed. Keeping ${tree.path}`);
        await gitNoHooks(run.root, "worktree", "remove", "--force", tree.path);
      }
      if (head) await git(run.root, "update-ref", "-d", ref, head);
    }
    store.forget(run.runId);
  } catch (error) {
    store.finishRun(run.runId, run.status, run.error);
    throw error;
  }
}

/** The newest NEXUS merge on this branch that has not been reverted yet. */
export async function lastMerge(store: Store, root: string) {
  const branch = (await inspectRepo(root)).branch;
  const merges = (await git(root, "log", "--merges", "--first-parent", "-n", "200", "--format=%H %P"))
    .split("\n").filter(Boolean).map((line) => line.split(" "));
  const integrated = new Map(store.runs(root, 1000).filter((r) => r.status === "MERGED")
    .map((r) => store.run(r.runId)!).filter((r) => r?.base === branch).map((r) => [r.head, r]));
  for (const [commit, , second] of merges) {
    const run = integrated.get(second);
    if (run && !await git(root, "log", "-1", "--format=%H", `--grep=This reverts commit ${commit}`)) return { run, commit };
  }
}

/** Undoes a merge with a new commit; history is kept. */
export async function revertMerge(store: Store, run: RunRecord, commit: string) {
  if (await git(run.root, "status", "--porcelain")) throw new Error("Commit or stash your own changes before /rewind");
  const latest = await lastMerge(store, run.root);
  if (latest?.commit !== commit || latest.run.runId !== run.runId) throw new Error("Branch or merge changed. Review /rewind again.");
  try {
    await git(run.root, "revert", "-m", "1", "--no-edit", commit);
  } catch (error) {
    if (await git(run.root, "rev-parse", "--verify", "REVERT_HEAD").catch(() => "") === commit)
      await git(run.root, "revert", "--abort").catch(() => {});
    throw error;
  }
  store.addMemory(run.runId, "*", "nexus", `Reverted the merge of run ${run.runId} ("${run.goal}") with a new commit`);
}

/** Show exactly what a side reviewer would receive. */
export async function workingDiff(root: string) {
  return (await workingPatch(root)).text;
}
