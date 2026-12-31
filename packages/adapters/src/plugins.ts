import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import { homedir } from "node:os";
import { basename, join, resolve } from "node:path";
import type { CliName } from "@nexus/protocol";
import { jsonServers, readJson, type McpServer } from "./mcp.ts";
import { head, skillFolders, skillHeader, type Skill } from "./skill-files.ts";

/**
 * A plugin as some agent has it installed. Its skills, commands, subagents and MCP servers can be
 * handed to another agent; hooks, apps and program code only mean something inside their own.
 */
export interface Plugin {
  name: string;
  description: string;
  dir: string;
  /** Agents that have it switched on, and those where it is installed but off. */
  owners: CliName[];
  off: CliName[];
  skills: Skill[];
  commands: Skill[];
  agents: Skill[];
  servers: McpServer[];
  stays: string[];
}

const list = (value: unknown) => (Array.isArray(value) ? value : [value]).filter((v): v is string => typeof v === "string");
const entries = (dir: string) => { try { return readdirSync(dir); } catch { return []; } };
const isDir = (path: string) => { try { return statSync(path).isDirectory(); } catch { return false; } };

function markdown(path: string): string[] {
  if (!isDir(path)) return path.endsWith(".md") && existsSync(path) ? [path] : [];
  return entries(path).flatMap((e) => markdown(join(path, e)));
}

/** `${CLAUDE_PLUGIN_ROOT}` and relative paths only resolve while the plugin's own agent loads it. */
function pluginServers(dir: string, manifest: any, owner: McpServer["owner"]): McpServer[] {
  const declared = manifest.mcpServers;
  const file = readJson(resolve(dir, typeof declared === "string" ? declared : ".mcp.json"));
  const servers: Record<string, any> = declared && typeof declared === "object" ? declared : file.mcpServers ?? file;
  return Object.entries(servers).flatMap(([name, raw]) => {
    if (!raw || typeof raw !== "object" || raw.enabled === false || raw.disabled) return [];
    const s = JSON.parse(JSON.stringify(raw), (_, v) => typeof v === "string"
      ? v.replace(/\$\{(?:CLAUDE_|CODEX_)?PLUGIN_ROOT\}/g, () => dir) : v);
    const cwd = typeof s.cwd === "string" ? resolve(dir, s.cwd) : dir;
    const local = (v: string) => /^\.\.?[\\/]/.test(v) ? resolve(cwd, v) : v;
    if (typeof s.command === "string") s.command = local(s.command);
    if (Array.isArray(s.args)) s.args = s.args.map(local);
    const found = jsonServers({ mcpServers: { [name]: s } }, owner);
    return s.env_vars ? found.map((f) => ({ ...f, forward: list(s.env_vars.map((v: any) => v?.name ?? v)) })) : found;
  });
}

/** One installed copy. `cli` has it; `on` says whether that agent loads it. */
function read(cli: CliName, dir: string, manifest: any, fallback: string, on: boolean): Plugin {
  let name = typeof manifest.name === "string" ? manifest.name : fallback;
  // ChatGPT apps are named by their database id.
  if (/^app-[0-9a-f]{20,}$/.test(name)) name = manifest.interface?.displayName ?? name;
  const item = (label: string, path: string, description: string, file?: string): Skill =>
    ({ name: label, description, dir: path, owners: on ? [cli] : [], plugin: name, root: dir, ...(file ? { file } : {}) });
  const skills = (manifest.skills ? list(manifest.skills) : ["skills"]).flatMap((p) => skillFolders(resolve(dir, p), 3))
    .flatMap((folder) => {
      try {
        const header = skillHeader(head(join(folder, "SKILL.md")));
        return [item(header.name ?? basename(folder), folder, header.description ?? "")];
      } catch { return []; }
    });
  const prompts = (key: "commands" | "agents", about: string) =>
    (manifest[key] ? list(manifest[key]) : [key]).flatMap((p) => markdown(resolve(dir, p))).flatMap((file) => {
      try {
        const header = skillHeader(head(file));
        return [item(`${name}:${basename(file, ".md")}`, dir, `${about}: ${header.description ?? basename(file, ".md")}`, file)];
      } catch { return []; }
    });
  return {
    name, description: typeof manifest.description === "string" ? manifest.description : "", dir,
    owners: on ? [cli] : [], off: on ? [] : [cli],
    skills, commands: prompts("commands", "Command"), agents: prompts("agents", "Subagent instructions"),
    // Nobody loads a switched-off plugin's server, so every agent has to be handed it.
    servers: pluginServers(dir, manifest, on ? cli : "nexus"),
    stays: [
      ...(manifest.hooks || existsSync(join(dir, "hooks")) ? ["hooks"] : []),
      ...(manifest.apps || existsSync(join(dir, ".app.json")) ? ["apps"] : []),
    ],
  };
}

