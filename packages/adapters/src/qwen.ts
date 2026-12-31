import type { AgentEvent } from "@nexus/protocol";
import type { AgentAdapter } from "./index.ts";
import { toolCall } from "./tools.ts";
import { mcpConfigFile } from "./mcp.ts";
import { runMcp } from "./proc.ts";

const RATE_LIMIT = /\b429\b|rate.?limit|quota|usage limit/i;
const failure = (message: string): AgentEvent => ({ type: "error", message, rateLimited: RATE_LIMIT.test(message) });

export const qwen: AgentAdapter = {
  cli: "qwen",
  command(request) {
    const { prompt, role, jsonSchema, timeoutMs, auto } = request;
    // Headless (spec 2.4): JSONL on stdout, prompt on stdin — `-p` is deprecated upstream.
    // --safe-mode ignores untrusted repo QWEN.md, hooks, extensions and MCP servers.
    // Broader shell approvals must be an explicit operator choice.
    const args = ["--output-format", "stream-json", "--safe-mode",
      "--approval-mode", jsonSchema || role.readOnly ? "plan" : role.autoApprove ? "yolo" : auto ? "auto" : "auto-edit"];
    if (role.model) args.push("--model", role.model);
    if (role.maxTurns) args.push("--max-session-turns", String(role.maxTurns));
    if (role.maxToolCalls) args.push("--max-tool-calls", String(role.maxToolCalls));
    if (jsonSchema) args.push("--json-schema", JSON.stringify(jsonSchema));
    // Self-imposed wall budget: qwen aborts itself (exit 55) instead of needing a kill.
    args.push("--max-wall-time", `${Math.max(1, Math.ceil(timeoutMs / 1000))}s`);
    // Safe mode drops configured servers but keeps the ones passed here.
    const servers = jsonSchema ? [] : runMcp("qwen", request);
    const file = servers.length ? mcpConfigFile(servers) : undefined;
    if (file) args.push("--mcp-config", file.path, "--allowed-tools", servers.map((s) => "mcp__" + s.name).join(","));
    return { cmd: "qwen", args, stdin: prompt, cleanup: file?.remove };
  },
  parse(m) {
    if (m.type === "assistant") {
      const events = (m.message?.content ?? []).flatMap((block: any): AgentEvent[] =>
        block.type === "text" ? [{ type: "text", text: block.text }]
          : block.type === "thinking" || block.type === "redacted_thinking" ? [{ type: "thinking", text: "" }]
          : block.type === "tool_use" && block.name === "todo_write" ? [{ type: "plan", replace: true,
            steps: (block.input?.todos ?? []).map((t: any, i: number) => ({ id: String(t.id ?? i), title: t.content, status: t.status })) }]
          : block.type === "tool_use" && block.name !== "structured_output" ? [{ type: "tool", name: block.name, call: toolCall(block.id, block.name, block, "running") }]
          : []); // structured_output is qwen's synthetic schema tool, not a real action
      // Defensive: truncation normally surfaces as a failed result (issue #15328 lineage).
      if (/max_tokens|length/i.test(m.message?.stop_reason ?? ""))
        events.push(failure("output truncated (max tokens)"));
      return events;
    }
    if (m.type === "user" && Array.isArray(m.message?.content))
      return m.message.content.filter((b: any) => b.type === "tool_result" && b.content !== "Structured output accepted.").map((b: any) =>
        ({ type: "tool", name: "Tool", call: toolCall(b.tool_use_id, "Tool", b, "completed") }));
    if (m.type !== "result") return [];
    const usage: AgentEvent = {
      type: "usage",
      inputTokens: m.usage?.input_tokens ?? 0,
      outputTokens: m.usage?.output_tokens ?? 0,
      cacheReadTokens: m.usage?.cache_read_input_tokens ?? 0,
      cacheWriteTokens: 0, // qwen reports no cache-write split
    };
    if (m.is_error || (m.subtype && m.subtype !== "success"))
      return [usage, failure(String(m.error?.message ?? m.subtype))];
    // Exit 0 with no result and no billed output = truncated-to-nothing run (spec trap).
    
    if (!m.result && m.structured_result === undefined && (m.usage?.output_tokens ?? 0) === 0)
      return [usage, failure("empty output (possible MAX_TOKENS truncation)")];
    const text = m.structured_result !== undefined ? JSON.stringify(m.structured_result) : m.result || undefined;
    return [usage, { type: "done", text }];
  },
};
