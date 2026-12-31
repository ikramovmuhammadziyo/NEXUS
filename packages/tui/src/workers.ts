import { labels } from "@nexus/adapters";
import { isQuarantined } from "@nexus/core";
import type { TaskRecord } from "@nexus/protocol";
import { box, clean, fg, fit, pad, rule, sides, spaces, strong, viewport, wrap } from "./cells.ts";
import { active, selectedTask, type Workspace } from "./state.ts";
import { clock, compact, dot, duration, heading, logText, money, okay, planBar, planProgress, statusBadge } from "./widgets.ts";

function elapsed(ui: Workspace, task: TaskRecord) {
  if (!task.startedAt) return "Queued";
  const end = active(task) || task.status === "RETRYING" ? ui.now : task.updatedAt;
  return duration(end - task.startedAt);
}
const identity = (t: TaskRecord) => labels[t.cli] + (t.model ? " (" + clean(t.model) + ")" : "");

function detail(ui: Workspace, t: TaskRecord) {
  if (t.status === "WAIT_DEP") {
    const waiting = t.dependsOn.filter((id) => ui.engine.run?.tasks.find((s) => s.id === id)?.status !== "DONE");
    return fg("muted", "↳  Waiting for dependency / contract: " + waiting.join(", "));
  }
  if (t.status === "WAIT_SLOT") {
    const running = ui.engine.run?.tasks.filter((s) => s.cli === t.cli && active(s)).length ?? 0;
    return fg("amber", `↳  Queue: ${labels[t.cli]} · ${running}/${ui.engine.run?.config.cliLimits[t.cli] ?? 2} slots active · Waiting for a free slot`);
  }
  if (t.status === "WAIT_PERM") return fg("amber", "↳  Paused — awaiting permission from the operator");
  if (t.status === "FAILED" || t.status === "CANCELLED") return fg("red", "↳  " + clean(t.detail ?? "Stopped"));
  if (t.status === "DONE") return okay(t.files.length ? "Changed " + clean(t.files.map((f) => f.path).join(", ")) : "Review complete");
  return "↳  " + clean(t.detail || t.title);
}

function latest(ui: Workspace, t: TaskRecord) {
  const entries = ui.logs.get(t.id)?.values() ?? [];
  const event = entries.findLast((row) => ["text", "tool", "tool_result", "stderr", "error"].includes(row.event.type));
  return event ? clean(logText(event.event)) : "Waiting for agent output…";
}

function status(ui: Workspace, t: TaskRecord) {
  const used = t.input + t.output;
  const meter = used ? dot + "Token usage: " + compact(used) + (t.cost === undefined ? "" : dot + money(t.cost)) : "";
  const label = fg("muted", "└─ status: ");
  switch (t.status) {
    case "DONE": return label + fg("green", "Success") + (t.exitCode === 0 ? " (exit code 0)" : "") + meter;
    case "WAIT_DEP": return label + "Starts after " + t.dependsOn.join(", ");
    case "WAIT_SLOT": return label + "Starts when a " + labels[t.cli] + " slot is free";
    case "PENDING": return label + "Queued";
    case "WAIT_PERM": return label + "Resumes as soon as you answer";
    default: return label + t.role + dot + (t.branch ?? "branch pending") + meter;
  }
}

const progressOf = (ui: Workspace, t: TaskRecord) => planProgress((ui.logs.get(t.id)?.values() ?? []).map((row) => row.event));

/** The percentage comes from the agent's own todo list; without one the bar only shows activity. */
function activity(now: number) {
  const width = 20;
  const start = Math.abs(Math.floor(now / 120) % 32 - 16);
  return fg("rule", "─".repeat(start)) + fg("blue", "━━━━") + fg("rule", "─".repeat(width - start - 4));
}

