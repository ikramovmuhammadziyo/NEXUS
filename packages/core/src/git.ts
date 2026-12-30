import { execFile } from "node:child_process";
import { appendFileSync, mkdirSync, readFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { promisify } from "node:util";

const exec = promisify(execFile);

export async function git(cwd: string, ...args: string[]): Promise<string> {
  const { stdout } = await exec("git", args, { cwd, maxBuffer: 16 * 1024 * 1024 });
  return stdout.trim();
}

/** Internal worktree operations skip hooks (a failing post-checkout hook would abort them). */
export const gitNoHooks = (cwd: string, ...args: string[]) => git(cwd, "-c", "core.hooksPath=/dev/null", ...args);

export async function openRepo(cwd: string) {
  const root = await git(cwd, "rev-parse", "--show-toplevel");
  await git(root, "rev-parse", "--verify", "HEAD").catch(() => { throw new Error("repository has no commit yet"); });
  const branch = await git(root, "branch", "--show-current");
  if (!branch) throw new Error("HEAD is detached; check out a branch first");
  const exclude = resolve(root, await git(root, "rev-parse", "--git-path", "info/exclude"));
  mkdirSync(dirname(exclude), { recursive: true });
  let current = "";
  try { current = readFileSync(exclude, "utf8"); } catch { /* not created yet */ }
  if (!current.includes(".worktrees/")) appendFileSync(exclude, "\n.worktrees/\n");
  if (await git(root, "status", "--porcelain")) throw new Error("working tree has uncommitted changes");
  return { root, branch };
}

export async function addWorktree(root: string, name: string, branch: string, from: string) {
  const path = join(root, ".worktrees", name);
  await gitNoHooks(root, "worktree", "add", "-b", branch, path, from);
  return path;
}

/** Commits whatever the agent left behind, then lists every file changed since `base`. */
export async function commitAll(worktree: string, base: string, message: string): Promise<string[]> {
  await git(worktree, "add", "-A");
  if (await git(worktree, "status", "--porcelain")) await gitNoHooks(worktree, "commit", "-m", message);
  const names = await git(worktree, "diff", "--name-only", "--no-renames", "-z", base, "HEAD");
  return names.split("\0").filter(Boolean);
}

export async function removeWorktree(root: string, path: string, branch: string) {
  await git(root, "worktree", "remove", "--force", path);
  await git(root, "branch", "-D", branch);
}
