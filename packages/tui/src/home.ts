import { labels } from "@nexus/adapters";
import { renderTurn } from "./transcript.ts";
import { CliName } from "@nexus/protocol";
import { box, clean, fg, fit, pad, rule, sides, spaces, strong, visibleWidth, viewport, wrap } from "./cells.ts";
import { agentIds, commands, enabled, shownRoles, type Workspace } from "./state.ts";
import { action, compact, controls, dot, endFit, heading, okay, selected, shortPath } from "./widgets.ts";

export function onboarding(ui: Workspace, w: number, h: number) {
  const width = Math.min(w, Math.max(94, Math.min(112, Math.round(w * .74))));
  const ready = ui.agents.filter((a) => a.status === "Ready").length;
  const count = ui.agents.length - ready;
  const room = width - 4, compact = room < 89;
  const rows = CliName.options.map((cli, i) => {
    const a = ui.agents.find((item) => item.cli === cli);
    const yes = a?.status === "Ready";
    const line = pad(labels[cli] + " (" + cli + ")", 24) + fg("dim", " · ") + pad(a?.version ? "v" + a.version : "—", 10);
    const badge = !a ? fg("muted", "Probing…") : yes ? fg("green", "[✓ Ready]") : fg(a?.path ? "amber" : "red", "[✗ " + a.status + "]");
    const mark = "[" + (ui.enabled.has(cli) && yes ? "x" : " ") + "] ";
    const label = (i === ui.selected ? selected(mark + fit(line, 37), true) : fg(yes ? "teal" : "dim", mark) + (yes ? line : fg("muted", line))) + " " + badge;
    const remaining = room - visibleWidth(label) - 3;
    return label + (a?.path && !compact && remaining > 14 ? fg("muted", "   Path: " + endFit(shortPath(a.path), remaining - 6)) : "");
  });
  const instructions = controls(action("Space", "Toggle Agent"), selected("[Enter] Continue to Role Setup", true), action("Esc", "Exit"));
  const report = ui.scanning ? fg("blue", "◌  Checking versions and authentication…") :
    okay(`Scan complete: ${ready} agents detected, ${count} unavailable.`);
  const inner = [
    ...(h >= 19 ? [""] : []), "Scanning system PATH for compatible developer CLI agents…",
    ...(h >= 21 ? [""] : []), report, "", ...rows, "",
    ...(compact ? [fg("muted", endFit(ui.agents[ui.selected]?.path ?? "No executable found", room))] : []),
    rule(room),
    ...(h >= 22 ? [""] : []),
    ...wrap("ℹ Selected agents will be available for role routing in /settings.", room).map((s) => fg("muted", s)),
    ...(h >= 20 ? [fg("muted", "Press L to sign in or connect a provider key before choosing agents."), ""] : []),
  ];
  const panel = box(width, heading("Welcome to NEXUS CLI — Agent Auto-Discovery"), viewport(inner, Math.min(h - 2, inner.length), ui.selected + 6),
    { centered: true, foot: instructions });
  const margin = spaces(Math.floor((w - width) / 2));
  return [...Array(Math.max(0, Math.floor((h - panel.length) / 2))).fill(""), ...panel.map((line) => margin + line)];
}

