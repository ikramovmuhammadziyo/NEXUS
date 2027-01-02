import { effortsFor, labels, LLAMA_ENDPOINT } from "@nexus/adapters";
import { type RoleConfig, CliName, type Config } from "@nexus/protocol";
import { box, clean, fg, fit, pad, rule, spaces, strong, viewport, visibleWidth, wrapWords, type Tone } from "./cells.ts";
import { roleLabels, roles, type Workspace } from "./state.ts";
import { compactLabel } from "./tools.ts";
import { dot, heading, progress, selected } from "./widgets.ts";

const duties: Record<string, string> = {
  planner: "orchestrator", backend: "core logic", frontend: "components", database: "schema & queries",
  tester: "unit tests", docs: "documentation", reviewer: "audit & merge",
};
export const columns = ["Agent", "Model", "Paths", "Instructions", "Transport", "Auto-approve", "Read-only"];
export const sections = ["CONCURRENCY LIMITS (maxParallel)", "GIT WORKTREE ISOLATION SETTINGS", "RATE-LIMIT & FALLBACK BEHAVIOR", "LOCAL BUDGETS · ROLLING 5h"];
export interface Setting {
  group: number;
  title: string;
  value: string | number | boolean;
  set: (s: string) => void;
  min?: number;
  max?: number;
  unit?: string;
}

const splitList = (s: string) => s.split(",").map((v) => v.trim()).filter(Boolean);

export function settings(config: Config): Setting[] {
  const list = config.enabledAgents ?? CliName.options;
  const limitRows = list.map((cli): Setting => ({
    group: 0, title: labels[cli] + " (" + cli + ")", value: config.cliLimits[cli] ?? 2, min: 1, max: 64,
    set: (v) => { config.cliLimits[cli] = Number(v); },
  }));
  const fields: Setting[] = [
    ...limitRows,
    { group: 0, title: "Global Swarm Max Cap", value: config.maxWorkers, min: 1, max: 128, set: (s) => { config.maxWorkers = Number(s); } },
    { group: 1, title: "Auto-merge on pass", value: !!config.autoMerge, set: (s) => { config.autoMerge = s === "true"; } },
    { group: 1, title: "Clean up after merge", value: config.autoCleanup, set: (s) => { config.autoCleanup = s === "true"; } },
    { group: 1, title: "Copy into worktrees", value: config.bootstrapCopy.join(", "), set: (s) => { config.bootstrapCopy = splitList(s); } },
    { group: 1, title: "Symlink into worktrees", value: config.bootstrapLink.join(", "), set: (s) => { config.bootstrapLink = splitList(s); } },
    { group: 1, title: "Bootstrap command", value: config.bootstrapCommand ?? "", set: (s) => { config.bootstrapCommand = s || undefined; } },
    { group: 1, title: "Pre-merge test command", value: config.testCommand ?? "", set: (s) => { config.testCommand = s || undefined; } },
    { group: 1, title: "Task timeout", unit: "s", value: config.taskTimeoutMs / 1000, min: 1, max: 2147483, set: (s) => { config.taskTimeoutMs = Number(s) * 1000; } },
    { group: 2, title: "Switch accounts on a limit", value: config.switchAccounts, set: (s) => { config.switchAccounts = s === "true"; } },
    { group: 2, title: "Hand over to another agent", value: config.handover, set: (s) => { config.handover = s === "true"; } },
    { group: 2, title: "Fallback on rate limit", value: !!config.fallback, set: (s) => {
      if (s === "true" && config.enabledAgents && !config.enabledAgents.includes("opencode")) throw new Error("Enable OpenCode in /agents first");
      config.fallback = s === "true" ? { cli: "opencode" } : undefined;
    } },
    { group: 2, title: "Local fallback model", value: config.fallback?.model ?? "", set: (s) => {
      if (!config.fallback) throw new Error("Enable fallback first");
      config.fallback.model = s || undefined;
    } },
    { group: 2, title: "Local endpoint URL", value: config.llamaEndpoint ?? LLAMA_ENDPOINT, set: (s) => { config.llamaEndpoint = s || undefined; } },
    { group: 2, title: "Max API retries", value: config.maxRetries, min: 0, max: 10, set: (s) => { config.maxRetries = Number(s); } },
    { group: 2, title: "Backoff starts at", value: config.retryDelayMs, min: 1, max: 60000, unit: "ms", set: (s) => { config.retryDelayMs = Number(s); } },
    { group: 2, title: "Resume on quota reset", value: config.autoResume, set: (s) => { config.autoResume = s === "true"; } },
  ];
  for (const cli of list) {
    for (const key of ["tokens", "usd"] as const) fields.push({
      group: 3, title: cli + (key === "usd" ? " · USD" : " · tokens"), value: String(config.budgets[cli]?.[key] ?? ""),
      set: (s) => { (config.budgets[cli] ??= {})[key] = s ? Number(s) : undefined; },
    });
  }
  return fields;
}

