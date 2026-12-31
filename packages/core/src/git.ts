import { execFile } from "node:child_process";
import { appendFileSync, existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { promisify } from "node:util";
import type { FileStat, RunRecord } from "@nexus/protocol";

const exec = promisify(execFile);

export async function git(cwd: string, ...args: string[]): Promise<string> {
  const { stdout } = await exec("git", args, { cwd, maxBuffer: 16 * 1024 * 1024, encoding: "utf8" });
  return stdout.endsWith("\0") ? stdout : stdout.trimEnd();
}

/** Internal worktree operations skip hooks. Final merges still use the user's hooks. */
export const gitNoHooks = (cwd: string, ...args: string[]) => git(cwd, "-c", "core.hooksPath=/dev/null", ...args);

export async function inspectRepo(cwd: string) {
  // Git prints forward slashes on Windows; every other path here is in the platform's own form.
  const root = resolve(await git(cwd, "rev-parse", "--show-toplevel"));
  const branch = await git(root, "branch", "--show-current");
  return { root, branch };
}

/** A patch of the operator's actual working files, including new files. Never stage in the real index. */
export async function workingPatch(root: string) {
  const dir = mkdtempSync(join(tmpdir(), "nexus-index-"));
  const env = { ...process.env, GIT_INDEX_FILE: join(dir, "index") };
  const capture = (...args: string[]) => exec("git", ["-c", "core.hooksPath=/dev/null", ...args],
    { cwd: root, env, maxBuffer: 32 * 1024 * 1024, encoding: "buffer" });
  try {
    const base = await git(root, "rev-parse", "--verify", "HEAD");
    await capture("read-tree", base);
    // Intent-to-add makes new files visible to diff without saving their contents to the object store.
    const { stdout: newPaths } = await capture("ls-files", "--others", "--exclude-standard", "-z", "--", ".", ":(exclude).worktrees");
    if (newPaths.length) {
      const paths = join(dir, "paths");
      writeFileSync(paths, newPaths, { mode: 0o600 });
      await capture("--literal-pathspecs", "add", "--intent-to-add", "--pathspec-file-nul", "--pathspec-from-file=" + paths);
    }
    const flags = ["diff", "--no-ext-diff", "--no-color", "--no-textconv", "--no-renames", "--no-relative",
      "--src-prefix=a/", "--dst-prefix=b/"];
    const { stdout } = await capture(...flags, "--binary", base, "--");
    // The CLI gets a readable diff; only git apply needs binary blobs.
    const text = stdout.includes("GIT binary patch") ? (await capture(...flags, base, "--")).stdout.toString() : stdout.toString();
    return { base, patch: stdout, text };
  } finally { rmSync(dir, { recursive: true, force: true }); }
}

export async function applyInCheckout(cwd: string, patch: Buffer) {
  if (!patch.length) return;
  const dir = mkdtempSync(join(tmpdir(), "nexus-check-"));
  try {
    const file = join(dir, "working.diff");
    writeFileSync(file, patch, { mode: 0o600 });
    await gitNoHooks(cwd, "apply", "--whitespace=nowarn", "--binary", file);
  } finally { rmSync(dir, { recursive: true, force: true }); }
}

export function ensureWorktreeDirectory(root: string) {
  const dir = join(root, ".worktrees");
  if (existsSync(dir) && !lstatSync(dir).isDirectory())
    throw new Error(".worktrees must be a real directory inside the repository");
}

/** Ignores a path for this checkout only, without touching the project's .gitignore. */
export async function exclude(root: string, line: string) {
  const file = resolve(root, await git(root, "rev-parse", "--git-path", "info/exclude"));
  mkdirSync(dirname(file), { recursive: true });
  let current = "";
  try { current = readFileSync(file, "utf8"); } catch { /* not created yet */ }
  if (!current.split(/\r?\n/).includes(line)) appendFileSync(file, `\n${line}\n`);
}

export async function openRepo(cwd: string) {
  const { root, branch } = await inspectRepo(cwd);
  const head = await git(root, "rev-parse", "--verify", "HEAD").catch(() => { throw new Error("repository has no commit yet"); });
  if (!branch) throw new Error("HEAD is detached; check out a branch first");
  ensureWorktreeDirectory(root);
  await exclude(root, "/.worktrees/");
  if (await git(root, "status", "--porcelain")) throw new Error("working tree has uncommitted changes. Commit or stash before /goal, or use /chat to work directly here.");
  return { root, branch, head };
}

export async function listWorktrees(root: string) {
  const raw = await git(root, "worktree", "list", "--porcelain", "-z");
  return raw.split("\0\0").filter(Boolean).map((item) => {
    const lines = item.split("\0");
    const value = (key: string) => lines.find((l) => l.startsWith(key + " "))?.slice(key.length + 1);
    return { path: resolve(value("worktree")!), branch: value("branch")?.replace(/^refs\/heads\//, ""), head: value("HEAD") };
  });
}

export async function addWorktree(root: string, name: string, branch: string, from: string) {
  ensureWorktreeDirectory(root);
  const path = join(root, ".worktrees", name);
  if (existsSync(path)) throw new Error(`Worktree already exists at ${path}`);
  try { await gitNoHooks(root, "worktree", "add", "-b", branch, path, from); }
  catch (error) {
    // Git may have set everything up before a post-checkout hook reported failure.
    const created = (await listWorktrees(root)).find((w) => w.path === path && w.branch === branch);
    if (!created || created.head !== await git(root, "rev-parse", from) || await git(path, "status", "--porcelain")) throw error;
  }
  return path;
}

export async function diffStats(root: string, from: string, to: string): Promise<FileStat[]> {
  const raw = await git(root, "diff", "--numstat", "--no-renames", "--no-ext-diff", "-z", from, to, "--");
  return raw.split("\0").filter(Boolean).map((row) => {
    const [added, removed, ...path] = row.split("\t");
    return { path: path.join("\t"), added: Number(added) || 0, removed: Number(removed) || 0, binary: added === "-" };
  });
}

/** Never trust a branch name or an agent-authored commit message as the scope of the diff. */
export async function commitAll(path: string, from: string, branch: string, message: string) {
  if (await git(path, "branch", "--show-current") !== branch) throw new Error("agent switched branches");
  await git(path, "merge-base", "--is-ancestor", from, "HEAD");
  await gitNoHooks(path, "add", "-A");
  if (await git(path, "status", "--porcelain")) await gitNoHooks(path, "commit", "-m", message);
  const commit = await git(path, "rev-parse", "HEAD");
  return { commit, files: await diffStats(path, from, commit) };
}

export async function removeWorktree(root: string, path: string, branch: string, commit: string) {
  if (await git(path, "branch", "--show-current") !== branch || await git(path, "status", "--porcelain"))
    throw new Error(`Worktree changed, keeping ${path}`);
  await gitNoHooks(root, "worktree", "remove", path);
  await git(root, "update-ref", "-d", "refs/heads/" + branch, commit);
}

/** Include new untracked files in a live preview without staging them. */
export async function previewDiff(run: RunRecord, taskId?: string): Promise<string> {
  const task = taskId ? run.tasks.find((t) => t.id === taskId) : undefined;
  if (taskId && !task) throw new Error(`Unknown task ${taskId}`);
  const args = ["diff", "--no-color", "--no-ext-diff", "--no-textconv"];
  if (!task) return git(run.root, ...args, run.baseCommit, run.head, "--");
  if (!task.from) return "";
  if (task.commit) return git(run.root, ...args, task.from, task.commit, "--");
  if (!task.worktree || !existsSync(task.worktree)) return "";
  const parts = [await git(task.worktree, ...args, task.from, "--")];
  const files = (await git(task.worktree, "ls-files", "--others", "--exclude-standard", "-z")).split("\0").filter(Boolean);
  for (const file of files.slice(0, 15)) {
    try { await git(task.worktree, ...args, "--no-index", "--", "/dev/null", file); }
    catch (e) {
      const diff = e as { code: number; stdout: string };
      if (diff.code === 1) parts.push(diff.stdout);
    }
  }
  return parts.filter(Boolean).join("\n");
}
