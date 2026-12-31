import { clean, fg, fit, strong, wrap } from "./cells.ts";

/** Style after wrapping to keep SGR bytes out of the grapheme iterator. */
export function markdown(text: string, width: number) {
  let code = false;
  const lines: string[] = [];
  for (const raw of text.split("\n")) {
    const line = clean(raw);
    if (/^\s*```/.test(line)) {
      code = !code;
      if (line.trim().slice(3)) lines.push(fg("dim", fit(line.trim().slice(3), width)));
      continue;
    }
    const title = !code && /^#{1,6}\s/.test(line);
    const prose = title ? line.replace(/^#+\s+/, "") : line;
    for (const row of wrap(prose, width)) {
      if (code) lines.push(fg("teal", row));
      else if (title) lines.push(strong(row));
      else lines.push(row.replace(/\*\*([^*]+)\*\*|`([^`]+)`/g, (_, bold, inline) => bold ? strong(bold) : fg("teal", inline)));
    }
  }
  return lines;
}