export function dashboard(ui: Workspace, w: number, h: number) {
  const run = ui.engine.run;
  if (!run) return [heading("Active Swarm"), "", ui.engine.busy ? "Preparing the integration branch…" : "No tasks yet. Enter /goal to create an execution plan."];
  const count = run.tasks.length;
  const title = ["> " + fg("green", "/goal ") + clean(run.goal), rule(w),
    heading(`✦ Active Swarm: Hierarchical Execution Plan (${count} Tasks, Parallel Worktrees)`)];
  if (h >= 28) title.push("");
  const available = h - title.length;
  const roomy = available >= count * 6;
  const detailed = available >= count * 7 + 2;
  const gap = available >= count * 5 || count <= 3;
  const lines: string[] = [];
  let focus = 0;
  for (const [i, task] of run.tasks.entries()) {
    const chosen = ui.worker === i;
    if (chosen) focus = lines.length + 2;
    const label = statusBadge(task, ui.now) + " " + strong("Worker " + (i + 1)) + dot + identity(task);
    const target = task.paths.join(", ");
    const context = w >= 110 ? "branch: " + (task.branch ?? "pending") + dot + target : task.id + dot + target;
    const main = sides(label + dot + fg("muted", context), fg("muted", elapsed(ui, task)), w - 4, 2);
    if (ui.folded.has(task.id)) {
      lines.push((chosen ? fg("teal", "▸ ") : "  ") + main);
      continue;
    }
    const inner = [main];
    if (detailed && task.worktree) inner.push(fg("muted", "└─ Worktree: ") + clean(task.worktree.replace(run.root + "/", "")) +
      dot + fg("muted", "Role: ") + task.role + (task.effort ? dot + "Effort: " + clean(task.effort) : ""));
    if (task.status === "RUNNING" && roomy) {
      const plan = progressOf(ui, task);
      inner.push(plan ? planBar(plan, 20) + dot + `${plan.done}/${plan.total} steps` + dot + clean(plan.current ?? task.title)
        : activity(ui.now) + dot + clean(task.title));
    }
    if (task.status !== "RUNNING") inner.push(detail(ui, task));
    else if (!roomy) inner.push("↳  " + latest(ui, task));
    if (roomy) inner.push(task.status === "RUNNING" ? fg("muted", "└─ Live log: ") + fg("amber", latest(ui, task)) : status(ui, task));
    lines.push(...box(w, "", inner, { tone: chosen ? "teal" : "border", kind: "round" }));
    if (gap) lines.push("");
  }
  const total = (states: string[]) => run.tasks.filter((t) => states.includes(t.status)).length;
  const failed = total(["FAILED", "CANCELLED"]);
  const summary = detailed ? [rule(w), "Running: " + total(["RUNNING"]) + dot + "Done: " + total(["DONE"]) +
    dot + "Waiting: " + total(["PENDING", "WAIT_DEP", "WAIT_PERM", "WAIT_SLOT", "RETRYING"]) +
    (failed ? dot + fg("red", "Stopped: " + failed) : "") + dot + "Worktrees: " + ui.worktrees +
    (ui.cpu === undefined ? "" : dot + "CPU: " + Math.round(ui.cpu) + "%") + dot + "RAM: " + Math.round(ui.rss / 1024 / 1024) + "MB"] : [];
  return [...title, ...viewport(lines, available - summary.length, focus), ...summary];
}

function diffView(ui: Workspace, w: number, height: number) {
  const diff = ui.diff || "No file changes to display.";
  const all: string[] = [];
  // A preview only needs the first pane. Stop wrapping once it is full.
  for (const s of diff.split("\n")) {
    const tone = s.startsWith("+") ? "green" : s.startsWith("-") ? "red" :
      s.startsWith("@@") || s.startsWith("diff ") ? "teal" : "muted";
    for (const line of wrap(clean(s), w - 4)) all.push(fg(tone, line));
    if (!ui.diffOnly && all.length >= height - 2) break;
  }
  if (ui.diffOnly) ui.scroll = Math.min(ui.scroll, Math.max(0, all.length - height + 2));
  return box(w, fg("muted", "DIFF PREVIEW (git diff)"), viewport(all, height - 2, ui.diffOnly ? ui.scroll : 0, true),
    { kind: "square" });
}

