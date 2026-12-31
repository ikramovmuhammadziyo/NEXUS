import { labels } from "@nexus/adapters";
import { tiers } from "@nexus/core";
import type { Plan, TaskSpec } from "@nexus/protocol";
import { box, center, clean, fg, fit, pad, rule, spaces, viewport } from "./cells.ts";
import { type Workspace } from "./state.ts";
import { action, controls, dot, heading, okay, selected, tableRow } from "./widgets.ts";

function connect(prev: TaskSpec[], next: TaskSpec[], a: number[], b: number[], width: number, plan: Plan) {
  const middle = Array(width).fill(" ");
  const lower = Array(width).fill(" ");
  const ends = new Set<number>(), starts = new Set<number>();
  for (const [i, task] of next.entries()) {
    for (const [j, source] of prev.entries()) {
      if (!task.dependsOn.includes(source.id)) continue;
      starts.add(a[j]);
      ends.add(b[i]);
      for (let x = Math.min(a[j], b[i]); x <= Math.max(a[j], b[i]); x++) middle[x] = "─";
    }
  }
  for (const x of new Set([...starts, ...ends])) {
    const left = middle[x - 1] && middle[x - 1] !== " ", right = middle[x + 1] && middle[x + 1] !== " ";
    const up = starts.has(x), down = ends.has(x);
    if (down) lower[x] = "▼";
    middle[x] = up && down ? (left && right ? "┼" : left ? "┤" : right ? "├" : "│")
      : up ? (left && right ? "┴" : left ? "┘" : "└") : left && right ? "┬" : left ? "┐" : "┌";
  }
  for (const [i, task] of next.entries()) {
    const sources = task.dependsOn.filter((id) => prev.some((t) => t.id === id));
    if (!sources.length) continue;
    const room = Math.min(width, i + 1 < b.length ? b[i + 1] - 1 : width) - b[i] - 2;
    const long = "(depends on " + sources.join(", ") + ")";
    const label = long.length <= room ? long : "(depends on " + sources.map((id) => "#" + (plan.tasks.findIndex((t) => t.id === id) + 1)).join(", ") + ")";
    if (label.length <= room) [...label].forEach((c, x) => { lower[b[i] + 2 + x] = c; });
  }
  return [fg("muted", middle.join("")), fg("teal", lower.join(""))];
}

function diagram(ui: Workspace, plan: Plan, w: number, levels: TaskSpec[][], boxHeight: number) {
  const config = ui.routing ?? ui.config;
  const lines: string[] = [];
  let previous: number[] = [];
  for (const [i, level] of levels.entries()) {
    const gap = 4;
    const width = Math.min(level.length === 1 ? 60 : 54, Math.floor((w - (level.length - 1) * gap) / level.length));
    const left = Math.floor((w - ((width + gap) * level.length - gap)) / 2);
    const centers = level.map((_, n) => left + Math.floor(width / 2) + (width + gap) * n);
    if (i) lines.push(...connect(levels[i - 1], level, previous, centers, w, plan));
    previous = centers;
    const nodes = level.map((t) => {
      const index = plan.tasks.indexOf(t);
      const role = config.roles[t.role];
      const id = fg("teal", "[TASK " + (index + 1) + "] ") + t.id;
      const title = id + " (" + clean(t.title) + ")";
      return box(width, "", boxHeight === 3 ? [id + dot + labels[role.cli]] :
        boxHeight === 4 ? [title, labels[role.cli] + dot + t.paths.join(", ")] : [
        title,
        "Agent: " + labels[role.cli] + (role.model ? " (" + clean(role.model) + ")" : ""),
        "Targets: " + t.paths.join(", "),
        "Worktree: .worktrees/<run>-" + t.id,
      ], { kind: "square", tone: ui.selected === index ? "teal" : "muted" });
    });
    for (let n = 0; n < nodes[0].length; n++) lines.push(spaces(left) + nodes.map((node) => node[n]).join(spaces(gap)));
  }
  return lines;
}

export function dag(ui: Workspace, w: number, h: number) {
  const plan = ui.plan;
  if (!plan) return ["No pending plan. Start with /goal."];
  const config = ui.routing ?? ui.config;
  const levels = tiers(plan);
  const title = [
    "> " + fg("teal", "/goal ") + clean(ui.goal),
    "◆ Planner (" + labels[config.planner.cli] + ") decomposed the goal into a Directed Acyclic Graph",
    okay(`${plan.tasks.length} tasks   ·   ${levels.length} tiers   ·   No parallel path collisions`),
  ];
  const group = Math.min(142, w);
  const widths = [0.16, .26, .17, .25].map((p) => Math.floor((group - 8) * p));
  widths.push(group - 8 - widths.reduce((a, b) => a + b));
  const header = [heading(tableRow(["ID", "Task Name", "Agent", "Files / Directories", "Depends On"], widths)), rule(group)];
  const table = plan.tasks.map((t, i) => {
    const role = config.roles[t.role];
    const cols = [t.id, clean(t.title), labels[role.cli], t.paths.join(", "), t.dependsOn.join(", ") || "—"];
    return selected(tableRow(cols, widths), i === ui.selected);
  });
  const task = plan.tasks[ui.selected] ?? plan.tasks[0];
  const options = [
    `Yes, run ${plan.tasks.length} isolated worker${plan.tasks.length > 1 ? "s" : ""} and accept edits`,
    "Yes, and switch these workers to auto mode",
    "No, keep planning: type what to change below",
  ].map((text, i) => selected(`${ui.choice === i ? "›" : " "} ${i + 1}. ${text}`, ui.choice === i));
  const help = w >= 92 ? controls(action("Enter", "Choose"), action("←/→", "Task"), action("E", "Edit Tasks"), action("M", "Reassign Agents"), action("Esc", "Cancel")) :
    "[Enter] Choose  [←/→] Task  [E] Edit  [M] Reassign  [Esc] Cancel";
  const footer = box(Math.min(w, 120), "", [
    ...(h >= 30 ? [heading("Action Required:") + " Review the execution plan and spawn the workers"] : []),
    ...(ui.planWarnings.length ? [fg("amber", "⚠ " + ui.planWarnings[0])] : []), ...options, help,
  ], { kind: "double" });
  const available = h - title.length - header.length - footer.length;
  const space = available - table.length;
  // Two connector rows between tiers. A short screen can keep the edges by showing
  // just the worker and ID in each box, with paths and titles in the table below.
  const boxHeight = [6, 4, 3].find((size) => levels.length * (size + 2) - 1 <= space);
  let nodes: string[] = [];
  if (boxHeight && levels.every((l) => l.length * 27 <= w)) {
    nodes = [...diagram(ui, plan, w, levels, boxHeight), ""];
    if (space >= nodes.length + 2) nodes.unshift("", "");
  } else if (space >= levels.length + 1) {
    nodes = levels.map((level, i) => center(fg("muted", "Tier " + (i + 1) + "  ") + level.map((t) =>
      fg(t.id === task.id ? "teal" : "ink", "[" + t.id + "]")).join("  "), w));
    nodes.push("");
  }
  const detail = space - nodes.length >= 2 ? [fg("muted", "Selected ") + fg("teal", task.id) + dot + task.role + dot + fit(clean(task.prompt), w - 40), ""] : [];
  const maxRows = Math.max(1, available - nodes.length - detail.length);
  return [...title, ...nodes, ...header, ...viewport(table, maxRows, ui.selected), ...detail, ...footer];
}
