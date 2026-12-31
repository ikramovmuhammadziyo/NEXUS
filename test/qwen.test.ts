import { readFileSync } from "node:fs";
import { expect, test } from "vitest";
import { childEnv, qwen, runAgent } from "@nexus/adapters";
import type { AgentEvent, RoleConfig } from "@nexus/protocol";

// Fixtures recorded from qwen-code 0.27.3 (`qwen --output-format stream-json --safe-mode`),
// replayed against a local OpenAI-compatible mock because no provider was reachable.
const replay = (name: string): AgentEvent[] =>
  readFileSync(new URL(`./qwen.${name}.jsonl`, import.meta.url), "utf8")
    .trim().split("\n").map((line) => qwen.parse(JSON.parse(line))).flat();

const role: RoleConfig = { cli: "qwen" };
const request = (extra: Partial<Parameters<typeof qwen.command>[0]> = {}) =>
  qwen.command({ cwd: "/tmp", prompt: "do it", role, timeoutMs: 61_000, ...extra });

test("qwen: headless is stdin prompt + JSONL stdout, safe-mode, bounded wall clock", () => {
  const { cmd, args, stdin } = request();
  expect(cmd).toBe("qwen");
  expect(stdin).toBe("do it");
  expect(args).toContain("--output-format");
  expect(args[args.indexOf("--output-format") + 1]).toBe("stream-json");
  expect(args).toContain("--safe-mode"); // untrusted repo QWEN.md/hooks/MCP never load
  expect(args[args.indexOf("--approval-mode") + 1]).toBe("auto-edit");
  expect(request({ role: { cli: "qwen", autoApprove: true } }).args).toContain("yolo");
  expect(args[args.indexOf("--max-wall-time") + 1]).toBe("61s"); // qwen aborts itself (exit 55)
  expect(request({ role: { cli: "qwen", model: "qwen3-max" } }).args).toContain("qwen3-max");
});

test("qwen: the planner runs read-only under --json-schema", () => {
  const { args } = request({ jsonSchema: { type: "object" } });
  expect(args[args.indexOf("--approval-mode") + 1]).toBe("plan"); // no edits, no shell
  expect(JSON.parse(args[args.indexOf("--json-schema") + 1])).toEqual({ type: "object" });
});

test("qwen: a clean run streams text, then usage, then done", () => {
  const events = replay("ok");
  expect(events.map((e) => e.type)).toEqual(["text", "usage", "done"]);
  expect(events[0]).toEqual({ type: "text", text: "OK" });
  expect(events[1]).toMatchObject({ inputTokens: 12, outputTokens: 2, cacheReadTokens: 0, cacheWriteTokens: 0 });
  expect(events[2]).toEqual({ type: "done", text: "OK" });
});

test("qwen: tool use and result have the same ID", () => {
  const events = replay("tool");
  expect(events.map((e) => e.type)).toEqual(["tool", "tool", "text", "usage", "done"]);
  expect(events[0]).toMatchObject({ type: "tool", call: { id: "call_1", title: "echo hi" } });
  expect(events[1]).toMatchObject({ type: "tool", call: { id: "call_1", output: "hi" } });
  expect(events.at(-1)).toEqual({ type: "done", text: "OK" });
});

test("qwen: a truncated run reports the API error and never completes", () => {
  const events = replay("trunc");
  expect(events.some((e) => e.type === "done")).toBe(false); // retries then empty stream
  const error = events.at(-1) as Extract<AgentEvent, { type: "error" }>;
  expect(error.type).toBe("error");
  expect(error.message).toMatch(/empty response text/);
  expect(error.rateLimited).toBe(false);
});

test("qwen: provider failure yields no events — runAgent turns exit 55 into a failure", async () => {
  expect(replay("fail")).toEqual([]); // init + goal_state only: qwen aborted before any result
  const result = await runAgent({ ...qwen, command: () => ({ cmd: "sh", args: ["-c", "echo 'Run aborted: wall-clock budget exceeded' >&2; exit 55"] }) },
    { cwd: "/tmp", prompt: "x", role, timeoutMs: 5000 });
  expect(result.ok).toBe(false);
  expect(result.error).toContain("exit 55");
});

test("qwen: exit 0 with empty output is a failure (MAX_TOKENS truncation trap)", async () => {
  const result = await runAgent({ ...qwen, command: () => ({ cmd: "sh", args: ["-c", "exit 0"] }) },
    { cwd: "/tmp", prompt: "x", role, timeoutMs: 5000 });
  expect(result.ok).toBe(false);
  expect(result.error).toBe("stream ended without a completion event");
  // parse-level guard: a success result that billed nothing and said nothing
  const [, event] = qwen.parse({ type: "result", subtype: "success", is_error: false, usage: { output_tokens: 0 } });
  expect(event).toMatchObject({ type: "error", message: expect.stringContaining("empty output") });
});

test("qwen: structured schema output becomes the done text, not a tool call", () => {
  const events = replay("schema");
  expect(events.map((e) => e.type)).toEqual(["usage", "done"]);
  expect(events[1]).toEqual({ type: "done", text: JSON.stringify({ answer: "OK" }) });
});

test("qwen: quota wording in a failed result is classified as rate-limited", () => {
  const [usage, error] = qwen.parse({ type: "result", subtype: "error_during_execution", is_error: true, usage: {}, error: { message: "429 rate limit exceeded" } });
  expect(usage.type).toBe("usage");
  expect(error).toEqual({ type: "error", message: "429 rate limit exceeded", rateLimited: true });
});

test("qwen: child env keeps QWEN_/DASHSCOPE_/OPENROUTER_ credentials only", () => {
  const env = childEnv("qwen", { PATH: "/bin", QWEN_HOME: "/h", DASHSCOPE_API_KEY: "k", OPENROUTER_API_KEY: "r", SECRET: "s" });
  expect(env).toEqual({ PATH: "/bin", QWEN_HOME: "/h", DASHSCOPE_API_KEY: "k", OPENROUTER_API_KEY: "r" });
});