function claudePlugins(home: string): Plugin[] {
  const installed = readJson(join(home, ".claude/plugins/installed_plugins.json")).plugins ?? {};
  // NEXUS starts claude with user settings only, so a project's switch does not count.
  const enabled = readJson(join(home, ".claude/settings.json")).enabledPlugins ?? {};
  return Object.entries<any>(installed).flatMap(([id, copies]) => {
    const dir = [copies].flat().at(-1)?.installPath;
    return typeof dir === "string" && isDir(dir)
      ? [read("claude", dir, readJson(join(dir, ".claude-plugin/plugin.json")), id.split("@")[0], !!enabled[id])] : [];
  });
}

/** Read from disk: `codex plugin list` goes to the network and can hang. */
function codexPlugins(home: string): Plugin[] {
  let config = "";
  try { config = readFileSync(join(home, ".codex/config.toml"), "utf8"); } catch { /* defaults */ }
  const off = new Set([...config.matchAll(/^\[plugins\."([^"]+)"\]\r?\n(?:(?!\[).*\r?\n)*?enabled\s*=\s*false/gm)].map((m) => m[1]));
  const cache = join(home, ".codex/plugins/cache");
  return entries(cache).flatMap((market) => entries(join(cache, market)).flatMap((folder) => {
    const versions = entries(join(cache, market, folder)).filter((v) => isDir(join(cache, market, folder, v)))
      .sort((a, b) => a.localeCompare(b, undefined, { numeric: true }));
    const version = versions.filter((v) => v !== "latest").at(-1) ?? versions[0];
    if (!version) return [];
    const dir = join(cache, market, folder, version);
    const manifest = readJson(join(dir, ".codex-plugin/plugin.json"));
    return manifest.name ? [read("codex", dir, manifest, folder, !off.has(`${folder}@${market}`))] : [];
  }));
}

function qwenExtensions(home: string): Plugin[] {
  const base = join(home, ".qwen/extensions");
  return entries(base).flatMap((folder) => {
    const dir = join(base, folder);
    const manifest = readJson(join(dir, "qwen-extension.json"));
    return manifest.name ? [read("qwen", dir, manifest, folder, true)] : [];
  });
}

/** opencode's plugins are programs that run inside it: listed, with nothing to hand on. */
function opencodePlugins(home: string): Plugin[] {
  const base = join(home, ".config/opencode");
  const files = ["plugins", "plugin"].flatMap((d) => entries(join(base, d)).filter((f) => /\.[cm]?[jt]s$/.test(f))
    .map((f) => [f.replace(/\.[cm]?[jt]s$/, ""), join(base, d, f)]));
  const packages = ["opencode.json", "opencode.jsonc"].flatMap((f) => list(readJson(join(base, f)).plugin)).map((p) => [p, base]);
  // A config entry is a package (`name@version`) or a path to one of those files.
  const named = [...files, ...packages.map(([spec, dir]) => [spec.replace(/\.[cm]?[jt]s$/, "")
    .replace(/^(?:\.{1,2}|file:|\/).*\//, "").replace(/(?<=.)@[^@/]*$/, ""), dir])];
  return named.filter(([name], i) => named.findIndex(([n]) => n === name) === i).map(([name, dir]) => ({
    name, description: "An opencode plugin: program code that runs inside opencode", dir,
    owners: ["opencode"], off: [], skills: [], commands: [], agents: [], servers: [], stays: ["its code"],
  }));
}

/** Every installed plugin; copies of one name (two marketplaces, two agents) become one row. */
export function discoverPlugins(home = homedir()): Plugin[] {
  const found = new Map<string, Plugin>();
  for (const plugin of [...claudePlugins(home), ...codexPlugins(home), ...qwenExtensions(home), ...opencodePlugins(home)]) {
    const known = found.get(plugin.name);
    if (!known) { found.set(plugin.name, plugin); continue; }
    for (const kind of ["skills", "commands", "agents"] as const) {
      for (const item of plugin[kind]) {
        const same = known[kind].find((i) => i.name === item.name);
        if (same) same.owners = [...new Set([...same.owners, ...item.owners])];
        else known[kind].push(item);
      }
    }
    known.servers.push(...plugin.servers.filter((s) => !known.servers.some((k) => k.name === s.name)));
    known.owners = [...new Set([...known.owners, ...plugin.owners])];
    known.off = [...new Set([...known.off, ...plugin.off])].filter((cli) => !known.owners.includes(cli));
    known.stays = [...new Set([...known.stays, ...plugin.stays])];
    known.description ||= plugin.description;
  }
  return [...found.values()].sort((a, b) => a.name.localeCompare(b.name));
}

/** Whether there is anything another agent could use. */
export const portable = (plugin: Plugin) =>
  plugin.skills.length + plugin.commands.length + plugin.agents.length + plugin.servers.length > 0;
