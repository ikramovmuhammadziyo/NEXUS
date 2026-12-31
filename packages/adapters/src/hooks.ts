import { existsSync, readdirSync, readFileSync } from "node:fs";
import { homedir } from "node:os";
import { join, resolve } from "node:path";
import { readJson } from "./mcp.ts";
import { discoverPlugins } from "./plugins.ts";

export interface Hook { source: string; where: string; names: string[] }

const events = (file: string) => Object.keys(readJson(file).hooks ?? {});
const list = (dir: string) => { try { return readdirSync(dir); } catch { return []; } };

/** Which hooks will run in this repository: their names only, never their commands. */
export function discoverHooks(root: string, gitHooks: string, home = homedir()): Hook[] {
  const found: Hook[] = [];
  const add = (source: string, where: string, names: string[]) => { if (names.length) found.push({ source, where, names }); };
  const dir = resolve(root, gitHooks);
  add("git", dir, list(dir).filter((f) => !f.endsWith(".sample") && f !== "_" && !f.startsWith(".")));
  add("claude", "~/.claude/settings.json", events(join(home, ".claude", "settings.json")));
  for (const name of ["settings.json", "settings.local.json"]) add("claude", ".claude/" + name, events(join(root, ".claude", name)));
  for (const plugin of discoverPlugins(home).filter((p) => p.owners.length)) {
    const file = join(plugin.dir, "hooks", "hooks.json");
    if (existsSync(file)) add(plugin.owners.join(", "), "plugin " + plugin.name, events(file));
  }
  add("codex", "~/.codex/hooks.json", events(join(home, ".codex", "hooks.json")));
  let toml = "";
  try { toml = readFileSync(join(home, ".codex", "config.toml"), "utf8"); } catch {}
  add("codex", "~/.codex/config.toml", [...new Set([...toml.matchAll(/^\s*\[\[?hooks\.([A-Za-z]+)/gm)].map((m) => m[1]))]);
  return found;
}
