import { clean, fg, plain, rule, spaces, strong, visibleWidth, wrap, wrapWords } from "./cells.ts";

/** Inline markdown styling. Width does not change because styling is SGR-only. */
function inline(text: string) {
  return text.split(/(`+[^`]*`+)/g).map((piece, index) => {
    if (index % 2 === 1) return fg("teal", piece.replace(/^`+|`+$/g, ""));
    return piece
      .replace(/!\[([^\]]*)\]\(([^)]+)\)/g, (_, alt, url) => fg("teal", alt || url))
      .replace(/\[([^\]]+)\]\(([^)]+)\)/g, (_, label) => fg("teal", label))
      .replace(/~~(.+?)~~/g, (_, body) => "\x1b[9m" + body + "\x1b[29m")
      .replace(/\*\*([^*]+)\*\*|__([^_]+)__/g, (_, a, b) => strong(a ?? b))
      .replace(/(^|[^\w*])\*([^*\s][^*]*?)\*(?=[^\w*]|$)/g, (_, before, body) => before + "\x1b[3m" + body + "\x1b[23m")
      .replace(/(^|[^\w_])_([^_\s][^_]*?)_(?=[^\w_]|$)/g, (_, before, body) => before + "\x1b[3m" + body + "\x1b[23m");
  }).join("");
}

const separator = (line: string) => /^\s*\|?\s*:?-{2,}/.test(line) && /^[\s|:-]+$/.test(line) && line.includes("-");
const tableCells = (line: string) => {
  let text = line.trim();
  if (text.startsWith("|")) text = text.slice(1);
  if (text.endsWith("|")) text = text.slice(0, -1);
  return text.split("|").map((cell) => cell.trim());
};

function renderTable(lines: string[], width: number) {
  const rows = lines.map(tableCells);
  const styled = rows.map((row) => row.map((cell) => inline(cell)));
  const columns = Math.max(...rows.map((row) => row.length));
  const widths = Array.from({ length: columns }, (_, i) =>
    Math.max(1, ...styled.map((row) => visibleWidth(plain(row[i] ?? "")))));
  const natural = widths.reduce((sum, n) => sum + n, 0) + 3 * (columns - 1);
  const out: string[] = [];
  if (natural > width) {
    for (const [i, row] of rows.entries()) {
      for (const part of wrapWords(row.join("  │  "), Math.max(4, width))) out.push(inline(part));
      if (i === 0) out.push(rule(Math.max(4, width)));
    }
    return out;
  }
  for (const [i, row] of styled.entries()) {
    const cells = widths.map((size, c) => {
      const cell = row[c] ?? "";
      return cell + spaces(Math.max(0, size - visibleWidth(plain(cell))));
    });
    out.push(cells.join(fg("dim", " │ ")));
    if (i === 0) out.push(widths.map((size) => "─".repeat(size)).join(fg("dim", "─┼─")));
  }
  return out;
}

/** Render assistant markdown to lines that fit `width` (ANSI styling included). */
export function markdown(text: string, width: number) {
  const lines: string[] = [];
  const source = text.replace(/\r\n?/g, "\n").split("\n");
  let code = false;
  const separate = () => { if (lines.length && lines.at(-1) !== "") lines.push(""); };
  for (let i = 0; i < source.length; i++) {
    const raw = clean(source[i]);
    const line = raw.replace(/\t/g, "  ");
    const trimmed = line.trim();
    if (/^(?:```|~~~)/.test(trimmed)) {
      if (!code) {
        code = true;
        const label = trimmed.slice(3).trim() || "code";
        lines.push(fg("dim", "┌─ ") + fg("muted", label));
      } else {
        code = false;
        lines.push(fg("dim", "└─"));
      }
      continue;
    }
    if (code) {
      for (const row of wrap(line, Math.max(4, width - 2))) lines.push(fg("teal", "│ ") + fg("teal", row));
      continue;
    }
    if (!trimmed) { lines.push(""); continue; }

    // A pipe table: header row followed by a |---|---| separator.
    if (trimmed.includes("|") && i + 1 < source.length && separator(source[i + 1])) {
      separate();
      const rows = [raw, source[i + 1]];
      i += 2;
      while (i < source.length && source[i].includes("|") && source[i].trim()) { rows.push(source[i]); i++; }
      i--;
      lines.push(...renderTable(rows.filter((row, index) => index !== 1 || !separator(row)), width));
      continue;
    }

    const heading = trimmed.match(/^(#{1,6})\s+(.*?)\s*#*$/);
    if (heading) {
      separate();
      const tone = heading[1].length <= 2 ? "teal" : "bright";
      for (const row of wrapWords(heading[2], Math.max(4, width))) lines.push(strong(fg(tone, inline(row))));
      continue;
    }
    if (/^([-*_])(\s*\1){2,}$/.test(trimmed)) { separate(); lines.push(rule(Math.max(4, width))); continue; }

    const quote = line.match(/^\s*>\s?(.*)$/);
    if (quote) {
      for (const row of wrapWords(quote[1], Math.max(4, width - 2))) lines.push(fg("teal", "│ ") + inline(row));
      continue;
    }

    const list = line.match(/^(\s*)([-*+]|\d+[.)])\s+(.*)$/);
    if (list) {
      const indent = list[1].length;
      const ordered = /\d/.test(list[2]);
      let body = list[3];
      let badge = "";
      let badgeTone: "green" | "dim" = "dim";
      const task = body.match(/^\[([ xX])\]\s+(.*)$/);
      if (task) {
        const done = task[1].trim().length > 0;
        badge = done ? "☑ " : "☐ ";
        badgeTone = done ? "green" : "dim";
        body = task[2];
      }
      const lead = spaces(indent) + (ordered ? list[2] : "•") + " ";
      const prefix = fg("muted", spaces(indent) + (ordered ? list[2] : "•") + " ") + (badge ? fg(badgeTone, badge) : "");
      const avail = Math.max(4, width - visibleWidth(lead) - visibleWidth(badge));
      const rows = wrapWords(body, avail);
      for (const [n, row] of rows.entries()) {
        lines.push((n === 0 ? prefix : spaces(visibleWidth(lead) + visibleWidth(badge))) + inline(row));
      }
      continue;
    }

    for (const row of wrapWords(line, Math.max(4, width))) lines.push(inline(row));
  }
  return lines;
}
