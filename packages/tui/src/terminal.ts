import { emitKeypressEvents, type Key } from "node:readline";
import { PassThrough } from "node:stream";
import type { Frame } from "./cells.ts";

const enableMouse = "\x1b[?1000h\x1b[?1006h";
const disableMouse = "\x1b[?1006l\x1b[?1000l";
export const enterScreen = (mouse = false) => "\x1b[?25l\x1b[?7l\x1b[?2004h" + (mouse ? enableMouse : "") + "\r";
export const leaveScreen = (mouse = false) => "\x1b[?2026l\x1b[0m" + (mouse ? disableMouse : "") + "\x1b[?2004l\x1b[?7h\x1b[?25h\r\n";

export function restoreTerminal(input: Pick<NodeJS.ReadStream,"isTTY"|"setRawMode">, raw: boolean,
  write: (bytes: string) => void, mouse: boolean) {
  try { if (input.isTTY) input.setRawMode(raw); }
  finally { write(leaveScreen(mouse)); }
}

/** Logical rows grow downwards. Only LF at the bottom pushes a row into native history. */
export function differential(frame: Frame, previous?: Frame, sync = true, height = frame.lines.length) {
  const old = previous?.lines ?? [];
  const lines = frame.lines;
  let row = previous?.cursor?.row ?? Math.max(0, old.length - 1);
  const changes: string[] = [];
  const move = (to: number) => {
    const diff = to - row;
    row = to;
    return "\r" + (diff < 0 ? `\x1b[${-diff}A` : diff > 0 ? "\n".repeat(diff) : "");
  };
  const top = Math.max(0, old.length - height);
  // A collapse, resize or screen change can invalidate content already in scrollback.
  // Repaint just the visible region instead of trying to move above the viewport.
  const start = Math.max(0, lines.length - height);
  const rebuild = start < top || !!previous && (previous.width !== frame.width || previous.height !== frame.height);
  if (rebuild) {
    changes.push("\r\x1b[" + Math.max(1, height - 1) + "A");
    row = start;
  }
  for (let i = rebuild ? start : top; i < Math.max(lines.length, rebuild ? 0 : old.length); i++) {
    if (rebuild || old[i] !== lines[i]) changes.push(move(i) + "\x1b[2K" + (lines[i] ?? ""));
  }
  const before = previous?.cursor, after = frame.cursor;
  if (!changes.length && before?.row === after?.row && before?.column === after?.column) return "";
  const cursor = move(after?.row ?? Math.max(0, lines.length - 1)) +
    (after ? (after.column ? `\x1b[${after.column}C` : "") + "\x1b[?25h" : "");
  const body = "\x1b[?25l" + changes.join("") + cursor;
  return sync ? "\x1b[?2026h" + body + "\x1b[?2026l" : body;
}

export interface Press extends Key { text?: string; paste?: boolean; wheel?: number; clickRow?: number }

