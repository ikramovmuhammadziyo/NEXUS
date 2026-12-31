import { markdown } from "./markdown.ts";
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

// Calls are replaced on each stream update. Keep the cache weak and key it by content
// too, since an interrupted turn can mark an object failed in place.
const sources = new WeakMap<ToolCall, {
  key: unknown[]; cmd: string[]; rows: string[]; result: string[]; total: number; fileLines: number;
}>();
function source(item: ToolCall) {
  const key = [item.kind, command(item), item.output, item.diff, item.status, item.exitCode, item.summary];
  const prior = sources.get(item);
  if (prior && key.every((v, i) => v === prior.key[i])) return prior;
  const cmd = item.kind === "Bash" ? split(command(item)) : [];
  const rows = split(error(item) ? item.output ?? item.diff : item.diff ?? item.output);
  const result: string[] = [];
  let total = 0;
  function consider(line: string) {
    if (!line.trim()) return;
    if (editing(item) && !error(item) && (!/^[+-]/.test(line) || /^(?:\+\+\+ |--- )/.test(line))) return;
    total++;
    if (result.length < 2) result.push(line);
    else if (error(item)) { result[0] = result[1]; result[1] = line; }
  }
  if (!error(item)) for (let i = 1; i < cmd.length; i++) consider(clean(cmd[i]));
  for (const row of rows) consider(clean(row));
  if (!result.length && !error(item) && item.kind === "Search" && item.summary) result.push(single(item.summary));
  const value = { rows, cmd, result, key, total: Math.max(total, result.length), fileLines: rows.length };
  sources.set(item, value);
  return value;
}

export function formatPreviewLines(item: ToolCall, maxCols: number) {
  const { cmd, result, total } = source(item);
  const title = item.kind === "Bash" ? cmd[0] ?? item.title : item.title;
  const previewLines = (error(item) ? result.slice(-2) : result.slice(0, 2)).map((s) => fit(s, maxCols));
  return { headerTitle: fit(single(title), maxCols), previewLines, hiddenLineCount: total - previewLines.length };
}

export interface ToolRange { id: string; startRow: number; endRow: number }
export interface ToolView {
  expandedIds: Set<string>;
  toolRows: ToolRange[];
  toolFocus?: string;
  toolAnchor?: number;
  toolOrder: string[];
  allToolIds: string[];
  toolTop: number;
  toolHeight: number;
  toolOffset: number;
}
export const toolState = (): ToolView => ({ expandedIds: new Set(), toolRows: [], toolOrder: [], allToolIds: [], toolTop: 0, toolHeight: 0, toolOffset: 0 });
export const hitTool = (rows: ToolRange[], row: number) => rows.find((r) => row >= r.startRow && row <= r.endRow)?.id;

export function toggleTool(state: ToolView, id: string) {
  if (!state.expandedIds.delete(id)) state.expandedIds.add(id);
  state.toolFocus = id;
  state.toolAnchor = state.toolRows.find((r) => r.id === id)?.startRow;
}

function details(item: ToolCall, width: number) {
  const { cmd, rows } = source(item);
  const commands = item.kind === "Bash" ? cmd : item.command ? split(item.command) : [];
  const total = commands.length + rows.length;
  const out: string[] = [];
  let i = 0;
  for (; i < total && out.length < 200; i++) {
    const text = clean(i < commands.length ? commands[i] : rows[i - commands.length]);
    const room = 200 - out.length;
    if (visibleWidth(text) <= width) out.push(text);
    else {
      const sample = fit(text, width * room);
      const wrapped = wrap(sample, width);
      out.push(...wrapped.slice(0, room));
      if (sample !== text || wrapped.length > room) out[199] = fit((out[199] ?? "") + "…", width);
    }
  }
  if (total > i) out.push("… +" + (total - i) + " more lines truncated");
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
    view.toolOrder.push(id);
    view.allToolIds.push(id);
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
      const tone = bad ? "red" : running || focused ? "teal" : "blue";
      const bullet = bad ? "×" : running ? spinner[Math.floor(now / 120) % spinner.length] : "●";
      const stats = item.diffStats;
      const badge = stats && (stats.added || stats.removed) ? "   " + fg("green", "+" + stats.added) + " " + fg("red", "-" + stats.removed) : "";
      const note = bad ? item.summary ?? (item.exitCode ? "exit " + item.exitCode : "failed") :
        item.kind === "Read" && (item.output || item.lineCount != null) ? countText(item.lineCount ?? source(item).fileLines) :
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
      for (const line of markdown(item, w - 3))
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
      else for (const c of calls) view.allToolIds.push(prefix + c.id);
      i = end - 1;
      continue;
    }
    if (typeof parts[i - 1] === "string" || !i) space();
    for (const file of files(item)) row(file);
  }
  return lines.map((s) => fit(s, w));
}

/** Keyboard selection and mouse selection use the same visible, one-based coordinates. */
export function toolKey(view: ToolView, key: {name?: string; shift?: boolean; ctrl?: boolean; text?: string; clickRow?: number}) {
  if (!view.toolOrder.length) return false;
  if (key.clickRow != null) {
    const id = hitTool(view.toolRows, key.clickRow);
    if (id) toggleTool(view, id);
    else view.toolFocus = undefined;
    return true;
  }
  if (key.ctrl && key.name === "o") {
    if (view.expandedIds.size) view.expandedIds.clear();
    else for (const id of view.allToolIds) view.expandedIds.add(id);
    view.toolFocus = undefined;
    view.toolAnchor = undefined;
    return true;
  }
  if (key.name === "tab") {
    const order = view.toolOrder;
    const current = view.toolFocus ? order.indexOf(view.toolFocus) : -1;
    const selected = current < 0 ? (key.shift ? view.toolRows.at(-1) : view.toolRows[0])?.id : undefined;
    view.toolFocus = selected ?? order[(current + order.length + (key.shift ? -1 : 1)) % order.length];
    if (!view.toolRows.some((r) => r.id === view.toolFocus)) view.toolAnchor = view.toolTop + 1;
    return true;
  }
  if (!view.toolFocus) return false;
  if (key.name === "return" || key.name === "space") {
    toggleTool(view, view.toolFocus);
    return true;
  }
  if (key.name === "escape" || key.text || key.name === "up" || key.name === "down") {
    view.toolFocus = undefined;
    return key.name === "escape";
  }
  return false;
}
