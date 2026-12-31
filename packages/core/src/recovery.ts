import { existsSync } from "node:fs";
import type { Store } from "@nexus/storage";
import { git, listWorktrees } from "./git.ts";

function alive(pid?: number) {
  if (!pid || !Number.isSafeInteger(pid) || pid <= 0) return false;
  try { process.kill(pid, 0); return true; }
  catch (e) { return (e as NodeJS.ErrnoException).code === "EPERM"; }
}

/** Never kill an unverified PID or discard an interrupted worker's changes. */
export async function reconcile(store: Store, root: string) {
  const warnings: string[] = [];
  for (const run of store.unfinished(root)) {
    if (alive(run.ownerPid)) continue;
    const active = run.tasks.filter((t) => alive(t.pid));
    if (active.length) {
      warnings.push(`${run.runId} lost its owner but ${active.map((t) => t.id).join(", ")} still running`);
      continue;
    }
    for (const p of store.permissionRequests(run.runId)) {
      if (p.decision === "PENDING") store.decidePermission(p.reqId, "SKIP");
    }
    for (const task of run.tasks) {
      if (["DONE", "FAILED", "CANCELLED"].includes(task.status)) continue;
      store.setStatus(run.runId, task.id, "FAILED", "interrupted");
      store.addMemory(run.runId, task.id, task.cli, `${task.title} interrupted. Inspect ${task.worktree ?? "the run"} before retrying.`);
    }
    const merged = run.head !== run.baseCommit && run.tasks.every((t) => t.status === "DONE") &&
      await git(root, "merge-base", "--is-ancestor", run.head, "refs/heads/" + run.base).then(() => true, () => false);
    store.finishRun(run.runId, merged ? "MERGED" : "FAILED", merged ? undefined : "Run interrupted. Preserved worktrees for review.");
    warnings.push(`Recovered ${run.runId} · ${merged ? "merged" : "interrupted"}`);
  }

  const trees = store.trees(root);
  if (!trees.length) return warnings;
  const gitTrees = await listWorktrees(root);
  for (const tree of trees) {
    const found = gitTrees.find((w) => w.path === tree.path);
    if (!existsSync(tree.path) || !found) {
      store.treeState(tree.path, "MISSING");
      warnings.push(`Missing worktree: ${tree.path}`);
    } else if (found.branch !== tree.branch) {
      warnings.push(`Branch changed at ${tree.path}`);
    } else if (tree.state === "DIRTY" || (tree.state === "ACTIVE" && store.run(tree.runId)?.status === "FAILED")) {
      store.treeState(tree.path, "DIRTY");
      const changes = await git(tree.path, "status", "--porcelain").catch(() => "");
      warnings.push(`Review retained ${changes ? "dirty " : ""}worktree: ${tree.path}`);
    }
  }
  return warnings;
}

/** Prune only missing worktrees owned by NEXUS. Preserve the branch for recovery. */
export async function pruneMissing(store: Store, root: string) {
  const registered = await listWorktrees(root);
  const removed: string[] = [];
  for (const tree of store.trees(root)) {
    if (tree.state !== "MISSING" || existsSync(tree.path)) continue;
    const existing = registered.find((w) => w.path === tree.path);
    if (existing && existing.branch !== tree.branch) continue;
    if (existing) await git(root, "worktree", "remove", tree.path);
    store.treeState(tree.path, "REMOVED");
    removed.push(tree.path);
  }
  return removed;
}