export function home(ui: Workspace, w: number, h: number) {
  if (ui.chat.length) {
    const lines: string[] = [];
    ui.toolRows = [];
    ui.toolOrder = [];
    ui.allToolIds = [];
    for (const [index, turn] of ui.chat.entries()) renderTurn(turn, index, lines, w, ui, ui.now, ui.config.theme, ui.config.tui.toolDensity, ui.config.tui.hideThinking);
    const selected = ui.toolRows.find((row) => row.id === ui.toolFocus);
    if (ui.toolAnchor != null && selected) {
      ui.scroll = Math.max(0, lines.length - h - selected.startRow + Math.max(0, ui.toolAnchor - ui.toolTop));
    }
    ui.toolAnchor = undefined;
    ui.scroll = Math.min(ui.scroll, Math.max(0, lines.length - h));
    const end = lines.length - ui.scroll;
    const start = Math.max(0, end - h);
    ui.toolOffset = start;
    ui.toolHeight = h;
    if (!selected) ui.toolFocus = undefined;
    ui.toolRows = ui.toolRows.filter((r) => r.endRow >= start && r.startRow < end).map((r) => ({
      id: r.id, startRow: ui.toolTop + Math.max(0, r.startRow - start),
      endRow: ui.toolTop + Math.min(h - 1, r.endRow - start),
    }));
    return lines;
  }
  if (ui.config.tui.quietStartup) return [
    heading("NEXUS CLI") + dot + shortPath(ui.root) + dot + clean(ui.branch || "no branch"),
    ...ui.warnings.map((warning) => fg("amber", "! " + clean(warning))),
  ];
  const list = ui.agents.filter((a) => enabled(ui.config, a.cli) && (a.path || shownRoles(ui.config, a.cli).length));
  const spacious = h >= 23;
  const rows = list.map((a) => {
    const ready = a.status === "Ready";
    const tone = ready ? "green" : a.path ? "amber" : "red";
    return "  " + fg(tone, ready ? "✓ " : "✗ ") + pad(labels[a.cli] + " (" + a.cli + ")", 24) +
      fg("muted", pad(a.version ? "v" + a.version : "—", 11)) + fg(tone, pad("[" + a.status + "]", ready ? 10 : 20)) +
      (ready || w >= 100 ? "Role: " + (shownRoles(ui.config, a.cli).join(", ") || "Unassigned") : "");
  });
  const spacing = spacious ? [""] : [];
  const run = ui.engine.run;
  return [
    ...spacing, "Welcome to " + heading("NEXUS CLI") + " — Local Multi-Agent Swarm Orchestrator",
    ...spacing, "Running local orchestration across isolated Git branches.", "",
    heading("Connected Agents:"), ...spacing, ...rows,
    ...(!rows.length ? [fg("muted", ui.scanning ? "  Scanning PATH…" : "  No active CLI agents. Open /agents to rescan.")] : []),
    "", "Current repository: " + (ui.remote ? clean(ui.remote) : shortPath(ui.root)) + fg("muted", " (" + (ui.branch || "no branch") + ")"),
    ...spacing, "Send a message to chat or edit files. Use " + fg("teal", "/goal") + " for parallel work.",
    ...(run ? ["", fg("muted", "Last swarm " + run.runId) + dot + fg(run.status === "FAILED" ? "red" : "teal", run.status) + dot +
      clean(run.goal) + "  /status"] : []),
    ...ui.warnings.slice(0, 2).map((s) => fg("amber", "! " + clean(s))),
  ];
}

const isLocal = (url?: string) => /\/\/(127\.0\.0\.1|localhost|\[::1\])(:|\/|$)/.test(url ?? "");

