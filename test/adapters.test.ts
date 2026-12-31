import { expect, test, vi } from "vitest";
import { childEnv, claude, opencode, runAgent } from "@nexus/adapters";

// Shapes recorded from claude 2.1.358 and opencode 1.18.30.
test("claude: is_error wins over subtype success", () => {
  const events = claude.parse({ type: "result", subtype: "success", is_error: true, result: "API Error: 429 rate limit" });
  expect(events.at(-1)).toEqual({ type: "error", message: "API Error: 429 rate limit", rateLimited: true });
});

test("claude: quota windows are reported", () => {
  const events = claude.parse({ type: "rate_limit_event", rate_limit_info: {
    status: "allowed_warning", unifiedWindows: { five_hour: { utilization: 0.98, resetsAt: 1798671600 } } } });
  expect(events).toEqual([{ type: "quota", window: "five_hour", utilization: 0.98, resetsAt: 1798671600 }]);
});

test("opencode: only reason=stop completes; truncation fails", () => {
  const step = (reason: string) => opencode.parse({ type: "step_finish", part: { reason, tokens: { input: 1, output: 2 } } }).map((e) => e.type);
  expect(step("tool-calls")).toEqual(["usage"]);
  expect(step("stop")).toEqual(["usage", "done"]);
  expect(step("length")).toEqual(["usage", "error"]);
});

test("child env drops unrelated secrets", () => {
  const env = childEnv("opencode", { PATH: "/bin", ANTHROPIC_API_KEY: "a", AWS_SECRET_ACCESS_KEY: "b", OPENCODE_X: "c" });
  expect(Object.keys(env)).toEqual(["PATH", "OPENCODE_X"]);
});

test("claude: an empty result is rebuilt from the streamed reply", async () => {
  const lines = [
    { type: "assistant", message: { content: [{ type: "text", text: "Added the route." }] } },
    { type: "result", subtype: "success", result: "", usage: { output_tokens: 40 } },
  ].map((line) => JSON.stringify(line));
  const result = await runAgent({ ...claude, command: () => ({ cmd: "printf", args: ["%s\\n", ...lines] }) },
    { cwd: process.cwd(), prompt: "x", role: { cli: "claude" }, timeoutMs: 5000 });
  expect(result).toMatchObject({ ok: true, text: "Added the route." });
});

test("a worker cannot echo a provider credential or private thought into streamed logs or handoffs", async () => {
  const key = "opaque-value-345600abc";
  vi.stubEnv("ANTHROPIC_API_KEY", key);
  const records: unknown[] = [];
  try {
    const reply = { type: "assistant", message: { content: [
      { type: "thinking", thinking: "private scratch text", signature: "private-signature" },
      { type: "text", text: "completed with " + key },
    ] } };
    const agent = { ...claude, command: () => ({ cmd: "sh", args: ["-c",
      `echo "$ANTHROPIC_API_KEY" >&2\nprintf '%s\\n' '${JSON.stringify(reply)}' '{"type":"result","subtype":"success","result":""}'`] }) };
    const result = await runAgent(agent, { cwd: process.cwd(), prompt: "test", role: { cli: "claude" }, timeoutMs: 5000,
      onEvent: (event, raw) => records.push({ event, raw }) });
    expect(result).toMatchObject({ ok: true, text: "completed with [redacted]" });
    expect(JSON.stringify(records)).not.toMatch(/opaque-value|private scratch|private-signature/);
    expect(JSON.stringify(records)).toContain("completed with");
  } finally { vi.unstubAllEnvs(); }
});
