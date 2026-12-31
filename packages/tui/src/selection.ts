import { spawn } from "node:child_process";
import { glyphs, plain, visibleWidth } from "./cells.ts";

/** Zero-based screen cell. */
export interface Cell { row: number; col: number }

function ordered(a: Cell, b: Cell) {
  return a.row < b.row || a.row === b.row && a.col <= b.col ? [a, b] : [b, a];
}
const span = (row: number, a: Cell, b: Cell) => [row === a.row ? a.col : 0, row === b.row ? b.col + 1 : Infinity];

/** The selected cells as text, without the indentation every line shares. */
export function selectionText(lines: string[], from: Cell, to: Cell) {
  const [a, b] = ordered(from, to);
  const rows = lines.slice(a.row, b.row + 1).map((line, index) => {
    const [start, end] = span(a.row + index, a, b);
    let col = 0, out = "";
    for (const glyph of glyphs(plain(line))) {
      const next = col + visibleWidth(glyph);
      if (next > start && col < end) out += glyph;
      col = next;
    }
    return out.trimEnd();
  });
  const indented = rows.slice(a.col ? 1 : 0).filter(Boolean);
  const shared = indented.length ? Math.min(...indented.map((s) => s.length - s.trimStart().length)) : 0;
  return rows.map((s, index) => index === 0 && a.col ? s : s.slice(shared)).join("\n").replace(/^\n+|\n+$/g, "");
}

/** Shows the selection in reverse video and keeps the colours of the rest of the line. */
export function highlight(lines: string[], from: Cell, to: Cell) {
  const [a, b] = ordered(from, to);
  return lines.map((line, row) => {
    if (row < a.row || row > b.row) return line;
    const [start, end] = span(row, a, b);
    let col = 0, on = false, out = "";
    for (const part of line.split(/(\x1b\[[0-9;]*m)/)) {
      // A colour reset inside the selection must not switch reverse video off.
      if (part.startsWith("\x1b")) { out += part + (on ? "\x1b[7m" : ""); continue; }
      for (const glyph of glyphs(part)) {
        const inside = col >= start && col < end;
        if (inside !== on) { out += inside ? "\x1b[7m" : "\x1b[27m"; on = inside; }
        out += glyph;
        col += visibleWidth(glyph);
      }
    }
    return on ? out + "\x1b[27m" : out;
  });
}

export async function copyText(text: string) {
  const tools = process.platform === "darwin" ? [["pbcopy"]] : process.platform === "win32" ? [["clip"]] : [["wl-copy"], ["xclip", "-selection", "clipboard"]];
  for (const [command, ...args] of tools) {
    const done = await new Promise<boolean>((resolve) => {
      const child = spawn(command, args, { stdio: ["pipe", "ignore", "ignore"] });
      child.once("error", () => resolve(false));
      child.once("exit", (code) => resolve(code === 0));
      child.stdin.on("error", () => {});
      child.stdin.end(text);
    });
    if (done) return;
  }
  throw new Error("No clipboard tool found (pbcopy, wl-copy, xclip or clip)");
}
