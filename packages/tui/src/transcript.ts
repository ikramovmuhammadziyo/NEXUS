import type { ChatMessage } from "@nexus/storage";
import { bg, clean, fg, fit, strong, wrap } from "./cells.ts";
import { renderTools, toolState, type ToolRange, type ToolView } from "./tools-view.ts";
import { compact, duration, money } from "./widgets.ts";

export interface Component {
  render(width: number): readonly string[];
  invalidate(): void;
}

const spinner = "⠋⠙⠹⠸⠼⠴⠦⠧⠇⠏";

/** Completed turns stay stable between spinner ticks and editor redraws. */
class MessageBlock implements Component {
  signature = "";
  private cache?: { width: number; theme: string; density: string; lines: string[]; ranges: ToolRange[]; order: string[]; all: string[] };
  readonly turn: ChatMessage;
  readonly prefix: string;
  constructor(turn: ChatMessage, prefix: string) {
    this.turn = turn;
    this.prefix = prefix;
  }
  invalidate() { this.cache = undefined; }
  render(width: number) {
    const turn = this.turn;
    return ["", ...turn.question.split("\n").flatMap((s) => wrap(clean(s), width - 4))
      .map((s, i) => bg("surface", fg("teal", (i ? "  " : "› ") + s))), ""];
  }
  header(width: number, now: number) {
    const turn = this.turn;
    const seat = clean(turn.agent) + (turn.effort && !clean(turn.agent).includes(turn.effort) ? " · " + clean(turn.effort) : "");
    const pending = turn.pending;
    const elapsed = pending && turn.startedAt !== undefined ? "  " + fg("muted", duration(Math.max(0, now - turn.startedAt))) : "";
    const mark = pending ? fg("teal", spinner[Math.floor(now / 120) % spinner.length] + " ") : "";
    const tone = turn.failed ? "red" : "bright";
    return [...this.render(width), mark + strong(fg(tone, "◆ " + seat)) + elapsed];
  }
  footer() {
    const turn = this.turn;
    if (turn.pending) return [];
    const bits: string[] = [];
    if (turn.durationMs !== undefined) bits.push(duration(turn.durationMs));
    if (turn.usage) {
      const input = turn.usage.inputTokens + (turn.usage.cacheReadTokens ?? 0) + (turn.usage.cacheWriteTokens ?? 0);
      bits.push("↓ " + compact(input) + " ↑ " + compact(turn.usage.outputTokens));
      if (turn.usage.costUsd !== undefined) bits.push(money(turn.usage.costUsd));
    }
    return bits.length ? ["  " + fg("dim", bits.join("  ·  "))] : [];
  }
  appendTo(lines: string[], width: number, view: ToolView, now: number, theme: string, density: string) {
    let cached = this.cache;
    if (!cached || cached.width !== width || cached.theme !== theme || cached.density !== density) {
      const local = { ...toolState(), expandedIds: view.expandedIds, toolFocus: view.toolFocus };
      const rows = this.header(width, now);
      const body = renderTools(this.turn.parts?.length ? this.turn.parts : [this.turn.reply], width, local, now,
        this.turn.failed, this.prefix, rows.length, density as "compact" | "balanced" | "detailed");
      cached = {
        width, theme, density, lines: [...rows, ...body, ...this.footer()],
        ranges: local.toolRows, order: local.toolOrder, all: local.allToolIds,
      };
      if (!this.turn.pending) this.cache = cached;
    }
    const start = lines.length;
    for (const line of cached.lines) lines.push(line);
    for (const r of cached.ranges) view.toolRows.push({ id: r.id, startRow: r.startRow + start, endRow: r.endRow + start });
    view.toolOrder.push(...cached.order);
    view.allToolIds.push(...cached.all);
  }
}

const blocks = new WeakMap<ChatMessage, MessageBlock>();
export function renderTurn(turn: ChatMessage, index: number, lines: string[], width: number, view: ToolView, now: number, theme: string,
  density: "compact" | "balanced" | "detailed" = "balanced") {
  const prefix = index + ":";
  let block = blocks.get(turn);
  if (!block || block.prefix !== prefix) {
    block = new MessageBlock(turn, prefix);
    blocks.set(turn, block);
  }
  const key = JSON.stringify([density, view.toolFocus?.startsWith(prefix) ? view.toolFocus : null, ...[...view.expandedIds].filter((id) => id.startsWith(prefix))]);
  if (turn.pending || block.signature !== key) block.invalidate();
  block.signature = key;
  block.appendTo(lines, width, view, now, theme, density);
}
