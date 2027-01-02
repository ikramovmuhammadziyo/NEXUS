import { isThinkingPart, type ThinkingPart, type ToolCall } from "@nexus/protocol";
import { bg, clean, fg, fit, pad, strong, visibleWidth, wrap, type Tone } from "./cells.ts";
import { summarizeOutput } from "@nexus/adapters";
import { markdown } from "./markdown.ts";

const spinner = "⠋⠙⠹⠸⠼⠴⠦⠧⠇⠏";
const compact = (call: ToolCall) => call.status === "completed" && !call.exitCode && ["Read", "Search", "Bash"].includes(call.kind);
const muted = (s: string) => fg("dim", s);
const shellRun = (call: ToolCall) => compact(call) && (call.kind === "Bash" || call.rawCommand !== undefined);
const error = (item: ToolCall) => item.status === "failed" || !!item.exitCode;
const editing = (item: ToolCall) => ["Edit", "Write", "Delete"].includes(item.kind);
const split = (s?: string) => s ? s.replace(/\r\n?/g, "\n").replace(/\n$/, "").split("\n") : [];
const single = (s: string) => clean(s.replace(/\r?\n/g, " ↵ ")).replace(/\s+/g, " ").trim();
const command = (item: ToolCall) => item.command ?? item.rawCommand ?? item.title;
const countText = (n: number) => n + (n === 1 ? " line" : " lines");
const kindIcon: Record<ToolCall["kind"], string> = { Read: "▤", Search: "⌕", Edit: "✎", Write: "✚", Delete: "✖", Bash: "❯", Tool: "⚙" };
const kindTone: Record<ToolCall["kind"], Tone> = { Read: "blue", Search: "teal", Edit: "green", Write: "green", Delete: "red", Bash: "amber", Tool: "muted" };
const formatDuration = (ms: number) => ms >= 60_000
  ? Math.floor(ms / 60_000) + "m " + Math.floor((ms % 60_000) / 1000) + "s"
  : (Math.max(0, ms) / 1000).toFixed(1) + "s";
const MAX_SOURCE_LINES = 4;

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
    result.push(line);
    if (result.length > MAX_SOURCE_LINES) {
      if (error(item)) result.shift();
      else result.pop();
    }
  }
  if (!error(item)) for (let i = 1; i < cmd.length; i++) consider(clean(cmd[i]));
  for (const row of rows) consider(clean(row));
  if (!result.length && !error(item) && item.kind === "Search" && item.summary) result.push(single(item.summary));
  const value = { rows, cmd, result, key, total: Math.max(total, result.length), fileLines: rows.length };
  sources.set(item, value);
  return value;
}

