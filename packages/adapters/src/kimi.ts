import type { AgentEvent } from "@nexus/protocol";
import type { AgentAdapter } from "./index.ts";

// Kimi Code 2.x print mode has its own auto-review policy. It rejects --plan,
// --auto and --yolo with -p. A trailing resume_hint identifies the finished turn.
export const kimi: AgentAdapter = {
  cli: "kimi",
  command({ prompt, role }) {
    const args = ["-p", "--stdin", "--output-format", "stream-json"];
    if (role.model) args.push("--model", role.model);
    return { cmd: "kimi", args, stdin: prompt };
  },
  parse(m) {
    if (m.role === "meta" && m.type === "system.version") return [{ type: "init" }];
    if (m.role === "meta" && m.type === "session.resume_hint") return [{ type: "done" }];
    if (m.role === "tool") return [{ type: "tool_result", name: m.name ?? m.tool_call_id ?? "tool", text: String(m.content ?? "") }];
    if (m.type === "error" || m.role === "error") {
      const message = String(m.error?.message ?? m.error_message ?? m.message ?? m.content ?? "Kimi error");
      return [{ type: "error", message, rateLimited: /\b429\b|rate.?limit|quota|usage limit/i.test(message) }];
    }
    if (m.role !== "assistant") return [];
    const events: AgentEvent[] = [];
    if (typeof m.content === "string" && m.content) events.push({ type: "text", text: m.content });
    for (const call of m.tool_calls ?? []) events.push({ type: "tool", name: call.function?.name ?? "tool" });
    return events;
  },
};
