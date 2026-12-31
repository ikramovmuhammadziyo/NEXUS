import type { ToolCall } from "@nexus/protocol";
import { clean, fg, fit, pad, visibleWidth, wrap } from "./cells.ts";

const spinner = "⠋⠙⠹⠸⠼⠴⠦⠧⠇⠏";
const compact = (call: ToolCall) => call.status === "completed" && !call.exitCode && ["Read", "Search", "Bash"].includes(call.kind);
const muted = (s: string) => fg("dim", s);
const error = (item: ToolCall) => item.status === "failed" || !!item.exitCode;
const editing = (item: ToolCall) => ["Edit", "Write", "Delete"].includes(item.kind);
const split = (s?: string) => s ? s.replace(/\r\n?/g, "\n").replace(/\n$/, "").split("\n") : [];
const single = (s: string) => clean(s.replace(/\r?\n/g, " ↵ ")).replace(/\s+/g, " ").trim();
const command = (item: ToolCall) => item.command ?? item.rawCommand ?? item.title;
const countText = (n: number) => n + (n === 1 ? " line" : " lines");

function source(item: ToolCall) {
  const cmd = item.kind === "Bash" ? split(command(item)) : [];
  const rows = split(item.diff ?? item.output);
  const relevant = editing(item) && !error(item) ? rows.filter((s) => /^[+-]/.test(s) && !/^(?:\+\+\+ |--- )/.test(s)) : rows;
  const result = relevant.map(clean).filter((s) => s.trim());
  if (cmd.length > 1 && !error(item)) result.unshift(...cmd.slice(1).map(clean).filter((s) => s.trim()));
  if (!result.length && item.kind === "Read" && item.lineCount != null) result.push(countText(item.lineCount));
  if (!result.length && ["Search","Read"].includes(item.kind) && item.summary) result.push(single(item.summary));
  return { rows, cmd, result };
}

export function formatPreviewLines(item: ToolCall, maxCols: number) {
  const { cmd, result } = source(item);
  const title = item.kind === "Bash" ? cmd[0] ?? item.title : item.title;
  const previewLines = (error(item) ? result.slice(-2) : result.slice(0, 2)).map((s) => fit(s, maxCols));
  return { headerTitle: fit(single(title), maxCols), previewLines, hiddenLineCount: result.length - previewLines.length };
}

export interface ToolRange { id: string; startRow: number; endRow: number }
export interface ToolView {
  expandedIds: Set<string>;
  toolRows: ToolRange[];
  toolFocus?: string;
  toolAnchor?: number;
}
export const toolState = (): ToolView => ({ expandedIds: new Set(), toolRows: [] });
export const hitTool = (rows: ToolRange[], row: number) => rows.find((r) => row >= r.startRow && row <= r.endRow)?.id;

export function toggleTool(state: ToolView, id: string) {
  if (!state.expandedIds.delete(id)) state.expandedIds.add(id);
  state.toolFocus = id;
  state.toolAnchor = state.toolRows.find((r) => r.id === id)?.startRow;
}

function details(item: ToolCall, width: number) {
  const { cmd, rows } = source(item);
  const all = [...(item.kind === "Bash" ? cmd : item.command ? split(item.command) : []), ...rows];
  const out: string[] = [];
  for (const line of all.slice(0, 200)) {
    if (out.length >= 200) break;
    const text = clean(line);
    if (visibleWidth(text) <= width) out.push(text);
    else {
      // Limit the work even for megabytes of single-line JSON.
      const room = 200 - out.length;
      const sample = fit(text, width * room);
      out.push(...wrap(sample, width).slice(0, room));
      if (sample !== text) { out.push("… remaining text truncated"); break; }
    }
  }
  if (all.length > 200) out.push("… +" + (all.length - 200) + " more lines truncated");
  return out;
}

function files(item: ToolCall) {
  if (!item.changes?.length) return [item];
  return item.changes.map((file, index) => ({
    ...item, id: item.changes!.length === 1 ? item.id : item.id + "/" + index,
    kind: ({ add: "Write", delete: "Delete", update: "Edit" } as const)[file.kind],
    title: file.path, diff: file.diff ?? (item.changes!.length === 1 ? item.diff : undefined),
    diffStats: file.added != null && file.removed != null ? { added: file.added, removed: file.removed } : undefined,
  }));
}

