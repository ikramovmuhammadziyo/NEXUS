import { copyFileSync, cpSync, mkdirSync, realpathSync, rmSync } from "node:fs";
import { homedir } from "node:os";
import { basename, join } from "node:path";
import type { CliName, Config } from "@nexus/protocol";
import { discoverMcp, sharedMcp, type McpServer } from "./mcp.ts";
import { discoverPlugins } from "./plugins.ts";
import { head, skillFolders, skillHeader, type Skill, type SkillOwner } from "./skill-files.ts";

export { skillHeader, type Skill, type SkillOwner } from "./skill-files.ts";

/** Where a worktree receives borrowed skills. openRepo keeps it out of git. */
export const SKILLS_DIR = ".nexus-skills";

export function discoverSkills(root?: string, home = homedir()): Skill[] {
  const places: Array<[SkillOwner, string]> = [
    ...(root ? [".claude/skills", ".agents/skills", ".opencode/skills"].map((d): [SkillOwner, string] => ["project", join(root, d)]) : []),
    ["claude", join(home, ".claude/skills")],
    ["codex", join(home, ".codex/skills")],
    ["agents", join(home, ".agents/skills")],
    ["opencode", join(home, ".config/opencode/skills")],
    ["opencode", join(home, ".config/opencode/skill")],
    ["qwen", join(home, ".qwen/skills")],
    ["kimi", join(home, ".kimi-code/skills")],
    ["agy", join(home, ".gemini/antigravity-cli/skills")],
    ["agy", join(home, ".gemini/skills")],
  ];
  const found = new Map<string, Skill>();
  const add = (skill: Skill) => {
    const known = found.get(skill.name);
    if (!known) found.set(skill.name, { ...skill, owners: [...skill.owners] });
    else for (const owner of skill.owners) if (!known.owners.includes(owner)) known.owners.push(owner);
  };
  for (const [owner, place] of places) {
    for (const dir of skillFolders(place, 3)) {
      let header: ReturnType<typeof skillHeader>;
      try { header = skillHeader(head(join(dir, "SKILL.md"))); } catch { continue; }
      add({ name: header.name ?? basename(dir), description: header.description ?? "", dir, owners: [owner] });
    }
  }
  for (const plugin of discoverPlugins(home)) plugin.skills.forEach(add);
  return [...found.values()].sort((a, b) => a.name.localeCompare(b.name));
}

/** Whether an agent, as NEXUS starts it, already sees this skill. */
export function hasSkill(cli: CliName, skill: Skill, local = false) {
  const own: Record<CliName, SkillOwner[]> = {
    claude: ["claude"], codex: ["codex", "agents"], opencode: local ? [] : ["opencode", "claude", "agents"],
    qwen: [], // --safe-mode turns skills off
    kimi: ["kimi", "agents"], agy: ["agy"],
  };
  // qwen's safe mode drops extensions too, and nobody reads another agent's plugin folders.
  if (skill.plugin) return cli !== "qwen" && skill.owners.includes(cli);
  return skill.owners.some((o) => own[cli].includes(o));
}

/**
 * Copies the shared skills an agent lacks into its worktree, where every sandbox can read them, and
 * returns the lines that tell it about them.
 */
export function lendSkills(worktree: string, cli: CliName, shared: Skill[], local = false): string {
  rmSync(join(worktree, SKILLS_DIR), { recursive: true, force: true });
  const lines = shared.filter((skill) => !hasSkill(cli, skill, local)).map((skill) => {
    const folder = skill.name.replace(/[^\w.-]+/g, "-").replace(/^\.+/, "");
    const to = join(worktree, SKILLS_DIR, folder);
    if (skill.file) {
      mkdirSync(to, { recursive: true });
      copyFileSync(skill.file, join(to, "SKILL.md"));
    } else {
      cpSync(realpathSync(skill.dir), to, {
        recursive: true, dereference: true, filter: (path) => !/[\\/](node_modules|\.git)$/.test(path),
      });
    }
    const root = skill.root ? ` (other files it names are in ${skill.root})` : "";
    return `- ${skill.name}: ${skill.description.slice(0, 300)} → ${SKILLS_DIR}/${folder}/SKILL.md${root}`;
  });
  return lines.length ? ["SKILLS borrowed from other agents. When one fits the task, read its file and follow it (do not edit them):", ...lines].join("\n") : "";
}

/** The plugins the operator shared. */
const sharedPlugins = (config: Config) =>
  config.plugins.length ? discoverPlugins().filter((p) => config.plugins.includes(p.name)) : [];

/** Every skill to lend: those shared one by one, and the parts of shared plugins. */
export function sharedSkills(config: Config, root?: string): Skill[] {
  const picked = [
    ...(config.skills.length ? discoverSkills(root).filter((s) => config.skills.includes(s.name)) : []),
    ...sharedPlugins(config).flatMap((p) => [...p.skills, ...p.commands, ...p.agents]),
  ];
  return picked.filter((skill, i) => picked.findIndex((s) => s.name === skill.name) === i);
}

/** Every server to hand out: the shared ones first, then those of shared plugins, one per name. */
export async function sharedServers(config: Config): Promise<McpServer[]> {
  const picked = [
    ...(config.mcp.shared.length ? sharedMcp(await discoverMcp(config.mcp.servers), config.mcp.shared) : []),
    ...sharedPlugins(config).flatMap((p) => p.servers).filter((s) => /^[\w-]+$/.test(s.name)),
  ];
  return picked.filter((server, i) => picked.findIndex((s) => s.name === server.name) === i);
}