export function logs(ui: Workspace, w: number, h: number) {
  const t = selectedTask(ui);
  if (ui.diffOnly) return diffView(ui, w, h);
  if (!t) return [heading("Worker logs"), "", "No worker selected. Start a swarm with /goal."];
  const columns = w >= 110;
  const lw = columns ? Math.floor(w * .54) : w;
  const rw = columns ? w - lw - 2 : w;
  const leftHeight = columns ? h : Math.max(5, Math.floor(h * .52));
  const stream = ui.logs.get(t.id)?.values() ?? [];
  const capacity = leftHeight - 3;
  const query = ui.search.toLowerCase();
  const rows = query ? stream.filter(({ event, raw }) => (ui.raw ? raw : logText(event)).toLowerCase().includes(query)) : stream;
  ui.scroll = Math.min(ui.scroll, Math.max(0, rows.length - capacity));
  const from = Math.max(0, rows.length - capacity - ui.scroll);
  const entries = rows.length ? rows.slice(from, from + capacity).map(({ ts, event, raw }) => {
    const text = ui.raw ? raw : logText(event);
    const line = (ts ? "[" + clock(ts) + "] " : "") + "[" + t.cli + "] " + clean(text);
    return fg(event.type === "error" ? "red" : event.type === "tool" ? "teal" : event.type === "stderr" ? "amber" : "ink", fit(line, lw - 4));
  }) : [fg("dim", ui.search ? "No matches." : "Waiting for output…")];
  const left = [heading(`REAL-TIME STDOUT LOGS — Worker ${ui.worker + 1}: ${identity(t)}`),
    ...box(lw, ui.raw ? "RAW JSONL" : "STDOUT LOG STREAM", viewport(entries, capacity),
      { kind: "square", foot: ui.scroll ? "Paused · End to follow" : ui.search ? "Filter: " + clean(ui.search) : "" })];
  const seconds = ((active(t) ? ui.now : t.updatedAt) - (t.startedAt ?? t.updatedAt)) / 1000;
  const speed = seconds > 0 && t.output > 0 ? (t.output / seconds).toFixed(1) + " tok/s" : "—";
  const plan = progressOf(ui, t);
  const meter = columns && h >= 18 ? [
    "Worker: " + t.id + " — " + labels[t.cli], "Model: " + clean(t.model ?? "default") + dot + "Role: " + t.role,
    "Status: " + statusBadge(t, ui.now) + dot + elapsed(ui, t) + dot + speed,
    ...(plan ? ["Progress: " + planBar(plan, 20) + dot + `${plan.done}/${plan.total} steps`] : []), "",
    "Input Tokens:   " + t.input.toLocaleString("en"), "Output Tokens:  " + t.output.toLocaleString("en"),
    "Reported Cost:  " + money(t.cost) + " USD", "", "Current Task: " + clean(t.title), "Worktree Branch: " + (t.branch ?? "—"),
  ] : [statusBadge(t, ui.now) + dot + t.input + " in / " + t.output + " out" + dot + money(t.cost) + dot + speed];
  const right = [heading("TOKEN & COST METER"), ...box(rw, "", meter, { kind: "square" })];
  if (columns) right.push("", heading("FILE DIFF HIGHLIGHTS"));
  const remaining = h - right.length - (columns ? 0 : left.length);
  if (remaining >= 3) right.push(...diffView(ui, rw, remaining));
  if (!columns) return [...left, ...right];
  return left.map((s, i) => pad(s, lw) + "  " + (right[i] ?? ""));
}

