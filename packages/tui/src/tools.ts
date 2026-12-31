import { hasSkill, mcpFor, portable, type McpServer, type Plugin, type Skill } from "@nexus/adapters";
import { CliName, McpEntry, ServerName, type Config, type Mode } from "@nexus/protocol";
import { box, clean, fg, fit, pad, rule, viewport, wrapWords } from "./cells.ts";
import { openDialog } from "./edit.ts";
import { clamp, enabled, type Workspace } from "./state.ts";
import type { Press } from "./terminal.ts";
import { heading, selected, shortPath } from "./widgets.ts";

/* Modes (Shift+Tab) */

export const modes: Mode[] = ["accept", "plan", "auto"];
export const modeName: Record<Mode, string> = { plan: "plan mode", accept: "accept edits on", auto: "auto mode" };
export const modeHelp: Record<Mode, string> = {
  plan: "Plan mode: agents only read and plan. Nothing changes until you proceed.",
  accept: "Accept edits: agents edit files. /goal plans run at once.",
  auto: "Auto mode: agents approve their own commands. /goal plans run at once.",
};
export const modeTag = (mode: Mode) => fg(mode === "plan" ? "teal" : mode === "accept" ? "green" : "amber",
  (mode === "plan" ? "‖ " : "▸▸ ") + modeName[mode] + " (shift+tab)");

/* /autocompact */

/** "200k", "1m", "150000", "off" or "auto" (undefined: each CLI's own setting). */
export function parseCompact(text: string): Config["autoCompact"] {
  const value = text.trim().toLowerCase().replace(/[,_ ]/g, "");
  if (value === "auto" || value === "default") return undefined;
  if (value === "off") return "off";
  const match = value.match(/^(\d+(?:\.\d+)?)([km])?$/);
  const tokens = match ? Math.round(Number(match[1]) * (match[2] === "m" ? 1e6 : match[2] === "k" ? 1e3 : 1)) : 0;
  if (tokens < 100_000 || tokens > 2_000_000) throw new Error("Use a size from 100k to 2m, or off, or auto");
  return tokens;
}

export const compactLabel = (value: Config["autoCompact"]) =>
  value === undefined ? "auto" : value === "off" ? "off" : value % 1000 ? String(value) : value / 1000 + "k";

/** Who actually follows the setting; the others are named so nobody assumes otherwise. */
export function compactNotice(value: Config["autoCompact"]) {
  const who = value === undefined ? "every agent uses its own setting"
    : (value === "off" ? "claude, opencode" : "claude, codex") + " follow · others keep their own";
  return `autocompact ${compactLabel(value)} · ${who}`;
}

/* /mcp */

/** One row per server name, with everyone who has it configured. */
export function serverRows(servers: McpServer[]) {
  const rows = new Map<string, { server: McpServer; owners: McpServer["owner"][] }>();
  for (const server of servers) {
    const row = rows.get(server.name);
    if (!row) rows.set(server.name, { server, owners: [server.owner] });
    else if (!row.owners.includes(server.owner)) row.owners.push(server.owner);
  }
  return [...rows.values()];
}

/** Agents in use that NEXUS would hand this server to. */
const receivers = (ui: Workspace, server: McpServer, owners: McpServer["owner"][]) =>
  CliName.options.filter((cli) => enabled(ui.config, cli) && !owners.includes(cli) && mcpFor(cli, [server]).length
    || cli === "claude" && enabled(ui.config, cli) && owners.includes(cli));

export function mcpPanel(ui: Workspace, w: number, h: number) {
  const rows = serverRows(ui.servers ?? []);
  const inner = w - 4;
  const name = Math.min(26, Math.floor(inner * .3)), owners = Math.min(24, Math.floor(inner * .28));
  const list = rows.map(({ server, owners: from }, i) => {
    const shared = ui.config.mcp.shared.includes(server.name);
    const valid = ServerName.safeParse(server.name).success;
    const to = !valid ? fg("muted", "name cannot be shared") : shared ? fg("green", receivers(ui, server, from).join(", ") || "—") : fg("muted", "—");
    return selected(pad(`${i === ui.selected ? "›" : " "} [${shared ? "x" : " "}] ${clean(server.name)}`, name + 6), i === ui.selected)
      + " " + pad(from.join(", "), owners) + " " + to;
  });
  const add = selected(`${ui.selected === rows.length ? "›" : " "} [+] Add a server to NEXUS`, ui.selected === rows.length);
  const note = ["Shared servers are handed to each agent for its run only; no agent's config file is edited.",
    "agy and kimi cannot take one headless. Read-only roles get none."].flatMap((s) => wrapWords(s, inner));
  const room = Math.max(1, h - note.length - 7);
  return box(w, heading("/mcp — MCP servers, shared between agents"), [
    fg("muted", pad("  Share Server", name + 6) + " " + pad("Configured in", owners) + " Given to"), rule(inner),
    ...(ui.servers ? [...viewport(list, Math.min(room, list.length), Math.min(ui.selected, list.length - 1)), add] : ["Reading each agent's servers…"]),
    rule(inner), ...note.map((s) => fg("muted", s)),
  ]);
}