/** Separate SGR and legacy mouse packets before readline treats them as keyboard shortcuts. */
export function mouseInput(write: (bytes: Buffer) => void, wheel: (delta: number) => void, click?: (row: number) => void) {
  let down: string | undefined;
  let held = "", pasting = false;
  let timeout: NodeJS.Timeout | undefined;
  function reset() { clearTimeout(timeout); held = ""; pasting = false; down = undefined; }
  function feed(bytes: Buffer) {
    clearTimeout(timeout);
    // A one-to-one byte mapping keeps split UTF-8 characters intact for readline.
    const data = held + bytes.toString("latin1");
    held = "";
    let pos = 0;
    for (;;) {
      const esc = data.indexOf("\x1b", pos);
      if (esc < 0) { if (data.length > pos) write(Buffer.from(data.slice(pos), "latin1")); return; }
      if (esc > pos) write(Buffer.from(data.slice(pos, esc), "latin1"));
      const s = data.slice(esc);
      const bracket = pasting ? "\x1b[201~" : "\x1b[200~";
      if (s.startsWith(bracket)) {
        pasting = !pasting;
        write(Buffer.from(bracket));
        pos = esc + bracket.length;
        continue;
      }
      const sgr = !pasting && /^\x1b\[<(\d+);(\d+);(\d+)([Mm])/.exec(s);
      const legacy = !pasting && s.startsWith("\x1b[M") && s.length >= 6;
      if (sgr || legacy) {
        const button = (sgr ? Number(sgr[1]) : s.charCodeAt(3) - 32) & ~28;
        if (sgr && sgr[1] === "0" && sgr[4] === "M") down = sgr[2] + "," + sgr[3];
        else {
          const match = sgr && sgr[1] === "0" && sgr[4] === "m" && down === sgr[2] + "," + sgr[3];
          down = undefined;
          if (match && sgr) click?.(Number(sgr[3]));
          if ((!sgr || sgr[4] === "M") && (button === 64 || button === 65)) wheel(button === 64 ? -3 : 3);
        }
        pos = esc + (sgr ? sgr[0].length : 6);
        continue;
      }
      if (bracket.startsWith(s) || (!pasting && (s.length < 6 && s.startsWith("\x1b[M") || /^\x1b\[<[\d;]{0,24}$/.test(s)))) {
        held = s;
        timeout = setTimeout(() => { const pending = held; held = ""; write(Buffer.from(pending, "latin1")); }, 40);
        return;
      }
      write(Buffer.from([27]));
      pos = esc + 1;
    }
  }
  return { feed, reset };
}

export function terminal(draw: (width: number, height: number) => Frame, press: (key: Press) => void,
  stop: (cause?: Error) => void, mouseEnabled = false) {
  const input = process.stdin, output = process.stdout;
  const wasRaw = input.isRaw;
  let previous: Frame | undefined;
  let timer: NodeJS.Timeout | undefined;
  let suspended = true, disposed = false, blocked = false;
  const sync = process.env.NEXUS_NO_SYNC_OUTPUT !== "1";
  const trueColor = /truecolor|24bit/i.test(process.env.COLORTERM ?? "") || !/256color/.test(process.env.TERM ?? "");
  const palette = (s: string) => trueColor ? s :
    s.replace(/\x1b\[(38|48);2;(\d+);(\d+);(\d+)m/g, (_, kind, r, g, b) => {
      const index = [r, g, b].reduce((value, c) => value * 6 + Math.round(Number(c) / 51), 0);
      const gray = Math.max(0, Math.min(23, Math.round((Number(r) - 8) / 10)));
      const code = Math.max(+r, +g, +b) - Math.min(+r, +g, +b) < 22 ? 232 + gray : 16 + index;
      return `\x1b[${kind};5;${code}m`;
    });
  const flush = () => {
    timer = undefined;
    if (suspended || disposed || blocked) return;
    try {
      const frame = draw(output.columns || 80, output.rows || 24);
      const change = differential(frame, previous, sync, output.rows || 24);
      previous = frame;
      if (change && !output.write(palette(change))) {
        blocked = true;
        output.once("drain", drained);
      }
    } catch (error) { stop(error as Error); }
  };
  const request = () => {
    if (!suspended && !timer && !blocked && !disposed) timer = setTimeout(flush, 20);
  };
  const drained = () => { blocked = false; request(); };
  const resize = () => { mouse.reset(); request(); };

  const decoder = new PassThrough();
  // Node waits 500 ms after Esc by default; a key typed in that window would be read as Alt+key.
  emitKeypressEvents(decoder, { escapeCodeTimeout: 50 } as any);
  let paste: string | undefined;
  decoder.on("keypress", (text: string | undefined, key: Key) => {
    try {
      if (key.name === "paste-start") { paste = ""; return; }
      if (key.name === "paste-end") {
        const value = paste;
        paste = undefined;
        if (value) press({ paste: true, text: value });
      } else if (paste !== undefined) {
        if (paste.length < 200_000) paste += key.sequence ?? text ?? "";
      } else if (!suspended && !disposed) press({ ...key, text });
    } catch (error) { stop(error as Error); }
  });
  const mouse = mouseInput((bytes) => decoder.write(bytes), (wheel) => press({ wheel }), (clickRow) => press({ clickRow }));
  const data = (chunk: Buffer) => { try { mouse.feed(chunk); } catch (error) { stop(error as Error); } };
  const terminate = () => stop();
  const interrupt = () => press({ name: "c", ctrl: true });
  const suspend = () => {
    if (suspended) return;
    suspended = true;
    clearTimeout(timer);
    timer = undefined;
    input.off("data", data);
    mouse.reset();
    input.pause();
    restoreTerminal(input, !!wasRaw, (bytes) => { if (output.writable) output.write(bytes); }, mouseEnabled);
  };
  const resume = () => {
    if (!suspended || disposed) return;
    suspended = false;
    if (input.isTTY) input.setRawMode(true);
    input.on("data", data);
    input.resume();
    output.write(enterScreen(mouseEnabled));
    previous = undefined;
    flush();
  };
  /** Gives the terminal to another program; a Ctrl+C typed there is meant for it, not for NEXUS. */
  const lend = async (run: () => Promise<void>) => {
    const ignore = () => {};
    process.off("SIGINT", interrupt);
    process.on("SIGINT", ignore);
    suspend();
    try { await run(); }
    finally {
      process.off("SIGINT", ignore);
      if (!disposed) { process.on("SIGINT", interrupt); resume(); }
    }
  };
  const dispose = () => {
    if (disposed) return;
    disposed = true;
    suspend();
    decoder.destroy();
    input.off("end", terminate);
    output.off("resize", resize);
    output.off("drain", drained);
    process.off("SIGINT", interrupt);
    process.off("SIGTERM", terminate);
    process.off("SIGHUP", terminate);
    process.off("exit", suspend);
    process.off("uncaughtExceptionMonitor", suspend);
  };
  input.on("end", terminate);
  output.on("resize", resize);
  process.on("SIGINT", interrupt);
  process.on("SIGTERM", terminate);
  process.on("SIGHUP", terminate);
  process.on("exit", suspend);
  process.on("uncaughtExceptionMonitor", suspend);
  return { request, suspend, resume, lend, dispose };
}
