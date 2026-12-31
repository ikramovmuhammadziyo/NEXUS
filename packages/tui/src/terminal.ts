import { emitKeypressEvents, type Key } from "node:readline";
import { PassThrough } from "node:stream";
import type { Frame } from "./cells.ts";

export const enterScreen = "\x1b[?1049h\x1b[?25l\x1b[?7l\x1b[?2004h\x1b[2J\x1b[H";
export const leaveScreen = "\x1b[0m\x1b[?2004l\x1b[?7h\x1b[?25h\x1b[?1049l";
const move = (row: number, column: number) => `\x1b[${row + 1};${column + 1}H`;

export function differential(frame: Frame, previous?: Frame, sync = true) {
  const changes: string[] = [];
  if (!previous) changes.push("\x1b[2J");
  for (let i = 0; i < frame.lines.length; i++) {
    if (previous?.lines[i] !== frame.lines[i]) changes.push(move(i, 0) + "\x1b[2K" + frame.lines[i]);
  }
  const before = previous?.cursor, after = frame.cursor;
  if (!changes.length && before?.row === after?.row && before?.column === after?.column) return "";
  const cursor = after ? move(after.row, after.column) + "\x1b[?25h" : "";
  const body = "\x1b[?25l" + changes.join("") + cursor;
  return sync ? "\x1b[?2026h" + body + "\x1b[?2026l" : body;
}

export interface Press extends Key { text?: string; paste?: boolean }

export function terminal(draw: (width: number, height: number) => Frame, press: (key: Press) => void,
  stop: (cause?: Error) => void) {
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
      const change = differential(frame, previous, sync);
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
  const resize = () => { previous = undefined; request(); };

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
  const data = (chunk: Buffer) => { decoder.write(chunk); };
  const terminate = () => stop();
  const interrupt = () => press({ name: "c", ctrl: true });
  const suspend = () => {
    if (suspended) return;
    suspended = true;
    clearTimeout(timer);
    timer = undefined;
    input.off("data", data);
    input.pause();
    if (input.isTTY) input.setRawMode(!!wasRaw);
    if (output.writable) output.write(leaveScreen);
  };
  const resume = () => {
    if (!suspended || disposed) return;
    suspended = false;
    input.setRawMode(true);
    input.on("data", data);
    input.resume();
    output.write(enterScreen);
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