/** Splits like a shell would for quotes, without running one. */
export const words = (line: string) => (line.match(/"[^"]*"|'[^']*'|\S+/g) ?? []).map((s) => s.replace(/^(["'])(.*)\1$/, "$2"));

/** `[NAME=env:VAR ...] command args` or a URL. */
export function serverEntry(line: string): McpEntry {
  const parts = words(line.trim());
  if (/^https?:\/\//i.test(parts[0] ?? "")) return McpEntry.parse({ url: parts[0] });
  const env: Record<string, string> = {};
  while (/^\w+=/.test(parts[0] ?? "")) {
    const [key, ...value] = parts.shift()!.split("=");
    if (!value.join("=").startsWith("env:")) throw new Error(`Write ${key}=env:VARIABLE_NAME so the secret stays out of the config`);
    env[key] = value.join("=");
  }
  if (!parts.length) throw new Error("Enter a command or a URL");
  return McpEntry.parse({ command: parts[0], args: parts.slice(1), env });
}

export function mcpKey(ui: Workspace, key: Press, save: (config: Config, notice: string) => void, rescan: () => void) {
  if (!ui.servers) return; // still being read: a key press must not land on a row that is not there yet
  const rows = serverRows(ui.servers ?? []);
  if (key.name === "up" || key.name === "down") ui.selected = clamp(ui.selected + (key.name === "up" ? -1 : 1), rows.length + 1);
  if (key.name === "r") return rescan();
  const row = rows[ui.selected];
  const next = structuredClone(ui.config);
  const add = () => openDialog(ui, "New MCP server · name", (name) => {
    ServerName.parse(name);
    openDialog(ui, name + " · command or URL", (line) => {
      next.mcp.servers[name] = serverEntry(line);
      next.mcp.shared = [...new Set([...next.mcp.shared, name])];
      save(next, name + " added and shared");
      rescan();
    }, undefined, "", false, "e.g.  npx -y some-mcp-server  ·  API_KEY=env:MY_KEY node server.js  ·  https://host/mcp");
  });
  if (key.name === "a" || (!row && (key.name === "return" || key.name === "space"))) return add();
  if (!row) return;
  const { name } = row.server;
  if (key.name === "space" || key.name === "return") {
    if (!ServerName.safeParse(name).success) throw new Error("This server's name has characters the CLIs do not accept");
    const on = !next.mcp.shared.includes(name);
    next.mcp.shared = on ? [...next.mcp.shared, name] : next.mcp.shared.filter((s) => s !== name);
    save(next, `${name} ${on ? "shared with every agent" : "no longer shared"}`);
  }
  if (key.name === "x") {
    if (!next.mcp.servers[name]) throw new Error("Only servers added here can be removed; this one belongs to " + row.owners.join(", "));
    delete next.mcp.servers[name];
    next.mcp.shared = next.mcp.shared.filter((s) => s !== name);
    save(next, name + " removed");
    rescan();
  }
}

/* /skills */

const filters = ["all", "shared", ...CliName.options] as const;

export function skillRows(ui: Workspace): Skill[] {
  const filter = filters[ui.field] ?? "all";
  const needle = ui.search.toLowerCase();
  // A name that matches comes before a description that only mentions the word.
  const rank = (s: Skill) => !needle || s.name.toLowerCase().startsWith(needle) ? 0 : s.name.toLowerCase().includes(needle) ? 1 : 2;
  return (ui.skills ?? []).filter((s) =>
    (filter === "all" || (filter === "shared" ? ui.config.skills.includes(s.name) : hasSkill(filter, s)))
    && (!needle || s.name.toLowerCase().includes(needle) || s.description.toLowerCase().includes(needle)))
    .sort((a, b) => rank(a) - rank(b));
}

const holders = (skill: Skill) => CliName.options.filter((cli) => hasSkill(cli, skill));

export function skillsPanel(ui: Workspace, w: number, h: number) {
  const rows = skillRows(ui);
  const inner = w - 4;
  const name = Math.min(38, Math.floor(inner * .36)), own = Math.min(24, Math.floor(inner * .24));
  const current = rows[ui.selected];
  const detail = current ? [rule(inner), ...wrapWords(clean(current.description || "No description"), inner).slice(0, 2),
    fg("muted", fit(shortPath(current.dir), inner))] : [];
  const room = Math.max(1, h - detail.length - 6);
  const first = clamp(ui.selected - Math.floor(room / 2), Math.max(1, rows.length - room + 1));
  const list = rows.slice(first, first + room).map((s, i) => {
    const index = first + i;
    const shared = ui.config.skills.includes(s.name);
    return selected(pad(`${index === ui.selected ? "›" : " "} [${shared ? "x" : " "}] ${clean(s.name)}`, name + 6), index === ui.selected)
      + " " + fg(shared ? "green" : "muted", pad(shared ? "all agents" : holders(s).join(", ") || "—", own)) + " " + fg("muted", clean(s.description));
  });
  return box(w, heading(`/skills — ${rows.length} of ${ui.skills?.length ?? 0} · ${ui.config.skills.length} shared`), [
    "Search: " + (ui.search ? clean(ui.search) : fg("muted", "type to filter")) + fg("muted", "    Tab: ") + fg("teal", `[${filters[ui.field] ?? "all"}]`),
    rule(inner),
    ...(ui.skills ? list.length ? list : [fg("muted", "Nothing matches.")] : ["Reading each agent's skill folders…"]),
    ...detail,
  ]);
}

/** Moving, filtering and typing to search work the same on /skills and /plugins. */
function browse(ui: Workspace, key: Press, count: number) {
  const step = key.name === "up" ? -1 : key.name === "down" ? 1 : key.name === "pageup" ? -10 : key.name === "pagedown" ? 10 : 0;
  if (step) ui.selected = clamp(ui.selected + step, count);
  else if (key.name === "tab") { ui.field = (ui.field + 1) % filters.length; ui.selected = 0; }
  else if (key.name === "backspace") { ui.search = ui.search.slice(0, -1); ui.selected = 0; }
  else if (key.text && !key.ctrl && !key.meta && /^[^\x00-\x20\x7f]$/u.test(key.text)) {
    ui.search += key.text; ui.selected = 0;
  }
}

/** Space: share what is highlighted with every agent, or stop. */
function share(ui: Workspace, key: Press, list: "skills" | "plugins", name: string | undefined, save: (config: Config, notice: string) => void) {
  if (!name || (key.name !== "space" && key.name !== "return")) return;
  const on = !ui.config[list].includes(name);
  const next = structuredClone(ui.config);
  next[list] = on ? [...next[list], name] : next[list].filter((s) => s !== name);
  save(next, `${name} ${on ? "shared: agents without it can now use it" : "no longer shared"}`);
}

export function skillsKey(ui: Workspace, key: Press, save: (config: Config, notice: string) => void) {
  const rows = skillRows(ui);
  share(ui, key, "skills", rows[ui.selected]?.name, save);
  browse(ui, key, rows.length);
}

export function pluginsKey(ui: Workspace, key: Press, save: (config: Config, notice: string) => void) {
  const rows = pluginRows(ui);
  const plugin = rows[ui.selected];
  if (plugin && !portable(plugin) && !ui.config.plugins.includes(plugin.name) && (key.name === "space" || key.name === "return"))
    throw new Error(`${plugin.name} only works inside ${[...plugin.owners, ...plugin.off].join(", ")}: it has no skill, command or server to hand on`);
  share(ui, key, "plugins", plugin?.name, save);
  browse(ui, key, rows.length);
}


/* /btw */

export function asidePanel(ui: Workspace, w: number, h: number) {
  const aside = ui.aside;
  if (!aside) return ["No side question yet. Type /btw followed by your question."];
  const inner = w - 4;
  const spinner = "⠋⠙⠹⠸⠼⠴⠦⠧⠇⠏"[Math.floor(ui.now / 120) % 10];
  const body = aside.error ? [fg("red", clean(aside.error))] : aside.answer === undefined
    ? [fg("teal", spinner + " Asking " + aside.by + "…"), fg("muted", "Work in progress continues. Esc cancels the question.")]
    : clean(aside.answer.replaceAll("\n", "\u2028")).split("\u2028").flatMap((line) => line.trim() ? wrapWords(line, inner) : [""]);
  const room = Math.max(3, h - 6);
  const top = clamp(ui.scroll, Math.max(1, body.length - room + 1));
  return box(w, heading("/btw — side question"), [
    ...wrapWords("› " + clean(aside.question), inner).map((s) => fg("teal", s)), rule(inner),
    ...body.slice(top, top + room),
    ...(body.length > room ? [fg("muted", `↑/↓ Scroll · ${top + 1}-${Math.min(body.length, top + room)} of ${body.length}`)] : []),
    ...(aside.answer !== undefined ? [rule(inner), fg("muted", "Answered by " + aside.by + " · not added to the shared memory")] : []),
  ]);
}

/* /plugins */

const some = (n: number, word: string) => n ? [`${n} ${word}${n > 1 && word !== "MCP" ? "s" : ""}`] : [];
const contents = (p: Plugin) => [...some(p.skills.length, "skill"), ...some(p.commands.length, "command"),
  ...some(p.agents.length, "subagent"), ...some(p.servers.length, "MCP")].join(", ");
const installedIn = (p: Plugin) => [...p.owners, ...p.off.map((cli) => cli + " (off)")].join(", ");

export function pluginRows(ui: Workspace): Plugin[] {
  const filter = filters[ui.field] ?? "all";
  const needle = ui.search.toLowerCase();
  const rank = (p: Plugin) => !needle || p.name.toLowerCase().startsWith(needle) ? 0 : p.name.toLowerCase().includes(needle) ? 1 : 2;
  return (ui.plugins ?? []).filter((p) =>
    (filter === "all" || (filter === "shared" ? ui.config.plugins.includes(p.name) : p.owners.includes(filter) || p.off.includes(filter)))
    && (!needle || p.name.toLowerCase().includes(needle) || p.description.toLowerCase().includes(needle)))
    // Those with something to hand on come first: the rest only work where they are.
    .sort((a, b) => Number(portable(b)) - Number(portable(a)) || rank(a) - rank(b));
}

export function pluginsPanel(ui: Workspace, w: number, h: number) {
  const rows = pluginRows(ui);
  const inner = w - 4;
  const name = Math.min(28, Math.floor(inner * .3)), own = Math.min(22, Math.floor(inner * .24));
  const current = rows[ui.selected];
  const detail = current ? [rule(inner), ...wrapWords(clean(current.description || "No description"), inner).slice(0, 2),
    ...wrapWords([contents(current) && "Can be shared: " + contents(current),
      current.stays.length && `Stays in ${[...current.owners, ...current.off].join(", ")}: ${current.stays.join(", ")}`]
      .filter(Boolean).join(" · ") || "Nothing here can be used by another agent", inner),
    fg("muted", fit(shortPath(current.dir), inner))] : [];
  const room = Math.max(1, h - detail.length - 6);
  const first = clamp(ui.selected - Math.floor(room / 2), Math.max(1, rows.length - room + 1));
  const list = rows.slice(first, first + room).map((p, i) => {
    const index = first + i;
    const shared = ui.config.plugins.includes(p.name);
    const box = portable(p) ? `[${shared ? "x" : " "}]` : " · ";
    return selected(pad(`${index === ui.selected ? "›" : " "} ${box} ${clean(p.name)}`, name + 6), index === ui.selected)
      + " " + fg(shared ? "green" : "muted", pad(shared ? "all agents" : installedIn(p), own))
      + " " + fg("muted", contents(p) || "only in " + [...p.owners, ...p.off].join(", "));
  });
  return box(w, heading(`/plugins — ${rows.length} of ${ui.plugins?.length ?? 0} · ${ui.config.plugins.length} shared`), [
    "Search: " + (ui.search ? clean(ui.search) : fg("muted", "type to filter")) + fg("muted", "    Tab: ") + fg("teal", `[${filters[ui.field] ?? "all"}]`),
    rule(inner),
    ...(ui.plugins ? list.length ? list : [fg("muted", "Nothing matches.")] : ["Reading each agent's plugins…"]),
    ...detail,
  ]);
}
