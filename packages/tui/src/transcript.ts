import type { ChatMessage } from "@nexus/storage";
import { bg, clean, fg, strong, wrap } from "./cells.ts";
import { renderTools, toolState, type ToolRange, type ToolView } from "./tools-view.ts";

export interface Component {
  render(width: number): readonly string[];
  invalidate(): void;
}

/** Completed turns stay stable between spinner ticks and editor redraws. */
class MessageBlock implements Component {
  signature = "";
  private cache?: { width: number; theme: string; lines: string[]; ranges: ToolRange[]; order: string[]; all: string[] };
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
      .map((s, i) => bg("surface", fg("teal", (i ? "  " : "› ") + s))), "", strong("◆ " + clean(turn.agent))];
  }
  appendTo(lines: string[], width: number, view: ToolView, now: number, theme: string) {
    let cached = this.cache;
    if (!cached || cached.width !== width || cached.theme !== theme) {
      const local = { ...toolState(), expandedIds: view.expandedIds, toolFocus: view.toolFocus };
      const rows = this.render(width);
      const body = renderTools(this.turn.parts?.length ? this.turn.parts : [this.turn.reply], width, local, now,
        this.turn.failed, this.prefix, rows.length);
      cached = { width, theme, lines: rows.concat(body), ranges: local.toolRows, order: local.toolOrder, all: local.allToolIds };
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
export function renderTurn(turn: ChatMessage, index: number, lines: string[], width: number, view: ToolView, now: number, theme: string) {
  const prefix = index + ":";
  let block = blocks.get(turn);
  if (!block || block.prefix !== prefix) {
    block = new MessageBlock(turn, prefix);
    blocks.set(turn, block);
  }
  const key = JSON.stringify([view.toolFocus?.startsWith(prefix) ? view.toolFocus : null, ...[...view.expandedIds].filter((id) => id.startsWith(prefix))]);
  if (turn.pending || block.signature !== key) block.invalidate();
  block.signature = key;
  block.appendTo(lines, width, view, now, theme);
}