export type SettingsAction = "roles" | "models" | "limits" | "budgets" | "usage" | "agents";
export type SettingsChoiceId = SettingsAction | "theme" | "tui" | "hideThinking" | "quietStartup" | "autocompleteRows" | "wheelRows" | "density" | "click" | "compact";

export interface SettingsChoice {
  id: SettingsChoiceId;
  label: string;
  value: string;
  description: string;
  /** Present when the option opens another screen. */
  action?: SettingsAction;
  /** Present when Enter/Space or ←/→ cycles through values. */
  values?: string[];
}

/** The top-level `/settings` picker, shaped like pi's SettingsList and Kimi's Settings selector. */
export function settingsChoices(ui: Workspace): SettingsChoice[] {
  const config = ui.config;
  const all = roles(config);
  const clis = new Set([...(config.enabledAgents ?? []), ...all.map(([, role]) => role.cli)]).size;
  const budgets = Object.values(config.budgets).filter((item) => item && (item.tokens || item.usd)).length;
  const ready = ui.agents.filter((agent) => agent.status === "Ready").length;
  const choices: SettingsChoice[] = [
    {
      id: "roles", label: "Roles & Agents", value: all.length + " roles", action: "roles",
      description: "Assign a CLI agent, model and effort to each role; add or remove custom roles.",
    },
    {
      id: "models", label: "Model Routing", value: "open /model", action: "models",
      description: "Pick the exact model and thinking effort for every role from what each CLI offers.",
    },
    {
      id: "limits", label: "Concurrency & Isolation", value: config.maxWorkers + " workers · " + clis + " CLIs", action: "limits",
      description: "Per-agent parallel slots, Git worktree isolation, timeouts and rate-limit fallback.",
    },
    {
      id: "budgets", label: "Local Budgets", value: budgets ? budgets + " set" : "not set", action: "budgets",
      description: "Rolling 5-hour token and USD limits per CLI, shown as budget bars in /usage.",
    },
    {
      id: "theme", label: "Theme", value: config.theme, values: ["dark", "light", "mono"],
      description: "Colour palette for the terminal UI. Enter or Space cycles dark, light and mono.",
    },
    {
      id: "tui", label: "TUI mode", value: config.tui.fullscreen ? "Fullscreen" : "Regular", values: ["Fullscreen", "Regular"],
      description: "Fullscreen uses the alternate screen, Regular keeps scrollback. Applies next launch.",
    },
    {
      id: "density", label: "Tool call density", value: config.tui.toolDensity, values: ["balanced", "compact", "detailed"],
      description: "Fold repeated commands and choose how many lines each tool call previews.",
    },
    {
      id: "hideThinking", label: "Hide thinking", value: config.tui.hideThinking ? "On" : "Off", values: ["Off", "On"],
      description: "Hide thinking blocks in the transcript. Stored messages and model effort are preserved.",
    },
    {
      id: "quietStartup", label: "Quiet startup", value: config.tui.quietStartup ? "On" : "Off", values: ["Off", "On"],
      description: "Skip the welcome banner and agent list. Keep repository details and warnings.",
    },
    {
      id: "autocompleteRows", label: "Autocomplete max items", value: String(config.tui.autocompleteRows), values: Array.from({ length: 10 }, (_, i) => String(i + 3)),
      description: "Maximum visible slash commands and file suggestions, from 3 to 12.",
    },
    ...(config.tui.fullscreen || config.tui.mouseClickExpand ? [{
      id: "wheelRows" as const, label: "Wheel scroll rows", value: String(config.tui.wheelRows), values: Array.from({ length: 10 }, (_, i) => String(i + 1)),
      description: "Rows per wheel step during NEXUS mouse tracking, from 1 to 10.",
    }] : []),
    ...(config.tui.fullscreen ? [] : [{
      id: "click" as const, label: "Click expands tools", value: config.tui.mouseClickExpand ? "On" : "Off", values: ["Off", "On"],
      description: "Click a tool call in chat to expand or fold it. Drag still selects text.",
    }]),
    {
      id: "compact", label: "Auto-compact", value: compactLabel(config.autoCompact), values: ["auto", "150k", "200k", "400k", "off"],
      description: "Context size at which agents summarise. Auto keeps each CLI's own setting.",
    },
    {
      id: "usage", label: "Usage & Quotas", value: "open /usage", action: "usage",
      description: "Session tokens, provider quotas and rolling 5-hour budget bars for each agent.",
    },
    {
      id: "agents", label: "Agents & Local Models", value: ui.agents.length ? ready + "/" + ui.agents.length + " ready" : "open /agents", action: "agents",
      description: "Inspect installed CLI agents, health, worker slots and local llama.cpp models.",
    },
  ];
  return choices;
}

