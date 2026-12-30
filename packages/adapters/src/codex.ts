import { randomUUID } from "node:crypto";
import { existsSync, unlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { AgentEvent } from "@nexus/protocol";
import type { AgentAdapter } from "./index.ts";

const RATE_LIMIT = /\b429\b|rate.?limit|quota|usage limit/i;
const failure = (message: string): AgentEvent => ({ type: "error", message, rateLimited: RATE_LIMIT.test(message) });

// `codex exec --output-schema` takes a file path, not inline JSON. One temp file
// per planner run, removed on the next write and on process exit.
let lastSchema: string | undefined;
function schemaFile(schema: object): string {
  if (lastSchema && existsSync(lastSchema)) { try { unlinkSync(lastSchema); } catch { /* raced */ } }
  lastSchema = join(tmpdir(), `nexus-codex-schema-${randomUUID()}.json`);
  writeFileSync(lastSchema, JSON.stringify(schema));
  return lastSchema;
}
process.once("exit", () => { if (lastSchema) { try { unlinkSync(lastSchema); } catch { /* gone */ } } });

export const codex: AgentAdapter = {
  cli: "codex",
  command({ prompt, role, jsonSchema }) {
    // `codex exec` is non-interactive: approval requests are rejected immediately
    // (spec 2.4), so the sandbox does the guarding and nobody is ever asked.
    // --full-auto is gone; --sandbox is its replacement (CLAUDE.md traps).
    const args = ["exec", "--json", "--color", "never", "--ephemeral", "-c", "approval_policy=never",
      "--sandbox", jsonSchema ? "read-only" : "workspace-write"];
    if (role.model) args.push("-m", role.model);
    if (jsonSchema) args.push("--output-schema", schemaFile(jsonSchema));
    return { cmd: "codex", args, stdin: prompt }; // prompt via stdin avoids shell quoting
  },
  parse(m) {
    if (m.type === "item.completed") {
      const item = m.item ?? {};
      if (item.type === "agent_message") return [{ type: "text", text: item.text ?? "" }];
      if (item.type === "command_execution" || item.type === "mcp_tool_call" || item.type === "file_change")
        return [{ type: "tool", name: item.type }];
      return []; // item-level "error" is advisory (e.g. model-metadata fallback warning)
    }
    if (m.type === "error") return [failure(String(m.message ?? "codex error"))];
    if (m.type === "turn.failed") return [failure(String(m.error?.message ?? "turn failed"))];
    if (m.type !== "turn.completed") return []; // thread.started / turn.started / item.started
    const usage = m.usage ?? {};
    return [{
      type: "usage",
      inputTokens: usage.input_tokens ?? 0,
      outputTokens: usage.output_tokens ?? 0,
      cacheReadTokens: usage.cached_input_tokens ?? 0,
      cacheWriteTokens: usage.cache_write_input_tokens ?? 0,
      // codex reports no cost on a ChatGPT account; estimates belong to `nexus usage`.
    }, { type: "done" }]; // no text: runAgent rebuilds it from the streamed agent_message chunks
  },
};