export function formatPreviewLines(item: ToolCall, maxCols: number, maxLines = 2) {
  const { cmd, result, total } = source(item);
  const title = item.kind === "Bash" ? cmd[0] ?? item.title : item.title;
  const picked = maxLines <= 0 ? [] : error(item) ? result.slice(-maxLines) : result.slice(0, maxLines);
  const previewLines = picked.map((s) => fit(s, maxCols));
  return { headerTitle: fit(single(title), maxCols), previewLines, hiddenLineCount: Math.max(0, total - previewLines.length) };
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

/** Diff lines with hunk headers and line numbers, already styled. */
function diffDetails(item: ToolCall, width: number) {
  const rows = split(item.diff ?? item.output);
  const out: string[] = [];
  let oldLine = 0, newLine = 0;
  const room = Math.max(4, width - 7);
  const gutter = (n: number) => " ".repeat(Math.max(0, 4 - String(n).length)) + n;
  for (const row of rows) {
    const hunk = row.match(/^@@ -(\d+)(?:,\d+)? \+(\d+)(?:,\d+)? @@/);
    if (hunk) {
      oldLine = Number(hunk[1]) - 1;
      newLine = Number(hunk[2]) - 1;
      out.push(fg("teal", fit(row, width)));
      continue;
    }
    if (/^(?:diff --git|index |--- |\+\+\+ )/.test(row)) { out.push(fg("dim", fit(row, width))); continue; }
    if (row.startsWith("+")) {
      newLine++;
      out.push(fg("green", gutter(newLine) + " + " + fit(row.slice(1), room)));
    } else if (row.startsWith("-")) {
      oldLine++;
      out.push(fg("red", gutter(oldLine) + " - " + fit(row.slice(1), room)));
    } else {
      oldLine++; newLine++;
      out.push(fg("muted", gutter(newLine) + "   " + fit(row, room)));
    }
    if (out.length >= 200) { out.push(fg("dim", "… truncated")); break; }
  }
  return out;
}

function searchRegex(item: ToolCall) {
  if (item.kind !== "Search") return;
  const match = item.title.match(/^("(?:\\.|[^"\\])*")/);
  if (!match) return;
  try {
    const pattern = JSON.parse(match[1]) as string;
    return pattern && pattern.length <= 200 ? new RegExp(pattern, "gi") : undefined;
  } catch { return undefined; }
}

function paintSearch(text: string, colour: Tone, item: ToolCall) {
  const regex = searchRegex(item);
  if (!regex) return fg(colour, text);
  const out: string[] = [];
  let last = 0;
  for (const hit of text.matchAll(regex)) {
    if (!hit[0].length || hit.index === undefined) continue;
    if (hit.index > last) out.push(fg(colour, text.slice(last, hit.index)));
    out.push(bg("selection", fg("teal", strong(hit[0]))));
    last = hit.index + hit[0].length;
  }
  if (!out.length) return fg(colour, text);
  if (last < text.length) out.push(fg(colour, text.slice(last)));
  return out.join("");
}

/** The one line that says it all: a read's size, a search's matches, a test run, or a single line of output. */
function resultLine(item: ToolCall) {
  if (item.kind === "Read") return item.output || item.lineCount != null ? countText(item.lineCount ?? source(item).fileLines) : "";
  if (item.kind === "Search") return item.output || item.summary ? single(item.summary || summarizeOutput(item)) : "";
  if (item.kind !== "Bash" || split(command(item)).length > 1) return "";
  const summary = single(summarizeOutput(item));
  return split(item.output?.trim()).length === 1 || summary.startsWith("✓") ? summary : "";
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

export function renderTools(
  parts: (string | ToolCall | ThinkingPart)[], w: number, view: ToolView, now: number,
  failed = false, prefix = "", offset = 0, density: "compact" | "balanced" | "detailed" = "balanced", hideThinking = false,
) {
  const lines: string[] = [];
  const previewLimit = density === "compact" ? 0 : density === "detailed" ? 4 : 2;
  const groupAt = density === "compact" ? 2 : 3;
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
    const width = w - visibleWidth(margin) - 13;
    entry(prefix + item.id, margin, (open, focused) => {
      const bad = error(item), running = item.status === "running";
      const tone: Tone = bad ? "red" : running || focused ? "teal" : "blue";
      const bullet = bad ? "×" : running ? spinner[Math.floor(now / 120) % spinner.length] : "●";
      const stats = item.diffStats;
      const badge = stats && (stats.added || stats.removed) ? "   " + fg("green", "+" + stats.added) + " " + fg("red", "-" + stats.removed) : "";
      const elapsed = running ? (item.startedAt !== undefined ? now - item.startedAt : item.durationMs) : item.durationMs;
      const note = bad ? item.summary ?? (item.exitCode ? "exit " + item.exitCode : "failed") :
        running ? (elapsed != null ? formatDuration(elapsed) : "running") :
        "";
      const suffix = badge || (note ? "   " + fg(bad ? "red" : running ? "teal" : "dim", fit(single(note), Math.floor(width / 2))) : "");
      const room = Math.max(1, width - visibleWidth(suffix));
      const preview = formatPreviewLines(item, room, previewLimit);
      const icon = kindIcon[item.kind] ?? kindIcon.Tool;
      const iconTone = bad ? "red" : kindTone[item.kind] ?? "muted";
      lines.push(fg(tone, bullet + " ") + fg(iconTone, icon + " ") + fg(bad ? "red" : kindTone[item.kind] ?? "muted", pad(item.kind, 7)) +
        preview.headerTitle + suffix);
      const rail = margin + "    " + fg(focused ? "teal" : "dim", "│ ");
      const railWidth = Math.max(8, w - visibleWidth(rail));
      const styledDiff = open && editing(item) && !!(item.diff ?? item.output);
      const result = !open && !bad && !running && !editing(item) && density !== "compact" ? resultLine(item) : "";
      if (result) {
        const colour: Tone = result.startsWith("✓") ? "green" : "muted";
        lines.push(margin + "    " + muted("└ ") + fg(colour, fit(result, railWidth)));
        return;
      }
      const data = open ? (styledDiff ? diffDetails(item, railWidth) : details(item, railWidth)) : preview.previewLines;
      for (const s of data) {
        if (styledDiff) lines.push(rail + s);
        else if (item.kind === "Search") lines.push(rail + paintSearch(s, "muted", item));
        else {
          const colour: Tone = editing(item) && s.startsWith("+") ? "green" : editing(item) && s.startsWith("-") ? "red" : "muted";
          lines.push(rail + fg(colour, s));
        }
      }
      const footer = margin + "    └ ";
      const clipped = visibleWidth(single(item.title)) > room || preview.previewLines.some((s) => s.endsWith("…"));
      if (open) lines.push(muted(footer + "click or Enter to collapse"));
      else {
        const took = item.kind === "Bash" && !bad && !running && item.durationMs != null ? formatDuration(item.durationMs) : "";
        if (preview.hiddenLineCount || clipped)
          lines.push(muted(footer + (preview.hiddenLineCount ? "… +" + countText(preview.hiddenLineCount) + "  " : "") +
            (took ? took + "  " : "") + "(click or Enter to expand)"));
        else if (took) lines.push(muted(footer + took));
      }
    });
  }
  function thinking(index: number, item: ThinkingPart) {
    const id = prefix + "thinking:" + index;
    entry(id, "  ", (open, focused) => {
      const active = item.endedAt === undefined;
      const elapsed = item.startedAt !== undefined ? Math.max(0, (item.endedAt ?? now) - item.startedAt) : undefined;
      const text = item.text.trim();
      const bullet = active ? spinner[Math.floor(now / 120) % spinner.length] : "◇";
      const tone: Tone = active || focused ? "teal" : "muted";
      let line = fg(tone, bullet + " ") + fg("muted", pad("Thinking", 8)) +
        (elapsed !== undefined ? "  " + fg("dim", formatDuration(elapsed)) : "");
      if (!open) {
        line += text
          ? "   " + fg("dim", fit(single(text), Math.max(10, w - visibleWidth(line) - 8)))
          : "   " + fg("dim", "reasoning hidden");
      }
      lines.push(line);
      if (open) {
        const rail = "    " + fg(focused ? "teal" : "dim", "│ ");
        const body = text ? wrap(clean(text), Math.max(8, w - 8)) : ["The provider keeps model reasoning private; it was used for this turn."];
        for (const row of body) lines.push(rail + fg("muted", row));
        lines.push(muted("    └ click or Enter to collapse"));
      }
    });
  }
  for (let i = 0; i < parts.length; i++) {
    const item = parts[i];
    if (typeof item === "string") {
      space();
      for (const line of markdown(item, Math.max(8, w - 3)))
        lines.push("  " + (failed && i === parts.length - 1 ? fg("red", line) : line));
      continue;
    }
    if (isThinkingPart(item)) {
      if (!hideThinking) { space(); thinking(i, item); }
      continue;
    }
    let end = i;
    if (shellRun(item)) while (end < parts.length && typeof parts[end] !== "string" && !isThinkingPart(parts[end] as ToolCall | ThinkingPart) &&
      shellRun(parts[end] as ToolCall)) end++;
    if (density !== "detailed" && end - i >= groupAt) {
      space();
      const calls = parts.slice(i, end) as ToolCall[];
      entry(prefix + "group:" + item.id, "  ", (open) => {
        lines.push(fg("blue", "● Ran " + calls.length + " commands") + muted(open ? "  (ctrl+o to collapse)" : "  (ctrl+o to expand)"));
        if (open || density === "compact") return;
        // A short tree of what ran; the rows themselves appear when the group is opened.
        const shown = calls.slice(0, calls.length > 5 ? 4 : 5);
        const names = shown.map((c) => single(command(c)));
        const column = Math.min(w - 22, Math.max(...names.map(visibleWidth)));
        shown.forEach((c, at) => lines.push("    " + muted(at === calls.length - 1 ? "└─ " : "├─ ") + fg("green", "✓ ") +
          pad(names[at], column) + (c.durationMs != null ? "   " + muted(formatDuration(c.durationMs)) : "")));
        if (shown.length < calls.length) lines.push("    " + muted("└─ … +" + (calls.length - shown.length) + " more"));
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
