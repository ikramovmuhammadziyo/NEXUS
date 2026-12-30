import type { AgentEvent } from "@nexus/protocol";
import type { AgentAdapter } from "./index.ts";

const RATE_LIMIT = /\b429\b|rate.?limit|quota|usage limit/i;
const failure = (message: string): AgentEvent => ({ type: "error", message, rateLimited: RATE_LIMIT.test(message) });

export const qwen: AgentAdapter = {
  cli: "qwen",
  command({ prompt, role, jsonSchema, timeoutMs }) {
    // Headless (spec 2.4): JSONL on stdout, prompt on stdin — `-p` is deprecated upstream.
    // --safe-mode ignores untrusted repo QWEN.md, hooks, extensions and MCP servers.
    // yolo: workers run unattended inside their worktree (the git boundary gate still
    // quarantines out-of-bounds diffs); plan: the planner is read-only, no edits or shell.
    const args = ["--output-format", "stream-json", "--safe-mode",
      "--approval-mode", jsonSchema ? "plan" : "yolo"];
    if (role.model) args.push("--model", role.model);
    if (jsonSchema) args.push("--json-schema", JSON.stringify(jsonSchema));
    // Self-imposed wall budget: qwen aborts itself (exit 55) instead of needing a kill.
    args.push("--max-wall-time", `${Math.max(1, Math.ceil(timeoutMs / 1000))}s`);
    return { cmd: "qwen", args, stdin: prompt };
  },
  parse(m) {
    if (m.type === "assistant") {
      const events = (m.message?.content ?? []).flatMap((block: any): AgentEvent[] =>
        block.type === "text" ? [{ type: "text", text: block.text }]
          : block.type === "tool_use" && block.name !== "structured_output" ? [{ type: "tool", name: block.name }]
          : []); // structured_output is qwen's synthetic schema tool, not a real action
      // Defensive: truncation normally surfaces as a failed result (issue #15328 lineage).
      if (/max_tokens|length/i.test(m.message?.stop_reason ?? ""))
        events.push(failure("output truncated (max tokens)"));
      return events;
    }
    if (m.type !== "result") return []; // system/init, system/retry, stream_event, user/tool_result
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
