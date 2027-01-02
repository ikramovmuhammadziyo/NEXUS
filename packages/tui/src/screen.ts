import { labels } from "@nexus/adapters";
import { isQuarantined, who } from "@nexus/core";
import { bg, box, clean, CURSOR, fg, fit, frame, overlay, pad, plain, rule, setTheme, sides, spaces, strong, viewport, visibleWidth, wrap, wrapWords, type Frame } from "./cells.ts";
import { agents, help, home, onboarding } from "./home.ts";
import { usage, memory } from "./ledger.ts";
import { dag } from "./plan.ts";
import { limitsPanel, modelPanel, quickRouting, rolePanel, settingsPanel } from "./settings.ts";
import { active, agentIds, choices, defaultStatusline, slashMatches, type Editor, type Screen, type StatuslineItem, type Workspace } from "./state.ts";
import { accountsPanel, pagePanel, runsPanel } from "./everyday.ts";
import { asidePanel, mcpPanel, modeTag, pluginsPanel, skillsPanel } from "./tools.ts";
import { dashboard, logs, merge } from "./workers.ts";
import { action, chatContext, chatCost, controls, dot, endFit, heading, money, selected, shortPath, threshold, usagePill } from "./widgets.ts";

const views: Record<Screen, (ui: Workspace, w: number, h: number) => string[]> = {
  home, onboarding, settings: settingsPanel, models: modelPanel, roles: rolePanel, limits: limitsPanel, status: dashboard, logs, merge, plan: dag, agents, help, usage, memory,
  mcp: mcpPanel, skills: skillsPanel, plugins: pluginsPanel, btw: asidePanel,
  accounts: accountsPanel, runs: runsPanel, page: pagePanel,
};

function header(ui: Workspace, w: number) {
  const setup = ui.screen === "onboarding";
  const settings = ui.screen === "settings" || ui.screen === "roles" || ui.screen === "limits";
  const run = ui.engine.run;
  const label = setup ? "First-Run Onboarding" : settings ? "Configuration Dashboard" : "Multi-Agent Orchestrator";
  const left = [heading("NEXUS CLI v1.0"), ...(w > 104 ? [fg("muted", label)] : []),
    setup ? "System Scan" : fg("muted", "Workspace: ") + shortPath(ui.root)].join(dot);
  const planner = (ui.screen === "plan" ? ui.routing : ["status", "logs", "merge"].includes(ui.screen) ? run?.config : undefined)?.planner ?? ui.config.planner;
  const mode = setup ? "Auto-Discovery Mode" : settings ? (ui.screen === "settings" ? "Settings" : ui.screen === "limits" ? "Concurrency & Isolation" : "Role & Agent Mapping") :
    ui.screen === "home" ? "Chat: " + clean(planner.model ?? labels[planner.cli]) + (planner.effort ? " · " + clean(planner.effort) : "") :
    ui.screen === "agents" ? "/agents Status & Local Models" : ui.screen === "models" ? "/model" :
    ["mcp", "skills", "plugins", "btw"].includes(ui.screen) ? "/" + ui.screen : ui.screen === "accounts" ? "/login" : ui.screen === "runs" ? "/resume" :
    ui.screen === "page" ? ui.page?.title.split(" ")[0] ?? "" : ui.screen === "logs" ? "Live Stream: /logs " + (run?.tasks[ui.worker]?.id ?? "—") :
    ui.screen === "plan" ? "Mode: DAG Decomposition" : ui.screen === "merge" ? "Mode: Merge Review" :
    "Planner: " + (planner.model ?? labels[planner.cli]);
  const right = fg("teal", "[ " + clean(mode) + " ]");
  const extra = setup ? fg("amber", ui.config.enabledAgents ? "[ Reviewing agents ]" : "[ No config found → Initializing ]") :
    settings ? "" : ui.screen === "home" ? fg("green", "[ Current workspace ]") :
      fg("green", "[ Isolation: Git Worktrees" + (ui.engine.busy ? " (" + ui.worktrees + ")" : " Active") + " ]");
  const branch = !setup && w > 170 && ui.branch ? fg("muted", "[ Branch: " + clean(ui.branch) + " ]  ") : "";
  const all = right + (extra ? "  " + branch + extra : "");
  const short = !setup && !settings ? right + fg("green", "  [ Git Worktrees ]") : right;
  const pill = ui.screen === "plan" || ui.screen === "merge" ? fg("teal", "[ Planner: " + clean(planner.model ?? labels[planner.cli]) + " ]  ") : "";
  const room = (s: string) => visibleWidth(left + s) + 2 <= w;
  const fitted = pill ? [pill + all, pill + short] : [];
  return sides(left, [...fitted, all].find(room) ?? (visibleWidth(left + short) < w ? short : right), w);
}

