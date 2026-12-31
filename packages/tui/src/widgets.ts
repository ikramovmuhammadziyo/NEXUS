import { homedir } from "node:os";
import type { AgentEvent, CliName, PlanStep, TaskRecord } from "@nexus/protocol";
import type { UsageSummary } from "@nexus/storage";
import { bg, clean, fg, fit, pad, spaces, strong, visibleWidth, type Tone } from "./cells.ts";
import type { Workspace } from "./state.ts";

export const shortPath = (s: string) => clean(s.startsWith(homedir() + "/") ? "~" + s.slice(homedir().length) : s);
export const compact = (n: number) => n >= 1e6 ? (n / 1e6).toFixed(1) + "M" : n >= 1000 ? (n / 1000).toFixed(1) + "k" : String(n);
export const money = (n?: number | null) => n == null ? "—" : "$" + n.toFixed(n > 10 ? 2 : 4);
export const clock = (ts: number) => new Date(ts).toTimeString().slice(0, 8);
export const duration = (ms: number) => ms < 60000 ? (Math.max(0, ms) / 1000).toFixed(1) + "s"
  : Math.floor(ms / 60000) + "m " + (Math.floor(ms / 1000) % 60) + "s";
export const countdown = (ms: number) => `${Math.floor(ms / 3600000)}h ${Math.floor(ms / 60000) % 60}m`;
const CONTEXT_WINDOWS: Record<CliName, number> = {
  claude: 200_000, codex: 400_000, agy: 1_000_000, opencode: 200_000, qwen: 131_072, kimi: 256_000,
};
/** Approximate context window of the configured model, when the CLI does not report one itself. */
export function contextWindow(cli: CliName, model?: string) {
  if (cli === "claude" && /(?:^|[^a-z0-9])(?:1m|1000k)/i.test(model ?? "")) return 1_000_000;
  if (cli === "codex" && /mini/i.test(model ?? "")) return 200_000;
  return CONTEXT_WINDOWS[cli] ?? 200_000;
}
/** Tokens currently in the chat context, from the last reported usage or an estimate. */
export function chatContext(ui: Workspace) {
  const turns = ui.chat.filter((turn) => !turn.failed);
  const last = turns.findLast((turn) => turn.usage);
  let tokens: number | undefined, estimated = false;
  const cli = last?.cli ?? ui.config.planner.cli;
  const model = last?.model ?? ui.config.planner.model;
  if (last?.usage) {
    const usage = last.usage;
    tokens = usage.inputTokens + (usage.cacheReadTokens ?? 0) + (usage.cacheWriteTokens ?? 0) + usage.outputTokens;
  } else if (turns.length) {
    tokens = Math.ceil(turns.slice(-12).map((turn) => turn.question + "\n" + turn.reply).join("\n").length / 4);
    estimated = true;
  }
  if (!tokens) return undefined;
  const window = contextWindow(cli, model);
  return { tokens, window, percent: Math.min(100, Math.round(tokens / window * 100)), estimated };
}
/** Metered cost of the current chat, when the providers report one. */
export function chatCost(ui: Workspace) {
  let total = 0, any = false;
  for (const turn of ui.chat) if (turn.usage?.costUsd != null) { total += turn.usage.costUsd; any = true; }
  return any ? total : undefined;
}
export const threshold = (fraction?: number): Tone => fraction === undefined ? "teal" : fraction >= .9 ? "red" : fraction >= .7 ? "amber" : "green";
export const progress = (fraction: number | undefined, size: number, tone: Tone = threshold(fraction)) => {
  const cells = Math.round(Math.min(Math.max(fraction ?? 0, 0), 1) * size);
  return fg("muted", "[") + fg(tone, "■".repeat(cells)) + fg("rule", "□".repeat(size - cells)) + fg("muted", "]");
};
export const selected = (s: string, focus: boolean) => focus ? bg("selection", fg("teal", strong(s))) : s;
export const heading = (s: string) => strong(fg("bright", s));
export const action = (key: string, label: string) => fg("bright", strong("[" + key + "]")) + " " + label;
export const controls = (...labels: string[]) => labels.filter(Boolean).join(fg("dim", "  ·  "));
export const dot = fg("dim", "  ·  ");
export const field = (name: string, value: string) => fg("muted", name + " ") + value;
export const okay = (s: string) => fg("green", "✓ " + s);

export function usageInfo(ui: Workspace, cli: CliName, item?: UsageSummary) {
  const budget = ui.config.budgets[cli];
  const rolling = item?.rolling;
  const quota = item?.quota;
  const provider = quota?.five_hour ?? quota?.["5h"];
  const fraction = provider?.utilization ?? (ui.dollars
    ? budget?.usd && rolling?.cost != null ? rolling.cost / budget.usd : undefined
    : budget?.tokens && rolling ? rolling.tokens / budget.tokens : undefined);
  const label = fraction == null ? "—" : Math.round(fraction * 100) + "%";
  const local = !!rolling?.tokens && rolling.localTokens === rolling.tokens;
  return { provider, fraction, label, budget, local };
}

