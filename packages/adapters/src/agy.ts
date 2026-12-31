import type { AgentEvent } from "@nexus/protocol";
import type { AgentAdapter } from "./index.ts";
import { toolCall } from "./tools.ts";

// https://antigravity.google/docs/cli/headless/ — result.usage is cumulative,
// so billing the individual step_update records as well would count tokens twice.
export const agy: AgentAdapter = {
  cli: "agy",
  // Flags checked against the agy 1.6.6 binary.
  command({ prompt, role, timeoutMs, jsonSchema }) {
    const args = ["-p", prompt, "--output-format", "stream-json", "--print-timeout", `${Math.ceil(timeoutMs / 1000)}s`];
    if (role.model) args.push("--model", role.model);
    if (role.effort) args.push("--effort", role.effort);
    if (jsonSchema) args.push("--json-schema", JSON.stringify(jsonSchema));
    // Print mode cannot ask, so without accept-edits a worker could not write its files.
    if (jsonSchema || role.readOnly) args.push("--mode", "plan");
    else if (role.autoApprove) args.push("--dangerously-skip-permissions");
    else args.push("--mode", "accept-edits");
    return { cmd: "agy", args };
  },
  parse(m) {
    if (m.event === "init") return [{ type: "init", sessionId: m.conversation_id }];
    if (m.event === "step_update") {
      const step = m.step_update ?? {};
      if (step.step_type === "agent_response" && step.text_delta) return [{ type: "text", text: step.text_delta }];
      if (step.step_type !== "tool") return [];
      const name = step.tool_name ?? step.tool_info?.name ?? "tool";
      const info = step.tool_info ?? {};
      const call = toolCall(step.id ?? step.step_id ?? info.id ?? name, name,
        { ...info, output: info.error?.message ?? info.output, is_error: !!info.error || step.state === "FAILED" },
        step.state === "DONE" ? "completed" : "running");
      return [{ type: "tool", name, call }];
    }
    if (m.event !== "result") return [];
    const r = m.result ?? {};
    const events: AgentEvent[] = [];
    if (r.usage) events.push({
      type: "usage", inputTokens: r.usage.input_tokens ?? 0, outputTokens: r.usage.output_tokens ?? 0,
      cacheReadTokens: r.usage.cache_read_tokens ?? 0, cacheWriteTokens: r.usage.cache_write_tokens ?? 0,
      costUsd: r.usage.cost_usd,
    });
    const text = r.structured_output != null ? JSON.stringify(r.structured_output) : r.response;
    if (r.status === "SUCCESS" && typeof text === "string" && text.trim()) events.push({ type: "done", text });
    else {
      const message = String(r.error?.message || r.error || (r.status === "SUCCESS" ? "empty Antigravity response" : r.status || "invalid result"));
      events.push({ type: "error", message, rateLimited: /\b429\b|rate.?limit|quota|usage limit/i.test(message) });
    }
    return events;
  },
};
