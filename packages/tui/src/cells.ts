import { stripVTControlCharacters } from "node:util";
import stringWidth from "string-width";

// Layout is always in terminal cells. Colours and the cursor marker do not occupy cells.
export const CURSOR = "\x1b[999m";
export const reset = "\x1b[0m";
const segmenter = new Intl.Segmenter(undefined, { granularity: "grapheme" });
const sgr = /(\x1b\[[0-9;]*m)/g;
const dark: Record<string, number[]> = {
  ink: [224, 228, 235], bright: [245, 247, 250], muted: [159, 166, 181],
  dim: [115, 123, 140], rule: [70, 76, 90], border: [98, 107, 123],
  teal: [128, 219, 226], green: [117, 220, 155], amber: [245, 190, 111],
  red: [251, 128, 129], blue: [111, 196, 233], bg: [15, 17, 22],
  surface: [26, 30, 39], selection: [32, 60, 68], warning: [58, 44, 31], positive: [25, 53, 46],
};
const light: typeof dark = {
  ink: [36, 41, 51], bright: [15, 17, 22], muted: [86, 94, 110], dim: [110, 118, 134], rule: [200, 205, 214], border: [160, 168, 182],
  teal: [0, 111, 122], green: [26, 122, 66], amber: [146, 90, 0], red: [184, 36, 44], blue: [20, 100, 160], bg: [250, 250, 248],
  surface: [238, 239, 236], selection: [206, 232, 236], warning: [252, 236, 204], positive: [212, 238, 220],
};
export type Tone = "ink" | "bright" | "muted" | "dim" | "rule" | "border" | "teal" | "green" | "amber" | "red" | "blue" | "bg" | "surface" | "selection" | "warning" | "positive";
let palette = dark;
/** `mono` keeps the dark palette; the caller then paints without colour. */
export const setTheme = (name: "dark" | "light" | "mono") => { palette = name === "light" ? light : dark; };
const code = (tone: Tone, bg = false) => `\x1b[${bg ? 48 : 38};2;${palette[tone].join(";")}m`;
export const fg = (tone: Tone, text: string) => code(tone) + text + "\x1b[39m";
export const bg = (tone: Tone, text: string) => code(tone, true) + text + "\x1b[49m";
export const strong = (s: string) => "\x1b[1m" + s + "\x1b[22m";
export const visibleWidth = (s: string) => /^[\x20-\x7e]*$/.test(s) ? s.length : stringWidth(s);
export const plain = (s: string) => stripVTControlCharacters(s);
export const clean = (value: unknown) => plain(String(value)).replace(/\t/g, "  ").replace(/[\x00-\x1f\x7f-\x9f\u202a-\u202e\u2066-\u2069]/g, " ");
export const spaces = (n: number) => " ".repeat(Math.max(0, n));
export const glyphs = (text: string) => Array.from(segmenter.segment(text), (g) => g.segment);

export function sliceByColumn(s: string, start: number, end: number): string {
  if (end <= start) return "";
  let col = 0, value = "", styled = false;
  for (const part of s.split(sgr)) {
    if (part.startsWith("\x1b")) {
      if (part === CURSOR && (col < start || col >= end)) continue;
      styled = true;
      value += part;
      continue;
    }
    if (!part) continue;
    for (const { segment } of segmenter.segment(part)) {
      const next = col + visibleWidth(segment);
      if (col >= end) break;
      if (col >= start && next <= end) value += segment;
      else if (next > start) value += spaces(Math.min(next, end) - Math.max(col, start));
      col = next;
    }
    if (col >= end) break;
  }
  return styled ? value + reset : value;
}

export const fit = (s: string, width: number, end = "…") =>
  width < 1 ? "" : visibleWidth(s) <= width ? s : sliceByColumn(s, 0, width - visibleWidth(end)) + end;
export function pad(s: string, width: number) {
  const out = fit(s, width);
  return out + spaces(width - visibleWidth(out));
}
export const center = (s: string, width: number) => spaces(Math.floor((width - visibleWidth(s)) / 2)) + fit(s, width);
export const rule = (width: number) => fg("rule", "─".repeat(Math.max(0, width)));

export function sides(a: string, b: string, width: number, gap = 1) {
  if (!b) return fit(a, width);
  const left = width - visibleWidth(b);
  return left < gap ? fit(a, width) : pad(a, left - gap) + spaces(gap) + b;
}

export function wrap(s: string, width: number): string[] {
  const lines: string[] = [];
  for (const row of s.split("\n")) {
    let line = "", used = 0;
    for (const { segment } of segmenter.segment(row)) {
      const size = visibleWidth(segment);
      if (used && used + size > width) { lines.push(line); line = ""; used = 0; }
      line += segment;
      used += size;
    }
    lines.push(line);
  }
  return lines;
}

/** Prose breaks between words; a word longer than the line is cut. */
export function wrapWords(text: string, width: number): string[] {
  const lines: string[] = [];
  for (const row of text.split("\n")) {
    let line = "";
    for (const word of row.split(" ")) {
      if (line && visibleWidth(line + " " + word) > width) { lines.push(line); line = ""; }
      line = line ? line + " " + word : word;
    }
    lines.push(...wrap(line, width));
  }
  return lines;
}

export interface BoxOptions {
  tone?: Tone;
  kind?: "round" | "square" | "double";
  centered?: boolean;
  foot?: string;
  fill?: Tone;
}

export function box(width: number, title: string, lines: string[], opt: BoxOptions = {}) {
  const [tl, tr, bl, br, h, v] = opt.kind === "double" ? "╔╗╚╝═║" : opt.kind === "square" ? "┌┐└┘─│" : "╭╮╰╯─│";
  const border = (s: string) => fg(opt.tone ?? "border", s);
  const edge = (l: string, r: string, label: string) => {
    const middle = label ? " " + fit(label, width - 6) + " " : "";
    const remaining = Math.max(0, width - 2 - visibleWidth(middle));
    const inset = opt.centered ? Math.floor(remaining / 2) : Math.min(2, remaining);
    return border(l + h.repeat(inset)) + middle + border(h.repeat(remaining - inset) + r);
  };
  const content = lines.map((line) => border(v) + " " + pad(line, width - 4) + " " + border(v));
  const rows = [edge(tl, tr, title), ...content, edge(bl, br, opt.foot ?? "")];
  return opt.fill ? rows.map((s) => bg(opt.fill!, s.replaceAll(reset, reset + code(opt.fill!, true)))) : rows;
}

export function viewport(lines: string[], height: number, focus = 0, top = false) {
  if (height < 1) return [];
  const start = Math.max(0, Math.min(lines.length - height, focus - (top ? 0 : Math.floor(height / 2))));
  const out = lines.slice(start, start + height);
  while (out.length < height) out.push("");
  return out;
}

export function overlay(rows: string[], width: number, panel: string[], x?: number, y?: number, dim = true) {
  const result = dim ? rows.map((s) => fg("dim", plain(s))) : rows.slice();
  const panelWidth = visibleWidth(panel[0] ?? "");
  const left = Math.max(0, x ?? Math.floor((width - panelWidth) / 2));
  const top = Math.max(0, y ?? Math.floor((rows.length - panel.length) / 2));
  panel.forEach((line, index) => {
    const row = top + index;
    if (row >= rows.length) return;
    const old = result[row];
    const before = pad(sliceByColumn(old, 0, left), left);
    const after = sliceByColumn(old, left + panelWidth, width);
    result[row] = before + reset + line + reset + after;
  });
  return result;
}

export interface Frame { width?: number; height?: number; lines: string[]; cursor?: { row: number; column: number }; title?: string }
export function frame(rows: string[], width: number, height: number, colors: boolean): Frame {
  let cursor: Frame["cursor"];
  const base = code("bg", true) + code("ink");
  const lines = viewport(rows, height).map((s, row) => {
    const line = pad(s, width);
    const pos = line.indexOf(CURSOR);
    if (pos !== -1) cursor = { row, column: Math.min(width - 1, visibleWidth(line.slice(0, pos))) };
    if (!colors) return plain(line);
    const painted = line.replaceAll(CURSOR, "").replaceAll(reset, reset + base)
      .replaceAll("\x1b[49m", code("bg", true)).replaceAll("\x1b[39m", code("ink"));
    return base + painted + reset;
  });
  return { lines, cursor, width, height };
}
