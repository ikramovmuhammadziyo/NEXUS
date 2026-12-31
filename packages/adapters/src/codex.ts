import { randomUUID } from "node:crypto";
import { unlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { AgentEvent } from "@nexus/protocol";
import type { AgentAdapter } from "./index.ts";
import { toolCall } from "./tools.ts";
import { codexMcp } from "./mcp.ts";
import { runMcp } from "./proc.ts";

const RATE_LIMIT = /\b429\b|rate.?limit|quota|usage limit/i;
const failure = (message: string): AgentEvent => ({ type: "error", message, rateLimited: RATE_LIMIT.test(message) });

// `codex exec --output-schema` takes a file path, not inline JSON. One temp file
// per planner run. Concurrent planners must not remove one another's files.
const schemas = new Set<string>();
function schemaFile(schema: object): string {
  const path = join(tmpdir(), `nexus-codex-schema-${randomUUID()}.json`);
  writeFileSync(path, JSON.stringify(schema), { mode: 0o600, flag: "wx" });
  schemas.add(path);
  return path;
}
function removeSchema(path: string) {
  if (!schemas.delete(path)) return;
  try { unlinkSync(path); } catch { /* already removed */ }
}
process.once("exit", () => { for (const path of schemas) removeSchema(path); });

export const codex: AgentAdapter = {
  cli: "codex",
  command(request) {
    const { prompt, role, jsonSchema, autoCompact } = request;
    // `codex exec` is non-interactive: approval requests are rejected immediately
    // (spec 2.4), so the sandbox does the guarding and nobody is ever asked.
    // --full-auto is gone; --sandbox is its replacement (CLAUDE.md traps).
    const args = ["exec", "--json", "--color", "never", "--ephemeral", "-c", "approval_policy=never",
      "--sandbox", jsonSchema || role.readOnly ? "read-only" : "workspace-write"];
    if (role.model) args.push("-m", role.model);
    if (role.effort) args.push("-c", `model_reasoning_effort="${role.effort}"`);
    if (typeof autoCompact === "number") args.push("-c", `model_auto_compact_token_limit=${autoCompact}`);
    if (!jsonSchema) args.push(...codexMcp(runMcp("codex", request)).args);
    const path = jsonSchema && schemaFile(jsonSchema);
    if (path) args.push("--output-schema", path);
    return { cmd: "codex", args, stdin: prompt, cleanup: path ? () => removeSchema(path) : undefined };
  },
  parse(m) {
    // TodoListItem of the codex exec event stream; codex 0.180 did not offer the plan tool headless.
    if (m.item?.type === "todo_list" && /^item\.(started|updated|completed)$/.test(m.type))
      return [{ type: "plan", replace: true, steps: (m.item.items ?? []).map((t: any, i: number) =>
        ({ id: String(i), title: t.text, status: t.completed ? "completed" : "pending" })) }];
    if (/^item\.(started|updated|completed)$/.test(m.type) && m.item &&
      ["command_execution", "file_change", "mcp_tool_call"].includes(m.item.type)) {
      const item = m.item;
      const call = toolCall(String(item.id ?? ""), item.tool ?? "Tool", item,
        m.type === "item.completed" || item.status === "completed" ? "completed" : "running");
      return [{ type: "tool", name: call.kind, call }];
    }
    if (m.type === "item.completed") {
      const item = m.item ?? {};
      if (item.type === "reasoning") return [{ type: "thinking", text: "" }];
      if (item.type === "agent_message") return [{ type: "text", text: item.text ?? "" }];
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