function hints(ui: Workspace, w: number) {
  switch (ui.screen) {
    case "home": return "";
    case "onboarding": return fg("teal", "[L] /login") + fg("muted", " · Initial Setup · Configuration: " + shortPath(ui.configPath));
    case "settings": return w > 100 ? "[↑/↓] Select   [Enter/Space] Open / Cycle   [←/→] Cycle   [Esc] Back" :
      "↑↓ Select · Enter Open/Cycle · ←→ Cycle · Esc Back";
    case "roles": return w > 110 ? "[↑/↓] Role   [←/→] Field   [Enter] Change   [A] Add Role   [X] Remove   [L] Limits   [Ctrl+S] Save   [Esc] Back" :
      "↑↓ Role · ←→ Field · Enter Change · A Add · X Remove · Ctrl+S Save";
    case "models": return w > 112 ? "[↑/↓] Role  [←/→] Agent/Model/Effort  [Enter] Choose  [S] Same for agent  [A] Add  [R] Reload  [Esc] Back" :
      "↑↓ Role · ←→ Field · Enter Choose · S All · A Add · Esc Back";
    case "limits": return w > 100 ? "[↑/↓] Navigate   [←/→] Adjust   [Space] Toggle   [Enter] Edit   [B] Budget   [Ctrl+S] Save   [Esc] Back" :
      "↑↓ Select · ←→ Adjust · Space Toggle · Enter Edit · B Budget · Ctrl+S Save";
    case "plan": return "↑/↓ Answer  ·  ←/→ Task  ·  Enter confirms";
    case "mcp": return "↑↓ Server · Space Share · A Add · X Remove · R Rescan · Esc Back";
    case "skills": return "↑↓ Skill · Space Share · Tab Filter · type to search · Esc Back";
    case "plugins": return "↑↓ Plugin · Space Share · Tab Filter · type to search · Esc Back";
    case "btw": return "↑↓ Scroll · Esc Close";
    case "accounts": return "↑↓ Account · Space Toggle · A Auto-switch · R Refresh · Esc Back";
    case "runs": return "↑↓ Run · Enter Open · R Rename · A Archive · D Delete · H Archived · Esc Back";
    case "page": return ui.page?.hint ?? "↑↓ Scroll · /copy Copy · Esc Back";
    case "status": return ui.engine.busy || !ui.engine.run ? "↑↓ Worker · L Logs · K Stop worker · Space Fold · S Routing · Esc Back" :
      "Enter Review & merge · ↑↓ Worker · L Logs · Space Fold · S Routing · Esc Back";
    case "agents": return "↑↓ Agent · R Rescan · M Models · D Doctor · Space Toggle · P Prune · Esc Back";
    case "memory": return "[↑/↓] Browse   [A] Add a shared note   [R] Refresh   [Esc] Back";
    case "usage": return "[Tab] Tokens / USD   [R] Refresh   [E] Export   [B] Budgets   [Esc] Back";
    case "logs": return "Tab Worker · D Full diff · L Raw · / Search · ↑↓ Scroll · End Live · Esc Back";
    case "merge": {
      if (ui.diffOnly) return "↑↓ Scroll  ·  PgUp / PgDn  ·  Esc Close diff";
      const run = ui.engine.run;
      const retry = run?.tasks.some((t) => t.status !== "DONE");
      return controls(run?.status === "READY" ? bg("positive", fg("green", strong("[Enter] Merge All to " + run.base))) : "",
        action("V", "Diff"), run && !ui.engine.busy && run.tasks[ui.worker] && isQuarantined(run.tasks[ui.worker]) ? action("A", "Approve diff") : "",
        run && !ui.engine.busy && retry ? action("R", "Retry failed") : "",
        run?.config.testCommand && !retry && run.status !== "MERGED" ? action("T", "Tests") : "", action("Esc", "Back"));
    }
    case "help": return "[↑/↓] Scroll   [Esc] Return to shell";
  }
}