export function agents(ui: Workspace, w: number, h: number) {
  const roomy = h >= 28, width = w - 4;
  const full = width >= 110, medium = width >= 88;
  const names = ["AGENT / CLI COMMAND", "VERSION", "ACTIVE SLOTS", "HEALTH / LATENCY", "ASSIGNED ROLES", "PATH / BINARY"];
  const widths = full ? [27, 10, 16, 22, Math.floor((width - 85) / 2), Math.ceil((width - 85) / 2)]
    : medium ? [25, 10, 13, 18, width - 74] : [21, 9, 7, 16, width - 61];
  const row = (values: string[]) => widths.map((n, i) => pad(values[i], n)).join("  ");
  const running = ui.engine.run?.tasks.filter((t) => t.status === "RUNNING" || t.status === "WAIT_PERM") ?? [];
  const list = CliName.options.map((cli, i) => {
    const a = ui.agents.find((a) => a.cli === cli);
    const use = enabled(ui.config, cli);
    const ready = use && a?.status === "Ready";
    const tone = ready ? "green" : !use || a?.path ? "amber" : "red";
    const slots = running.filter((t) => t.cli === cli).length;
    const limit = a?.path && use ? ui.config.cliLimits[cli] ?? 2 : 0;
    const gauge = limit > 0 && medium ? "[" + "■".repeat(Math.min(4, slots)) + "□".repeat(Math.max(0, Math.min(4, limit) - slots)) + "] " : "";
    const health = !use ? "Disabled" : !a ? "Probing…" : !a.path ? "Not in PATH" : ready ? "Healthy" : a.status;
    return row([
      fg(tone, ready ? "[✓] " : "[×] ") + selected(labels[cli] + (medium ? " (" + cli + ")" : ""), ui.selected === i),
      a?.version ? "v" + a.version : "—", gauge + slots + "/" + limit + (full ? " active" : ""),
      fg(tone, "[" + health + "]") + (ready ? " " + a!.latencyMs + "ms" : ""),
      shownRoles(ui.config, cli).join(", ") || "—", a?.path ? endFit(shortPath(a.path), widths[5] ?? 0) : "—",
    ]);
  });
  const current = ui.agents[ui.selected];
  const details = current ? [fg("muted", fit(`${current.cli} · ${current.auth === "unknown" ? "Auth unverified" : "Auth " + current.auth} · ${current.path ?? current.status}`, width))] : [];
  const table = box(w, heading("AI CLI AGENTS & WORKER SLOTS STATUS"), [
    fg("muted", row(names)), rule(width), ...list, ...(roomy || !full ? [rule(width), ...details] : []),
  ]);
  const llama = ui.llama;
  const health = llama?.ready ? fg("green", "[ ONLINE ]") : fg("amber", llama ? "[ " + llama.health.status.toUpperCase() + " ]" : "[ probing ]");
  const loaded = (name: string) => llama?.props?.model === name || llama?.models.length === 1;
  const models = llama?.models.map((name) => {
    const meta = llama.info[name] ?? {};
    const size = meta.sizeBytes ? "   " + (meta.sizeBytes / 1024 ** 3).toFixed(1) + " GB" : "";
    const context = meta.context ? "   Context: " + compact(meta.context) : "";
    return "– " + clean(name) + (loaded(name) && llama.props?.status !== "sleeping" ? fg("green", "   [● Loaded / Active]") : fg("muted", "   [○ Standby]")) +
      fg("muted", size + context);
  }) ?? [];
  const local = box(w, heading("LOCAL INFERENCE & LLAMA.CPP ENDPOINT"), [
    fg("teal", "● ") + "llama.cpp server: " + (llama?.endpoint ?? ui.config.llamaEndpoint ?? "…") + dot + health +
      (llama ? dot + `Ping: ${llama.health.latencyMs}ms` : "") + (ui.host && isLocal(llama?.endpoint) ? dot + ui.host : ""),
    ...(roomy ? [rule(width)] : []),
    ...(models.length ? models.slice(0, Math.max(1, h - 26)) : [fg("muted", "No local models reported")]),
    ...(llama?.props ? [`Server: ${llama.props.status}   ·   Slots: ${llama.props.busySlots}/${llama.props.totalSlots} busy`] : []),
    ...(roomy ? [rule(width)] : []),
    "Fallback: " + (ui.config.fallback ? ui.config.fallback.cli + " / " + (ui.config.fallback.model ?? "first available model") +
      " takes over on a cloud rate limit" : "Disabled"),
    `Total parallel capacity: ${ui.config.maxWorkers} worker slots` + dot + `Active: ${running.length}/${ui.config.maxWorkers}` +
      dot + agentIds(ui).length + " installed agents",
  ]);
  return [...(roomy ? ["> " + fg("teal", "/agents"), rule(w), ""] : []), ...table, ...(roomy ? [""] : []), ...local];
}

export function help(ui: Workspace, w: number) {
  // Wide terminals show two columns, so every command fits without scrolling.
  const half = Math.ceil(commands.length / 2);
  const cell = ([name, , text]: string[]) => fg("teal", pad("/" + name, 18)) + fit(text, Math.floor(w / 2) - 21);
  const list = w >= 108
    ? commands.slice(0, half).map((c, i) => "  " + pad(cell(c), Math.floor(w / 2)) + (commands[half + i] ? cell(commands[half + i]) : ""))
    : commands.map(([name, args, text]) => "  " + fg("teal", pad("/" + name, 18)) + pad(args, 19) + text);
  return [heading("NEXUS CLI  ·  Commands"), "", ...list, "",
    rule(w), "Shift+Tab switches accept edits, plan mode and auto mode.",
    "Tab completes a command or @path. Shift+Enter or Ctrl+J inserts a line; ↑/↓ move between lines.",
    "!command runs in your shell (!! keeps it from agents). Ctrl+S redirects, Ctrl+G editor, Ctrl+V image.",
    "After /voice, hold Space and speak; release to put the words in the prompt.",
    "Ctrl+R searches prompt history. Ctrl+C interrupts once; press twice to exit. Ctrl+D exits an empty prompt.",
    "Tool cards fold; ↑/↓ density lives in /settings (compact, balanced, detailed).",
    "The planner and all workers share /memory for this repository.",
    "Configuration  " + shortPath(ui.configPath),
    ui.persistent ? "Use /detach to leave a run active, then nexus attach to reconnect." : "This session runs in the foreground.",
  ];
}
