import { chatHtml } from "./export.ts";
import { readFileSync, statSync, writeFileSync } from "node:fs";
import { z } from "zod";
import { CliName } from "@nexus/protocol";
import type { ChatMessage } from "@nexus/storage";

// A portable transcript contains conversation text and accounting only.
// Never restore an executable tool, permission, shell action or pending request.
const sizeLimit = 16 * 1024 * 1024;
const printable = z.string().regex(/^[^\x00-\x08\x0b-\x1f\x7f-\x9f]*$/);
const count = z.number().int().nonnegative();
const message = z.object({
  question: printable, agent: printable, reply: printable, pending: z.literal(false),
  failed: z.boolean().optional(), cli: CliName.optional(), model: printable.optional(), effort: printable.optional(),
  startedAt: count.optional(), durationMs: count.optional(),
  usage: z.object({
    inputTokens: count, outputTokens: count, cacheReadTokens: count.optional(),
    cacheWriteTokens: count.optional(), costUsd: z.number().nonnegative().optional(),
  }).optional(),
});

export function exportChat(path: string, turns: ChatMessage[]) {
  if (!turns.length) throw new Error("No messages to export");
  const transcript = turns.filter(turn => !turn.question.startsWith("!!")).map(turn => message.parse(turn));
  if (!transcript.length) throw new Error("No shareable messages to export");
  if (!/\.(html|jsonl)$/i.test(path)) throw new Error("Choose a .html or .jsonl file");
  const body = /\.html$/i.test(path) ? chatHtml(transcript)
    : transcript.map(turn => JSON.stringify({ format: "nexus-chat-v1", turn })).join("\n") + "\n";
  if (Buffer.byteLength(body) > sizeLimit) throw new Error("Chat exceeds 16 MiB");
  writeFileSync(path, body, { flag: "wx", mode: 0o600 });
}

export function importChat(path: string): ChatMessage[] {
  const file = statSync(path);
  if (!file.isFile() || file.size > sizeLimit) throw new Error("Choose a JSONL file up to 16 MiB");
  const lines = readFileSync(path, "utf8").trim().split(/\r?\n/);
  const record = z.object({ format: z.literal("nexus-chat-v1"), turn: message });
  return lines.map((line, index) => {
    try {
      return record.parse(JSON.parse(line)).turn;
    } catch {
      throw new Error("Invalid NEXUS chat at line " + (index + 1));
    }
  });
}