export function settingsPanel(ui: Workspace, w: number, h: number) {
  const choices = settingsChoices(ui);
  const at = Math.max(0, Math.min(ui.selected, choices.length - 1));
  const choice = choices[at];
  const rowWidth = Math.max(24, w - 2);
  const contentWidth = Math.max(20, rowWidth - 4);
  const labelMax = Math.max(1, ...choices.map((item) => visibleWidth(clean(item.label))));
  const valueMax = Math.max(1, ...choices.map((item) => visibleWidth(clean(item.value))));
  const labelWidth = Math.min(labelMax, Math.max(12, contentWidth - 22));
  const valueWidth = Math.min(valueMax, Math.max(4, contentWidth - labelWidth - 4));
  const gap = Math.max(2, contentWidth - labelWidth - valueWidth - 2);
  const rows = choices.map((item, index) => {
    const chosen = index === at;
    const marker = item.action ? "›" : "↻";
    const label = pad(clean(item.label), labelWidth);
    const value = fit(clean(item.value), valueWidth);
    const right = spaces(Math.max(0, valueWidth - visibleWidth(value))) + value;
    if (chosen) return selected("  › " + label + spaces(gap) + right + " " + marker, true);
    return "    " + fg("ink", label) + spaces(gap) + fg("muted", right) + " " + fg("dim", marker);
  });
  const subtitle = "Configure agents, models, limits and terminal behaviour. Simple options save at once.";
  const head = [
    fg("teal", "> /settings") + "  →  " + heading("Settings"),
    ...wrapWords(subtitle, Math.max(20, w - 2)).slice(0, 2).map((line) => fg("muted", "  " + line)),
    "",
  ];
  const tail = [
    "",
    rule(w),
    ...wrapWords(choice?.description ?? "", Math.max(12, w - 4)).slice(0, 3).map((line) => fg("muted", "  " + line)),
  ];
  const available = Math.max(1, h - head.length - tail.length);
  let shown = Math.min(choices.length, available);
  const indicator = choices.length > shown && available > 1;
  if (indicator) shown = Math.min(choices.length, available - 1);
  return [
    ...head,
    ...viewport(rows, shown, at),
    ...(indicator ? [fg("dim", `  (${at + 1}/${choices.length})`)] : []),
    ...tail,
  ];
}

export function rolePanel(ui: Workspace, w: number, h: number) {
  const config = ui.draft ?? ui.config;
  const all = roles(config);
  const width = Math.min(w, Math.max(76, Math.floor(.93 * w)));
  const room = width - 4;
  const roomy = h >= 2 * all.length + 9;
  const labelWidth = room > 88 ? 28 : 20;
  const rows: string[] = [];
  let focus = 0;
  for (const [i, [key, role]] of all.entries()) {
    const chosen = ui.selected === i;
    if (chosen) focus = rows.length;
    const label = (chosen ? fg("teal", "› ") : "  ") + pad(`${i + 1}. ${roleLabels[key] ?? key}`, labelWidth - 2) + fg("muted", " : ");
    const pick = (col: number, text: string, size: number) =>
      selected("[ " + pad(clean(text), size) + " ▼ ]", chosen && ui.field === col);
    const count = all.filter(([, r]) => r.cli === role.cli).length;
    const cli = pick(0, role.cli, 8);
    const model = pick(1, shownModel(ui, role) + (role.effort ? " · " + role.effort : ""), Math.max(10, Math.min(29, room - labelWidth - 43)));
    const flag = ui.agents.find((a) => a.cli === role.cli)?.status;
    const status = flag && flag !== "Ready" ? fg("amber", flag) : fg("green", "Active");
    const hint = "  (" + status + fg("muted", (duties[key] ? ", " + duties[key] : "") + (count > 1 ? " · ×" + count : "")) + ")";
    const globs = role.paths?.join(", ") ?? "";
    rows.push((chosen ? strong(label) : label) + cli + fg("muted", "  →  ") + model + (room >= 88 ? hint : "") +
      (room >= 109 ? fg("muted", "   " + globs) : ""));
    if (roomy) rows.push("");
  }
  const adding = ui.selected === all.length;
  const current = all[ui.selected] ?? all[0];
  const role = current[1];
  const values = [role.cli, (role.model ? shownModel(ui, role) : "Provider default") + (role.effort ? " · effort " + role.effort : ""), role.paths?.join(", ") ?? "**",
    role.instructions || "—", role.transport ?? "headless", role.autoApprove ? "Enabled" : "Off", role.readOnly || current[0] === "planner" ? "Yes" : "No"];
  const detail = fg("teal", (roleLabels[current[0]] ?? current[0]) + " › " + columns[ui.field]) + "   " + clean(values[ui.field] ?? "");
  const header = roomy ? ["", fg("muted", "↑/↓ picks a role, ←/→ picks Agent, Model or another field, Enter changes it."), ""] : [];
  const add = "[+] Add Custom Role  (DevOps, Mobile, i18n…)";
  const bottom = [adding ? selected("› " + add + "  — press Enter", true) : fg("amber", "  " + add), rule(room),
    adding ? fg("muted", "A new role asks for: name, agent, model, folders it may change, what it does.") : detail,
    ...(roomy ? ["", fg("muted", "CLI Limits: " + [...new Set(all.map(([, r]) => r.cli))].map((c) => `${c} (max: ${config.cliLimits[c] ?? 2})`).join("   "))] : [])];
  const available = Math.max(1, Math.min(rows.length, h - header.length - bottom.length - 2));
  const panel = box(width, fg("teal", strong("/settings — Role & Agent Mapping")),
    [...header, ...viewport(rows, available, focus), ...bottom], { centered: true });
  const indent = spaces(Math.floor((w - width) / 2));
  return [...Array(Math.max(0, Math.floor((h - panel.length) / 2))).fill(""), ...panel.map((line) => indent + line)];
}

