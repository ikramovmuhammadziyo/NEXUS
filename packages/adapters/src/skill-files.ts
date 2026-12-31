import { closeSync, openSync, readdirSync, readSync, statSync } from "node:fs";
import { join } from "node:path";
import type { CliName } from "@nexus/protocol";

export type SkillOwner = CliName | "agents" | "project";
export interface Skill {
  name: string;
  description: string;
  dir: string;
  /**
   * Everyone whose own skill folders hold it; `agents` is the shared ~/.agents folder. No agent counts
   * as having a `project` skill: NEXUS starts claude without project settings, so it is always lent.
   */
  owners: SkillOwner[];
  /** Set for a plugin's parts: only agents with the plugin switched on have them. */
  plugin?: string;
  root?: string;
  /** A command or subagent is one markdown file, not a folder. */
  file?: string;
}

/** name and description from SKILL.md frontmatter, including folded and block values. */
export function skillHeader(text: string): { name?: string; description?: string } {
  const front = text.match(/^---\r?\n([\s\S]*?)(?:\r?\n---|$)/)?.[1] ?? "";
  const lines = front.split(/\r?\n/);
  const value = (key: string) => {
    const at = lines.findIndex((l) => l.startsWith(key + ":"));
    if (at < 0) return;
    let out = lines[at].slice(key.length + 1).trim();
    // Folded and block values, and quoted ones that run over several lines.
    if (/^[>|][+-]?$/.test(out) || !out || /^(["'])(?!.*\1$)/.test(out)) {
      const first = /^[>|][+-]?$/.test(out) ? [] : [out];
      const block: string[] = [];
      for (let i = at + 1; i < lines.length && /^\s/.test(lines[i]); i++) block.push(lines[i].trim());
      out = [...first, ...block].join(" ").trim();
    }
    // A value cut off by the 4 KB read still loses its opening quote.
    return out.replace(/^(["'])([\s\S]*?)\1?$/, "$2").trim() || undefined;
  };
  return { name: value("name"), description: value("description") };
}

export function head(path: string) {
  const file = openSync(path, "r");
  try {
    const buffer = Buffer.alloc(4096);
    return buffer.toString("utf8", 0, readSync(file, buffer));
  } finally { closeSync(file); }
}

/** Folders holding a SKILL.md, a few levels deep; links are followed. */
export function skillFolders(dir: string, depth: number): string[] {
  let entries: string[];
  try { entries = readdirSync(dir); } catch { return []; }
  if (entries.includes("SKILL.md")) return [dir];
  if (!depth) return [];
  return entries.filter((e) => e !== "node_modules" && e !== ".git").flatMap((e) => {
    const path = join(dir, e);
    try { return statSync(path).isDirectory() ? skillFolders(path, depth - 1) : []; }
    catch { return []; }
  });
}