function stats(ui: Workspace, w: number) {
  const count = agentIds(ui).length;
  const tasks = ui.engine.run?.tasks ?? [];
  const running = tasks.filter(active).length;
  const queued = tasks.filter((t) => t.status === "WAIT_SLOT").length;
  const capacity = ui.engine.run?.config.maxWorkers ?? ui.config.maxWorkers;
  const line = ui.config.statusline ?? defaultStatusline;
  const shown = (item: StatuslineItem) => line.includes(item);
  const planner = (ui.screen === "plan" ? ui.routing : ["status", "logs", "merge"].includes(ui.screen) ? ui.engine.run?.config : undefined)?.planner ?? ui.config.planner;
  const branch = shown("branch") && ui.branch ? fg("muted", "branch ") + fg("teal", clean(ui.branch) + (ui.dirty ? "*" : "")) : "";
  const ctx = chatContext(ui);
  const percent = ctx ? ctx.percent : 0;
  const tokens = (n: number) => n >= 1_000_000 ? (n / 1_000_000).toFixed(n % 1_000_000 ? 1 : 0) + "M"
    : n >= 1000 ? (n / 1000).toFixed(n % 1000 ? 1 : 0) + "k" : String(n);
  const context = shown("context") && ctx ? fg("muted", "ctx ") + fg(threshold(percent / 100),
    (ctx.estimated ? "~" : "") + tokens(ctx.tokens) + "/" + tokens(ctx.window) + " " + (percent < 1 ? "<1" : percent) + "%") : "";
  // A conversation has no title bar, so the footer says which model answers.
  const model = shown("model") || ui.screen === "home" && ui.chat.length ? fg("muted", "model ") + clean(planner.model ?? labels[planner.cli]) + (planner.effort ? " · " + clean(planner.effort) : "") : "";
  const cost = chatCost(ui);
  const leading = [branch, context, model].filter(Boolean);
  const host = [...(shown("memory") ? ["Memory: " + Math.round(ui.rss / 1024 / 1024) + "MB"] : []), ...(ui.cpu === undefined || !shown("cpu") ? [] : ["CPU: " + Math.round(ui.cpu) + "%"])];
  let body = [...leading, ...(shown("agents") ? [count + " Agents"] : []), ...(shown("worktrees") ? [ui.worktrees + " Worktrees"] : []),
    ...(ui.engine.busy && shown("slots") ? [running + "/" + capacity + " slots"] : []), ...(queued && shown("slots") ? [queued + " queued"] : []),
    ...(shown("cost") && cost != null ? [fg("muted", "cost ") + money(cost)] : []), ...host];
  if (ui.screen === "plan" && ui.plan) {
    const routing = ui.routing ?? ui.config;
    const assigned = new Set(ui.plan.tasks.map((t) => routing.roles[t.role]?.cli)).size;
    body = [...leading, ui.plan.tasks.length + " Tasks", assigned + " Agents Assigned", fg("green", "Git Worktree Isolation Ready"), ...host];
  } else if (ui.screen === "merge" && tasks.length) {
    const files = tasks.flatMap((t) => t.files);
    body = [...leading, tasks.filter((t) => t.branch).length + " Branches", files.length + " Files",
      files.reduce((n, f) => n + f.added + f.removed, 0) + " lines", ...host];
  } else if (ui.screen === "logs" && tasks.some((t) => t.cost !== undefined)) {
    body.push("Cost: " + money(tasks.reduce((n, t) => n + (t.cost ?? 0), 0)) + " Total");
  }
  const compactChat = ui.screen === "home" && !!ui.chat.length;
  const pills = shown("usage") ? usagePill(ui, compactChat ? Math.max(0, w - 32) : Math.floor(w * .52)) : "";
  const right = pills ? (!compactChat && w > 139 ? fg("muted", "Usage: ") : "") + pills : "";
  const mode = modeTag(ui.mode);
  while (body.length && visibleWidth([mode, ...body].join(dot) + right) + 3 > w) body.pop();
  return sides(mode + (body.length ? dot + fg("muted", body.join("  ·  ")) : ""), right, w);
}