export function limitsPanel(ui: Workspace, w: number, h: number) {
  const config = ui.draft ?? ui.config;
  const fields = settings(config);
  const group = fields[ui.selected]?.group ?? 0;
  const rows: string[] = [];
  let focus = 0;
  for (const [i, section] of sections.entries()) {
    if (i === 3 && group !== 3) continue;
    if (i !== 3 && group === 3) continue;
    const controls: string[] = [];
    if (i === 0 && h >= 34) controls.push(fg("muted", "Configure the maximum simultaneous subprocess instances allowed per AI CLI agent:"));
    if (i === 1 && h >= 28) controls.push("  Git Worktree" + dot + "Isolated Directory & Branch" + dot + ".worktrees/");
    if (i === 1 && h >= 36) controls.push("  Conflict Resolution" + dot + "Stops for manual review; nothing is merged");
    if (i === 2 && h >= 28) controls.push("  Fallback Agent Target" + dot + "OpenCode / llama.cpp");
    for (const [index, item] of fields.entries()) {
      if (i !== item.group) continue;
      const focusHere = index === ui.selected;
      if (focusHere) focus = rows.length + controls.length + 1;
      const label = (focusHere ? fg("teal", "› ") : "  ") + pad(item.title, 25) + fg("muted", " :  ");
      let text: string;
      if (typeof item.value === "boolean") text = item.value ? fg("green", "[x] ENABLED") : fg("muted", "[ ] OFF");
      else if (item.group === 0) {
        const max = Math.max(config.maxWorkers, Number(item.value));
        text = progress(Number(item.value) / max, 14, "ink") + "  " + item.value +
          (item.title.startsWith("Global") ? (w >= 100 ? " simultaneous workers max" : " workers max") : " / " + max + " instances" + (w >= 100 ? fg("muted", `  (maxParallel: ${item.value})`) : ""));
        if (config.fallback && item.title.endsWith("(" + config.fallback.cli + ")")) text += fg("amber", "  [Local Mode Enabled]");
      } else text = clean(String(item.value || (item.value === 0 ? 0 : "—"))) + (item.unit ?? "");
      if (item.title === "Local endpoint URL" && ui.llama?.endpoint === item.value) text +=
        ui.llama.ready ? fg("green", "  [● Connected]") : fg("amber", "  [○ Offline]");
      controls.push(label + selected(text, focusHere));
    }
    const tone: Tone = i === group ? "teal" : "border";
    rows.push(...box(w, heading(section), controls, { kind: i === group ? "double" : "square", tone }));
    if (h >= 32) rows.push("");
  }
  const title = group === 3 ? "Budget thresholds" : "Concurrency Limits & Git Worktree Isolation";
  return [fg("teal", "> /settings") + "  →  " + heading(title), ...viewport(rows, h - 1, focus)];
}

