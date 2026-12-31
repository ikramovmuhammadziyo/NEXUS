import { appendFileSync, cpSync, existsSync, mkdirSync, readdirSync, symlinkSync, unlinkSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import type { Config } from "@nexus/protocol";
import { git } from "./git.ts";
import { matchesAny } from "./plan.ts";

const ignored = (cwd: string, path: string) => git(cwd, "check-ignore", "-q", "--", path).then(() => true, () => false);

/** `*` is honoured in the last part only: `.env*`, `apps/web/.env*`. */
function expand(root: string, pattern: string): string[] {
  const at = pattern.lastIndexOf("/") + 1;
  const dir = pattern.slice(0, at), name = pattern.slice(at);
  if (!/[*?]/.test(name)) return existsSync(join(root, pattern)) ? [pattern] : [];
  return existsSync(join(root, dir)) ? readdirSync(join(root, dir)).filter((entry) => matchesAny([name], entry)).map((entry) => dir + entry) : [];
}

/**
 * Gives a fresh worktree the ignored files it needs (spec 2.4). Only paths git ignores are copied or
 * linked: NEXUS commits everything else the worker leaves behind, secrets included.
 */
export async function bootstrapFiles(root: string, worktree: string, config: Pick<Config, "bootstrapCopy" | "bootstrapLink">) {
  const skipped: string[] = [];
  const wanted = [...config.bootstrapCopy.map((p) => [p, false] as const), ...config.bootstrapLink.map((p) => [p, true] as const)];
  for (const [pattern, link] of wanted) {
    for (const path of expand(root, pattern)) {
      const target = join(worktree, path);
      if (existsSync(target)) continue; // tracked: the checkout already has it
      if (!await ignored(root, path)) { skipped.push(`${path} is not ignored by git`); continue; }
      mkdirSync(dirname(target), { recursive: true });
      if (!link) { cpSync(join(root, path), target, { recursive: true }); continue; }
      symlinkSync(join(root, path), target);
      if (await ignored(worktree, path)) continue;
      // "node_modules/" matches a directory but not a link to one.
      const exclude = resolve(root, await git(root, "rev-parse", "--git-path", "info/exclude"));
      appendFileSync(exclude, `\n/${path}\n`);
      if (!await ignored(worktree, path)) { unlinkSync(target); skipped.push(`${path} could not be kept out of commits`); }
    }
  }
  return skipped;
}