function input(editor: Editor, w: number, placeholder: string, prefix = "> ") {
  const size = Math.max(4, w - visibleWidth(prefix) - 1);
  if (!editor.value) return [prefix + CURSOR + fg("muted", fit(placeholder, size))];
  const before = editor.value.slice(0, editor.cursor);
  const after = editor.value.slice(editor.cursor);
  const wrapped = wrap(before, size);
  let last = wrapped.pop()!;
  if (visibleWidth(last) === size) { wrapped.push(last); last = ""; }
  const end = wrap(last + after, size);
  end[0] = last + CURSOR + end[0].slice(last.length);
  const start = Math.max(0, wrapped.length - 2);
  return [...wrapped, ...end].slice(start, start + 3).map((line, i) =>
    (i === 0 ? prefix : "  ") + line);
}

function popup(ui: Workspace, w: number, available: number) {
  const suggestions = slashMatches(ui);
  const files = ui.completion;
  if (!suggestions.length && !files.length) return [];
  const width = Math.min(w, files.length ? 74 : 96);
  const cols = width - 4;
  const entries = files.length ? files.map(clean) : suggestions.map(([name, args, text]) =>
    pad("/" + name, width < 88 ? 14 : 18) + pad(args, width < 88 ? 17 : 19) + fit(text, cols - (width < 88 ? 33 : 39)));
  const count = Math.max(1, Math.min(entries.length, ui.config.tui.autocompleteRows, available - 4));
  const rows = entries.map((item, i) => (ui.palette === i ? fg("green", "→ ") : "  ") + selected(pad(item, cols - 2), ui.palette === i));
  const start = Math.min(Math.max(0, ui.palette - count + 1), Math.max(0, rows.length - count));
  return box(width, files.length ? "Workspace Files" : "Slash Commands", [
    ...rows.slice(start, start + count), rule(cols), sides(fg("muted", "↑/↓ Navigate · Enter Select · Esc Close"),
      fg("dim", `${start + 1}–${start + count} / ${rows.length}`), cols),
  ], { kind: "double", fill: "surface" });
}

/** A credential is drawn as dots; its length is capped so the box keeps its shape. */
function masked(field: Editor) {
  const shown = Object.assign(Object.create(Object.getPrototypeOf(field)) as Editor, { value: "•".repeat(Math.min(field.value.length, 40)) });
  shown.cursor = shown.value.length;
  return shown;
}

function editOverlay(ui: Workspace, w: number, h: number) {
  const dialog = ui.dialog!;
  const width = Math.min(w - 2, 74);
  const values = choices(dialog);
  const list = values.map((s, i) => selected(pad((i === dialog.index ? "› " : "  ") + clean(s), width - 4), i === dialog.index));
  const rows = [
    ...(dialog.help ? wrapWords(dialog.help, width - 4).map((s) => fg("muted", s)) : []),
    ...input(dialog.secret ? masked(dialog.field) : dialog.field, width - 4, dialog.placeholder ?? (dialog.options ? "Search…" : "Enter a value…")),
    ...(values.length ? [rule(width - 4), ...viewport(list, Math.min(h - 10, 7, list.length), dialog.index)] : []),
    ...(ui.error ? [fg("red", clean(ui.error))] : []),
    "", "[Enter] Apply    [Esc] Cancel" + (dialog.custom ? "    [Tab] Use selection" : ""),
  ];
  return box(width, heading(dialog.title), rows, { kind: "double", tone: "teal", fill: "surface" });
}

function permission(ui: Workspace, w: number, h: number) {
  const request = ui.engine.pending[0];
  const worker = ui.engine.run?.tasks.find((t) => t.id === request.taskId);
  const width = Math.min(w, 82);
  const index = ui.engine.run?.tasks.findIndex((t) => t.id === request.taskId) ?? -1;
  const shell = request.toolKind === "execute" || /bash|shell|exec|command|terminal/i.test(request.toolName);
  const what = shell ? request.commandOrPath.trim().split(/\s+/).slice(0, 2).join(" ") : request.toolName;
  const lines = [
    "Worker " + (index + 1 || clean(request.taskId)) + (worker ? " (" + labels[worker.cli] + ")" : "") + " requests an action:", "",
    ...wrap("Command / path: " + clean(request.commandOrPath.replaceAll("\n", " ↵ ")), width - 4).map((s) => strong(s)),
    ...wrap("Working dir: " + shortPath(request.cwd), width - 4),
    "", fg("amber", "[!] Acting outside the editor requires your approval."),
  ];
  const max = Math.min(h - 6, lines.length);
  const keys = width >= 74 ? "[y] Approve once   [n] Deny   [s] Skip task   [a] Allow in this swarm" :
    "Y Once   N Deny   S Skip task   A Allow in swarm";
  return box(width, fg("amber", strong("[PERMISSION REQUIRED: " + fit(clean(what), width - 30) + "]")),
    [...viewport(lines, max, ui.permScroll, true), "", keys, "Allow execution? [y/N]: " + CURSOR],
    { tone: "amber", kind: "double", fill: "surface", foot: lines.length > max ? "↑/↓ Scroll" : undefined });
}