export function quickRouting(ui: Workspace, w: number, h: number) {
  const config = ui.draft ?? ui.config;
  const list = roles(config);
  const width = Math.min(80, w - 2);
  const rows = list.map(([key, role], i) => {
    const chosen = ui.selected === i;
    const pick = (text: string, field: number) => selected("[ " + text + " ▼ ]", chosen && ui.field === field);
    return (chosen ? fg("teal", "› ") : "  ") + pad(roleLabels[key] ?? key, 22) + " " + pick(pad(role.cli, 8), 0) +
      " → " + pick(pad(clean(shownModel(ui, role)), width - 52), 1);
  });
  const current = list[ui.selected];
  rows.push(selected((current ? "  " : "› ") + "[+] Add Custom Role", !current));
  return box(width, heading("/settings — Agent & Model Routing"), [
    ...viewport(rows, Math.max(1, Math.min(5, h - 6)), ui.selected), rule(width - 4),
    fg("teal", current ? (roleLabels[current[0]] ?? current[0]) + " › " + columns[ui.field] : "New role") + dot + "Applies to future runs",
    fg("muted", "[←/→] Field   [Enter] Edit   [Ctrl+S] Save   [Esc] Cancel"),
  ], { kind: "double", fill: "surface" });
}

/** The exact model behind an alias or the default, when the CLI has said. */
export function shownModel(ui: Workspace, role: RoleConfig) {
  const resolves = ui.models[role.cli]?.details[role.model ?? "default"]?.resolves;
  return role.model ? resolves ?? role.model : resolves ? "default · " + resolves : "default";
}

/** `/model`: who runs each role, and what each agent can offer. */
export function modelPanel(ui: Workspace, w: number, h: number) {
  const config = ui.config;
  const all = roles(config);
  const room = w - 4;
  const compact = room < 96;
  const nameWidth = compact ? 20 : 27;
  const agentWidth = 8, effortWidth = compact ? 7 : 8;
  const frame = compact ? 4 : 6; // "[x ▼]" or "[ x ▼ ]"
  const arrow = compact ? " " : "  →  ", gap = compact ? " " : "  ";
  const modelWidth = Math.max(10, Math.min(36, room - 2 - nameWidth - agentWidth - effortWidth - 3 * frame - arrow.length - gap.length));
  const rows = all.map(([key, role], i) => {
    const chosen = ui.selected === i;
    const pick = (col: number, text: string, size: number) =>
      selected((compact ? "[" : "[ ") + pad(clean(text), size) + (compact ? " ▼]" : " ▼ ]"), chosen && ui.field === col);
    const efforts = effortsFor(role.cli, ui.models[role.cli], role.model);
    const effort = !efforts ? "…" : efforts.length ? role.effort ?? "default" : "—";
    return (chosen ? fg("teal", "› ") : "  ") + pad(roleLabels[key] ?? key, nameWidth) + pick(0, role.cli, agentWidth) + fg("muted", arrow) +
      pick(1, shownModel(ui, role), modelWidth) + gap + pick(2, effort, effortWidth);
  });
  const adding = ui.selected === all.length;
  rows.push(adding ? selected("› [+] Add Custom Role  — press Enter", true) : fg("amber", "  [+] Add Custom Role"));
  const clis = [...new Set([...(config.enabledAgents ?? []), ...all.map(([, r]) => r.cli)])];
  const focused = all[ui.selected]?.[1].cli;
  // The focused agent goes first so its full list is never the part cut off.
  const offered = clis.sort((a, b) => Number(b === focused) - Number(a === focused)).flatMap((cli) => {
    const list = ui.models[cli];
    const title = (cli === focused ? fg("teal", "● ") : "  ") + heading(labels[cli]);
    if (!list) return [title + fg("muted", "  reading models…")];
    const without = list.models.filter((id) => list.details[id] && !list.details[id].efforts.length).length;
    const names = clean(list.models.join(" · ")) || "none listed";
    const head = title + fg("muted", `  ${list.models.length} models` + (without ? ` · ${without} without effort` : "") + (list.note ? " · " + list.note : ""));
    return cli === focused ? [head, ...wrapWords(names, room - 4).map((line) => "    " + line)] : [head, "    " + fg("muted", fit(names, room - 4))];
  });
  const table = box(w, fg("teal", strong("/model — Agent, model and effort for each role")), viewport(rows, Math.min(rows.length, Math.max(3, h - 8)), ui.selected));
  const space = Math.max(3, h - table.length - 2);
  return [...table, ...box(w, heading("Models your agents offer"), offered.slice(0, space))];
}
