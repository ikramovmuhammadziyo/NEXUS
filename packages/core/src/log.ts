import { appendFileSync, closeSync, existsSync, fstatSync, mkdirSync, openSync, readSync } from "node:fs";
import { join } from "node:path";
import type { AgentEvent, LogEntry } from "@nexus/protocol";
import { redact } from "@nexus/storage";

export function runLog(logDir: string, runId: string) {
  const folder = join(logDir, runId);
  mkdirSync(folder, { recursive: true, mode: 0o700 });
  const pending = new Map<string, string>();
  let error: Error | undefined;
  const flush = () => {
    for (const [id, data] of pending) {
      try { appendFileSync(join(folder, `${id}.jsonl`), data, { mode: 0o600 }); }
      catch (e) { error = e as Error; }
    }
    pending.clear();
  };
  const timer = setInterval(flush, 150);
  timer.unref();
  return {
    append(id: string, event: AgentEvent, raw: string): LogEntry {
      if (error) throw error;
      const cleaned = JSON.parse(JSON.stringify(event, (_, v) => typeof v === "string" ? redact(v) : v));
      const entry = { ts: Date.now(), event: cleaned, raw: redact(raw) };
      const data = (pending.get(id) ?? "") + JSON.stringify(entry) + "\n";
      pending.set(id, data);
      if (data.length > 256_000) flush();
      return entry;
    },
    close() {
      clearInterval(timer);
      flush();
      if (error) throw error;
    },
  };
}

export function readLog(logDir: string, runId: string, id: string, count = 2000): LogEntry[] {
  if (![runId, id].every((name) => /^[a-zA-Z0-9_-]+$/.test(name))) throw new Error("Invalid log path");
  const file = join(logDir, runId, `${id}.jsonl`);
  if (!existsSync(file)) return [];
  const fd = openSync(file, "r");
  try {
    const { size } = fstatSync(fd);
    const buffer = Buffer.alloc(Math.min(size, 4 * 1024 * 1024));
    readSync(fd, buffer, 0, buffer.length, size - buffer.length);
    const lines = buffer.toString().split("\n").filter(Boolean);
    if (size > buffer.length) lines.shift();
    return lines.slice(-count).flatMap((line) => {
      try {
        const row = JSON.parse(line);
        if (row.ts && row.event?.type) return [row as LogEntry];
      } catch { /* legacy plain record */ }
      return [{ ts: 0, raw: redact(line), event: { type: "text", text: redact(line) } } as LogEntry];
    });
  } finally { closeSync(fd); }
}