/** As claude and codex do: what the session is about, then the project. ✳ marks work in progress. */
export function windowTitle(ui: Workspace) {
  const first = ui.chat.find((turn) => !/^[!/]/.test(turn.question))?.question;
  // A run opened after some chatting is what the tab is about while its screens are up.
  const run = ["plan", "status", "logs", "merge"].includes(ui.screen) ? ui.engine.run?.goal : undefined;
  const about = clean(run ?? first ?? (ui.goal || ui.engine.run?.goal || "")).replace(/\s+/g, " ").trim();
  const project = clean(ui.root.split(/[\\/]/).filter(Boolean).at(-1) ?? "");
  const busy = ui.chat.at(-1)?.pending || ui.planning || ui.engine.busy;
  return (busy ? "✳ " : "") + [about ? fit(about, 48) : "NEXUS", project].filter(Boolean).join(" | ");
}

export function render(ui: Workspace, cols: number, rows: number, colors = process.env.NO_COLOR === undefined && ui.config.theme !== "mono"): Frame {
  setTheme(ui.config.theme);
  ui.toolRows = [];
  ui.toolOrder = [];
  ui.allToolIds = [];
  if (cols < 64 || rows < 16) return frame(["NEXUS CLI", "Resize to at least 64 × 16", "Ctrl+D to exit"], cols, rows, colors);
  const margin = cols >= 110 ? 2 : 1;
  const w = cols - 2 * margin;
  const padTop = rows >= 30 && ui.screen !== "logs";
  const top = [...(padTop ? [""] : []), ...(ui.screen === "home" && ui.chat.length ? [] : [header(ui, w), rule(w)])];
  const setup = ui.screen === "onboarding";
  const shell = ui.screen === "home";
  const helpText = hints(ui, w);
  const error = ui.error || ui.engine.error;
  const line = error ? fg("red", "! " + clean(error)) : ui.notice ? fg("teal", clean(ui.notice)) : "";
  const placeholder = ui.screen === "plan" && ui.choice === 2 ? "Tell the planner what to change, then press Enter" : ui.planning ? "Planning with " + labels[ui.config.planner.cli] + "…   Ctrl+C to cancel" :
    shell ? "Message your agent or type / for commands…" : "Type /goal, /status, /logs, /usage, or /merge…";
  const hint = ui.chat.length ? (ui.config.tui.fullscreen ? "click/Enter expand · drag to copy" : ui.config.tui.mouseClickExpand ? "click/Enter expand item · Shift+drag select text" :
    "Tab focus · Enter expand" + (ui.config.keys["ctrl+o"] ? "" : " · Ctrl+O all")) : "";
  const showHint = !!hint && shell && !ui.prompt.value && w >= visibleWidth(hint) + 18;
  const editor = input(ui.prompt, showHint ? w - visibleWidth(hint) - 1 : w, placeholder);
  if (showHint) editor[0] = sides(editor[0], fg("dim", hint), w);
  const refs = shell ? [...new Set(ui.prompt.value.match(/(?:^|\s)@[A-Za-z0-9._/-]+/g)?.map((ref) => ref.trim()) ?? [])] : [];
  const chips = refs.length ? ["  " + fg("muted", "context ") + refs.map((ref) => bg("surface", fg("teal", " " + clean(ref) + " "))).join(" ")] : [];
  const queuedLines = shell && ui.queued.length ? [
    rule(w),
    ...ui.queued.slice(0, 2).map((entry, index) => fg("dim", "  queued ") +
      fg("muted", fit((index + 1) + ". " + clean(entry.replace(/\s+/g, " ")), w - 11))),
    ...(ui.queued.length > 2 ? [fg("dim", "  +" + (ui.queued.length - 2) + " more queued · Esc edits last")] :
      [fg("dim", "  Esc edits last queued message")]),
  ] : [];
  const footer = ui.engine.pending.length ? [rule(w), ...(rows >= 25 ? [stats(ui, w)] : []),
    line || fg("amber", "Waiting for your decision" + (ui.engine.pending.length > 1 ? " · " + ui.engine.pending.length + " requests" : "")),
    fg("muted", "↑↓ Scroll request · Esc Deny · Ctrl+C Stop")] :
    setup ? [rule(w), ...(ui.prompt.value ? [...(line ? [line] : []), ...editor] : [line || helpText])] :
    shell ? [line || rule(w), ...chips, ...editor, ...queuedLines, rule(w), stats(ui, w)] :
      [rule(w), ...(rows >= 25 ? [stats(ui, w)] : []), line || helpText, ...editor];
  const transcript = shell && !!ui.chat.length;
  if (transcript) {
    const last = ui.chat.at(-1)!;
    const queue = ui.queued.length ? " · " + ui.queued.length + " queued" : "";
    if (last.pending && !error && !ui.engine.pending.length) footer.unshift(fg("muted", "⠋⠙⠹⠸⠼⠴⠦⠧⠇⠏"[Math.floor(ui.now / 120) % 10] + " Working…  Esc to stop · Ctrl+S to redirect" + queue));
  }
  if (ui.voice || ui.voiceDownload !== undefined) {
    const spin = "⠋⠙⠹⠸⠼⠴⠦⠧⠇⠏"[Math.floor(ui.now / 120) % 10];
    footer.unshift(fg("amber", ui.voice === "listening" ? "● Tinglayapman…  Space'ni qo'yib yuboring · Esc bekor qiladi" :
      ui.voice === "starting" ? "○ Mikrofon ochilyapti…" : ui.voice ? spin + " Matnga aylantiryapman…  Esc bekor qiladi" :
      spin + " Ovoz modeli yuklanyapti… " + ui.voiceDownload + "%  (/voice off to'xtatadi)"));
  }
  const height = rows - top.length - footer.length;
  ui.toolTop = top.length + 1;
  const quick = ui.screen === "roles" && ui.previous === "status" && ui.engine.busy;
  const view = quick ? dashboard(ui, w, height) : views[ui.screen](ui, w, height);
  const body = transcript ? viewport(view, height, ui.toolOffset, true) : viewport(view, height, ui.scroll && ["help", "agents", "home"].includes(ui.screen) ? ui.scroll : 0, true);
  // Who took over from whom stays on screen for as long as the run does.
  const taken = ["status", "merge", "logs"].includes(ui.screen) ? (ui.engine.run?.tasks ?? []).filter((t) => t.replaced) : [];
  for (const [i, t] of taken.slice(-2).entries()) if (body.length > 6) body[body.length - 1 - i] = fg("amber",
    `⇄ ${t.id}: ${clean(who({ ...t.replaced!, effort: undefined }))} hit its limit — ${clean(who(t))} took over`);
  let lines = [...top, ...body, ...footer];
  const popupRows = popup(ui, w, height);
  if (quick) {
    const panel = quickRouting(ui, w, height);
    lines = overlay(lines, w, panel, w - visibleWidth(panel[0]), rows - footer.length - panel.length, false);
  }
  if (popupRows.length && !setup) lines = overlay(lines, w, popupRows, 0, rows - footer.length - popupRows.length + (shell ? 1 : 0), false);
  if (ui.dialog) lines = overlay(lines, w, editOverlay(ui, w, rows));
  if (ui.engine.pending.length) lines = overlay(lines, w, permission(ui, w, rows));
  const prefix = spaces(margin);
  if (popupRows.length || ui.dialog || ui.engine.pending.length) ui.toolRows = [];
  const full = !ui.config.tui.fullscreen && transcript && !ui.scroll && !popupRows.length && !ui.dialog && !ui.engine.pending.length;
  if (full) lines = [...top, ...view, ...Array(Math.max(0, height - view.length)).fill(""), ...footer];
  const painted = frame(lines.map((s) => prefix + fit(s, w)), cols, full ? Math.max(rows, lines.length) : rows, colors);
  painted.height = rows;
  painted.title = windowTitle(ui);
  return painted;
}
