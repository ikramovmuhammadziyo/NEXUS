import { labels } from "@nexus/adapters";
import { box, clean, fg, pad, rule, sides, viewport, wrap } from "./cells.ts";
import { clamp, type Workspace } from "./state.ts";
import { clock, compact, countdown, dot, heading, money, progress, threshold, usageInfo } from "./widgets.ts";

const spark = (n: number, max: number) => n <= 0 ? "·" : "▁▂▃▄▅▆▇█"[Math.min(7, Math.ceil(n / max * 8) - 1)];

export function usage(ui: Workspace, w: number, h: number) {
  const items = ui.usage;
  if (!items.length) return [heading("Usage · 5h / 7d"), "", "No metered events yet. Run a goal or connect an agent in /settings."];
  const rows: string[] = [];
  let focus = 0;
  const expanded = h >= items.length * 6 + 3;
  const sum = items.reduce((s, v) => s + v.rolling.tokens, 0);
  const cost = items.filter((v) => v.rolling.cost != null).reduce((s, v) => s + v.rolling.cost!, 0);
  const billed = items.some((v) => v.rolling.cost != null);
  const partial = billed && items.some(({ rolling: r }) => r.partial || r.tokens > r.localTokens && r.cost === null);
  for (const [i, item] of items.entries()) {
    const { provider, budget, fraction, label, local } = usageInfo(ui, item.cli, item);
    const values = item.days.map((d) => ui.dollars ? d.cost ?? 0 : d.tokens);
    const high = Math.max(1, ...values);
    const days = item.days.map((v, j) => {
      const name = new Date(v.date + "T12:00:00").toLocaleDateString("en", { weekday: "short" });
      return fg("muted", name + " ") + fg("teal", ui.dollars && v.cost === null ? "—" : spark(values[j], high));
    }).join("  ");
    const unit = ui.dollars ? "USD" : "tokens";
    const rolling = ui.dollars ? money(item.rolling.cost) : compact(item.rolling.tokens);
    const week = ui.dollars ? money(item.week.cost) : compact(item.week.tokens);
    const ceiling = ui.dollars ? budget?.usd : budget?.tokens;
    const target = ceiling ? " / " + (ui.dollars ? money(ceiling) : compact(ceiling)) : "";
    const reset = provider?.resetsAt ?? item.expiresAt;
    const fractionText = fg(threshold(fraction), label);
    const detail = provider ? "Reported quota" : fraction === undefined ? "Provider quota unknown" : "Local budget";
    const timed = reset ? (provider ? "Resets in " : "Oldest expires in ") + countdown(reset - ui.now) : "No active window";
    const weekQuote = item.quota.seven_day ?? item.quota["7d"];
    const body = [
      sides("5h  " + progress(fraction, w >= 108 ? 20 : 12) + " " + fractionText + "  " + rolling + target + " " + unit,
        fg("muted", timed), w - 4),
      "7d  " + days + "  " + week + " " + unit + (weekQuote ? dot + Math.round(weekQuote.utilization * 100) + "% reported" : ""),
      ...(expanded ? [fg("muted", "Source: " + detail) + dot + "Reported cost: " + money(item.rolling.cost) +
        (item.rolling.partial ? " (partial)" : "") + dot + "Fallback: " + (ui.config.fallback?.model ?? ui.config.fallback?.cli ?? "off")] : []),
    ];

    if (i === ui.selected) focus = rows.length + 2;
    const source = local ? "local" : item.rolling.localTokens ? compact(item.rolling.localTokens) + " local tokens" : "";
    rows.push(...box(w, heading(labels[item.cli]) + dot + (source ? fg("green", source) + dot : "") + detail, body,
      { tone: i === ui.selected ? "teal" : "border" }));
    if (expanded) rows.push("");
  }
  const summary = heading("Rolling 5h") + dot + compact(sum) + " tokens" + dot + money(billed ? cost : null) +
    (partial ? " reported (partial)" : " reported") + dot + "Local savings ≈ " + money(ui.savings?.usd) +
    (ui.savings?.tokens ? fg("muted", " (" + compact(ui.savings.tokens) + " local tokens)") : "") + fg("muted", "  ·  Local metered estimates");
  return ["> " + fg("teal", "/usage") + dot + "Last 5 hours & 7 calendar days", ...viewport(rows, h - 3, focus), rule(w), summary];
}

export function memory(ui: Workspace, w: number, h: number) {
  const rows = ui.memory.toReversed();
  const title = sides(heading("SHARED MEMORY") + dot + "All roles and agents", fg("muted", "Newest first"), w);
  if (!rows.length) return [title, "", "No entries for this repository.", "Use /memory add <note> to share context with the next agent."];
  let focus = 0;
  const lines: string[] = [];
  for (const [i, row] of rows.entries()) {
    const when = new Date(row.tsMs).toLocaleDateString("en", { month: "short", day: "numeric" }) + " " + clock(row.tsMs);
    if (i === clamp(ui.selected, rows.length)) focus = lines.length + 1;
    const tone = /FAILED|blocked/.test(row.content) ? "red" : /Merged|changed/.test(row.content) ? "green" : "ink";
    lines.push((i === ui.selected ? fg("teal", "› ") : "  ") + fg("muted", pad(when, 17)) + dot +
      fg("teal", clean(row.author) + "/" + clean(row.taskId)) + dot + fg("dim", row.runId),
      ...wrap(clean(row.content), w - 5).map((line) => "    " + fg(tone, line)), "");
  }
  return [title, rule(w), ...viewport(lines, h - 2, focus)];
}