export function renderTools(parts: (string | ToolCall)[], w: number, view: ToolView, now: number, failed = false, prefix = "", offset = 0) {
  const lines: string[] = [];
  const space = () => { if (lines.length && lines.at(-1)?.trim()) lines.push(""); };
  function entry(id: string, indent: string, draw: (open: boolean, focused: boolean) => void) {
    const startRow = offset + lines.length;
    const open = view.expandedIds.has(id), focused = view.toolFocus === id;
    const n = lines.length;
    draw(open, focused);
    lines[n] = indent + fg(focused ? "teal" : "dim", open ? "▾ " : "▸ ") + lines[n];
    view.toolRows.push({ id, startRow, endRow: offset + lines.length - 1 });
  }
  function row(item: ToolCall, nested = false) {
    const margin = nested ? "    " : "  ";
    const width = w - visibleWidth(margin) - 11;
    entry(prefix + item.id, margin, (open, focused) => {
      const bad = error(item), running = item.status === "running";
      const tone = bad ? "red" : running ? "teal" : "blue";
      const bullet = bad ? "×" : running ? spinner[Math.floor(now / 120) % spinner.length] : "●";
      const stats = item.diffStats;
      const badge = stats ? "   " + fg("green", "+" + stats.added) + " " + fg("red", "-" + stats.removed) : "";
      const note = bad ? item.summary ?? (item.exitCode ? "exit " + item.exitCode : "failed") :
        item.kind === "Read" && item.output ? countText(split(item.output).length) :
        item.kind === "Bash" && item.durationMs != null ? (item.durationMs / 1000).toFixed(1) + "s" : "";
      const suffix = badge || (note ? "   " + fg(bad ? "red" : "dim", fit(single(note), Math.floor(width / 2))) : "");
      const room = Math.max(1, width - visibleWidth(suffix));
      const preview = formatPreviewLines(item, room);
      lines.push(fg(tone, bullet + " " + pad(item.kind, 7)) + preview.headerTitle + suffix);
      const rail = margin + "    " + fg(focused ? "teal" : "dim", "│ ");
      const data = open ? details(item, w - visibleWidth(rail)) : preview.previewLines;
      for (const s of data) {
        const colour = editing(item) && s.startsWith("+") ? "green" : editing(item) && s.startsWith("-") ? "red" : "muted";
        lines.push(rail + fg(colour, s));
      }
      const footer = margin + "    └ ";
      const clipped = visibleWidth(single(item.title)) > room || preview.previewLines.some((s) => s.endsWith("…"));
      if (open) lines.push(muted(footer + "click or Enter to collapse"));
      else if (preview.hiddenLineCount || clipped)
        lines.push(muted(footer + (preview.hiddenLineCount ? "… +" + countText(preview.hiddenLineCount) + "  " : "") + "(click or Enter to expand)"));
    });
  }
  for (let i = 0; i < parts.length; i++) {
    const item = parts[i];
    if (typeof item === "string") {
      space();
      for (const s of item.split("\n")) for (const line of wrap(clean(s), w - 3))
        lines.push("  " + (failed && i === parts.length - 1 ? fg("red", line) : line));
      continue;
    }
    let end = i;
    if (compact(item)) while (end < parts.length && typeof parts[end] !== "string" && compact(parts[end] as ToolCall)) end++;
    if (end - i >= 3) {
      space();
      const calls = parts.slice(i, end) as ToolCall[];
      entry(prefix + "group:" + item.id, "  ", (open) => {
        lines.push(fg("blue", "● Ran " + calls.length + " commands") + muted(open ? "  (click to collapse)" : "  (click or Enter to expand)"));
      });
      if (view.expandedIds.has(prefix + "group:" + item.id)) calls.forEach((c) => row(c, true));
      i = end - 1;
      continue;
    }
    if (typeof parts[i - 1] === "string" || !i) space();
    for (const file of files(item)) row(file);
  }
  return lines;
}