export function usagePill(ui: Workspace, width: number) {
  const parts: string[] = [];
  for (const row of ui.usage) {
    const { provider, fraction, label, local } = usageInfo(ui, row.cli, row);
    const value = provider ? label + "·5h" : fraction !== undefined ? label + " budget" : row.rolling.tokens
      ? compact(row.rolling.tokens) + "·5h" : local ? "local" : "—·5h";
    const pill = bg(local && !provider ? "positive" : "selection", fg(local && !provider ? "green" : threshold(fraction), ` ${row.cli} ${value} `));
    if (visibleWidth(parts.join(" ") + pill) + 1 > width) break;
    parts.push(pill);
  }
  return parts.join(" ");
}

export function statusBadge(t: TaskRecord, now: number) {
  const spinner = "⠋⠙⠹⠸⠼⠴⠦⠧⠇⠏"[Math.floor(now / 120) % 10];
  const labels: Record<TaskRecord["status"], [Tone, string]> = {
    PENDING: ["muted", "○ PENDING"], RUNNING: ["blue", spinner + " RUNNING"],
    WAIT_PERM: ["amber", "⏸ WAIT_PERM"], WAIT_DEP: ["muted", "◷ WAIT_DEP"],
    WAIT_SLOT: ["amber", "◷ WAIT_SLOT"], RETRYING: ["amber", "↻ RETRYING"],
    FAILED: ["red", "✗ FAILED"], DONE: ["green", "✓ DONE"], CANCELLED: ["red", "× CANCELLED"],
  };
  const [tone, label] = labels[t.status];
  return fg(tone, strong("[" + label + "]"));
}

/** Folds the agent's todo-list events. Undefined when the agent keeps no list: nothing is invented. */
export function planProgress(events: AgentEvent[]) {
  const steps = new Map<string, PlanStep>();
  for (const e of events) {
    if (e.type !== "plan") continue;
    if (e.replace) steps.clear();
    for (const step of e.steps) {
      if (step.status === "deleted") steps.delete(step.id);
      else steps.set(step.id, { ...steps.get(step.id), ...step });
    }
  }
  if (!steps.size) return;
  const list = [...steps.values()];
  const done = list.filter((s) => s.status === "completed").length;
  return { done, total: list.length, current: list.find((s) => s.status === "in_progress")?.title };
}

export const planBar = (p: { done: number; total: number }, size: number) => {
  const cells = Math.round((p.done / p.total) * size);
  return fg("muted", "[") + fg("blue", "■".repeat(cells)) + fg("rule", "□".repeat(size - cells)) + fg("muted", "] ") +
    fg("blue", Math.round((p.done / p.total) * 100) + "%");
};

export function logText(e: AgentEvent) {
  switch (e.type) {
    case "init": return "Session started" + (e.sessionId ? " · " + e.sessionId : "");
    case "thinking": return "Thinking…";
    case "text": return e.text;
    case "tool": return e.call ? e.call.kind + " · " + e.call.title + (e.call.summary ? " · " + e.call.summary : "") : "Tool call · " + e.name;
    case "plan": {
      if (!e.replace) return "Plan · " + e.steps.map((s) => (s.title ?? "step " + s.id) + " → " + s.status.replace("_", " ")).join(", ");
      const p = planProgress([e]);
      return p ? `Plan · ${p.done}/${p.total} done` + (p.current ? " · " + p.current : "") : "Plan cleared";
    }
    case "tool_result": return e.name + " → " + e.text;
    case "stderr": return e.text;
    case "quota": return `${e.window} quota · ${Math.round(e.utilization * 100)}% used`;
    case "usage": return `${e.inputTokens} in · ${e.outputTokens} out · ${money(e.costUsd)}`;
    case "error": return e.message;
    case "done": return e.text || "Turn complete";
    case "permission_request": return "Request · " + e.commandOrPath;
  }
}

export function tableRow(columns: string[], widths: number[], gap = 2) {
  return columns.map((col, i) => pad(col, widths[i])).join(spaces(gap));
}

export function endFit(s: string, width: number) {
  if (visibleWidth(s) <= width) return s;
  const parts = s.split("/");
  const base = parts.pop() ?? "";
  if (visibleWidth(base) + 2 > width) return fit(base, width);
  let suffix = base;
  while (parts.length && visibleWidth(parts.at(-1)! + "/" + suffix) + 2 <= width) suffix = parts.pop() + "/" + suffix;
  return "…/" + suffix;
}