export function merge(ui: Workspace, w: number, h: number) {
  if (ui.diffOnly) return diffView(ui, w, h);
  const run = ui.engine.run;
  if (!run) return [heading("Swarm merge review"), "", "There is no run to review in this repository."];
  const count = run.tasks.length;
  const completed = run.tasks.filter((t) => t.status === "DONE").length;
  const merged = run.status === "MERGED";
  const ready = run.status === "READY";
  const errors = run.tasks.filter((t) => t.detail && /boundary violation|conflict/i.test(t.detail));
  const tests = run.tests === "unconfigured" ? "Not configured" : (run.testSummary ? run.testSummary + " " : "") + run.tests.toUpperCase();
  const headline = merged ? "MERGED INTO " + run.base : ready ? "ALL AGENTS COMPLETE" : run.status;
  const report = box(w, "", [
    heading("SWARM MERGE READINESS REPORT — " + headline), rule(w - 4),
    fg(completed === count ? "green" : "amber", `${completed}/${count} Tasks Succeeded`) + dot +
    "Duration: " + duration((run.finishedAt ?? ui.now) - run.createdAt) + dot +
    fg(run.tests === "failed" ? "red" : "ink", "Tests: " + tests) + (w >= 98 ? dot + "Boundary / conflict errors: " + errors.length : ""),
    run.error ? fg("red", "! " + clean(run.error)) : merged ? okay("Integrated into " + run.base) :
      ready ? okay("Path checks passed. Ready for review on " + run.integrationBranch) : "Waiting for the swarm to finish…",
  ], { kind: "double", tone: run.error ? "red" : "muted" });
  const footer = h >= 29 ? box(w, "", [
    ready ? okay("PATH CHECK PASSED  ·  No overlapping edits between parallel workers.") :
      merged ? okay("MERGED  ·  " + run.head.slice(0, 8) + " → " + run.base) :
        fg("amber", "Inspect failed workers and retained worktrees before retrying."),
    fg("muted", configHint(run.config.testCommand, run.tests)),
  ], { kind: "double" }) : [];
  const prompt = h >= 24 ? ["> " + fg("teal", "/merge"), ""] : [];
  const gap = h >= 30 ? [""] : [];
  const space = h - prompt.length - report.length - footer.length - gap.length;
  const cards = run.tasks.map((t, i) => {
    const success = t.status === "DONE";
    const badge = success ? fg("green", strong("[✓ PASSED]")) : isQuarantined(t) ? fg("amber", strong("[⚠ BOUNDARY VIOLATION]")) : statusBadge(t, ui.now);
    const title = badge + " " + strong("Worker " + (i + 1)) + dot + labels[t.cli] + dot + "branch: " + (t.branch ?? "pending");
    const list = [
      "Agent: " + identity(t) + dot + "Time: " + elapsed(ui, t) + dot + "Target: " + t.paths.join(", ") + dot + "Files: " + t.files.length,
      rule(w - 4),
      ...t.files.map((f) => (f.removed && !f.added ? fg("red", "− ") : fg("green", "+ ")) +
        pad(clean(f.path), Math.max(22, Math.floor(w * (f.note ? .34 : .42)))) + pad(f.binary ? "binary" :
          "(" + fg("green", "+" + f.added) + ", " + fg("red", "−" + f.removed) + ")", 14) +
        (f.note ? fg("muted", "[" + clean(f.note) + "]") : "")),
      ...(t.detail ? wrap(clean(t.detail), w - 4).map((s) => fg("red", s)) : []),
      rule(w - 4),
      (success ? fg("green", "[✓ PATHS VERIFIED]") + (w >= 100 ? "  " + fg("green", merged ? "[✓ MERGED CLEANLY]" : "[✓ INTEGRATED]") : "") : fg("muted", "[REVIEW]")) + dot +
      `${t.files.length} file${t.files.length === 1 ? "" : "s"} changed, +${t.files.reduce((n, f) => n + f.added, 0)} −${t.files.reduce((n, f) => n + f.removed, 0)} lines`,
    ];
    return { title, list };
  });
  // The selected card is always open; the others open in order while the screen has room.
  const open = new Set([ui.worker]);
  let spare = space - cards.length * 3 - ((cards[ui.worker]?.list.length ?? 1) - 1);
  for (const [i, card] of cards.entries()) {
    if (open.has(i) || card.list.length - 1 > spare) continue;
    open.add(i);
    spare -= card.list.length - 1;
  }
  const spaced = spare >= cards.length;
  const lines: string[] = [];
  let focus = 0;
  for (const [i, { title, list }] of cards.entries()) {
    if (i === ui.worker) focus = lines.length + (open.size === cards.length ? 2 : 0);
    lines.push(...box(w, title, open.has(i) ? list : [list.at(-1)!], { kind: "square", tone: i === ui.worker ? "teal" : "muted" }),
      ...(spaced ? [""] : []));
  }
  return [...prompt, ...report, ...gap, ...viewport(lines, space, ui.scroll || focus, !!ui.scroll), ...footer];
}

function configHint(testCommand: string | undefined, result: string) {
  return testCommand ? `Tests: ${result} · ${clean(testCommand)}` : "No test command configured for this run. Path and branch checks still apply.";
}
