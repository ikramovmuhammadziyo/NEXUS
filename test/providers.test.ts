import { readFileSync } from "node:fs";
import { join } from "node:path";
import { expect, test } from "vitest";
import { acpCommand, agentEnv, agy, childEnv, claude, claudeModels, codex, effortsFor, kimi, opencode, opencodeModels, qwen, runAgent } from "@nexus/adapters";
import { planProgress } from "../packages/tui/src/widgets.ts";
import { Config } from "@nexus/protocol";

test("Antigravity counts only final usage and accepts structured replies", () => {
  const step = agy.parse({ event: "step_update", step_update: { state: "ACTIVE", step_type: "agent_response", text_delta: "x", usage: { input_tokens: 10 } } });
  expect(step).toEqual([{ type: "text", text: "x" }]);
  const final = agy.parse({ event: "result", result: { status: "SUCCESS", structured_output: { name: "test" }, usage: { input_tokens: 30, output_tokens: 8 } } });
  expect(final).toMatchObject([{ type: "usage", inputTokens: 30 }, { type: "done", text: '{"name":"test"}' }]);
  expect(agy.parse({ event: "result", result: { status: "SUCCESS", response: " " } })[0].type).toBe("error");
  expect(agy.parse({ event: "result", result: { status: "ERROR", error: "quota" } })[0]).toMatchObject({ rateLimited: true });
});

test("Antigravity quota exit 3 is recoverable even without JSON", async () => {
  const result = await runAgent({ ...agy, command: () => ({ cmd: "sh", args: ["-c", "exit 3"] }) },
    { role: { cli: "agy" }, cwd: process.cwd(), prompt: "x", timeoutMs: 2000 });
  expect(result).toMatchObject({ ok: false, rateLimited: true });
});

test("Kimi 2.x assistant and tool messages end with the session hint", () => {
  const stream = [
    { role: "meta", type: "system.version", version: "2.0.1" },
    { role: "assistant", content: "Inspecting", tool_calls: [{ function: { name: "Read" } }] },
    { role: "tool", content: "file contents" },
    { role: "assistant", content: "Done" },
    { role: "meta", type: "session.resume_hint", session_id: "session_test" },
  ];
  expect(stream.flatMap(kimi.parse).map((e) => e.type)).toEqual(["init", "text", "tool", "tool_result", "text", "done"]);
  expect(acpCommand("kimi")).toEqual({ cmd: "kimi", args: ["acp"] });
  expect(childEnv("kimi", { GEMINI_API_KEY: "secret", KIMI_X: "x" })).toEqual({ KIMI_X: "x" });
});

test("both forms of CLI limits round trip and invalid transports are rejected", () => {
  const config = Config.parse({ cliLimits: { agy: 1, kimi: { maxParallel: 3 } } });
  expect(config.cliLimits).toEqual({ agy: 1, kimi: 3 });
  expect(Config.parse(config)).toEqual(config);
  expect(Config.safeParse({ planner: { cli: "claude", transport: "acp" } }).success).toBe(false);
});

test("OpenCode 2.x errors keep their reason", () => {
  // Recorded from opencode 2.7.0 against llama-server b13843.
  const [event] = opencode.parse({ type: "error", error: { type: "provider.invalid-request", status: 400,
    message: "request (97691 tokens) exceeds the available context size (24576 tokens), try increasing it" } });
  expect(event).toMatchObject({ type: "error", message: expect.stringContaining("exceeds the available context size"), rateLimited: false });
});

test("the local-model agent leaves global plugins, MCP servers and skill catalogues behind", () => {
  const role = { cli: "opencode", model: "nexus-local/small" } as const;
  const env = agentEnv("opencode", { role, dataDir: "/data", local: { endpoint: "http://127.0.0.1:8080/v1", model: "small" } });
  expect(env.XDG_CONFIG_HOME).toBe(join("/data", "local-agent-config"));
  expect(env.OPENCODE_DISABLE_CLAUDE_CODE).toBe("true");
  const config = JSON.parse(env.OPENCODE_CONFIG_CONTENT!);
  expect(config.provider["nexus-local"].options.baseURL).toBe("http://127.0.0.1:8080/v1");
  expect(config.tools.skill).toBe(false);
  // Cloud workers keep the operator's own setup.
  expect(agentEnv("opencode", { role: { cli: "opencode" } }).OPENCODE_DISABLE_CLAUDE_CODE).toBeUndefined();
});

test("agents' own todo lists become progress events", () => {
  // claude: recorded from claude 2.1.358 (haiku) with TaskCreate/TaskUpdate.
  const steps = readFileSync(new URL("./claude.tasks.jsonl", import.meta.url), "utf8").trim().split("\n")
    .flatMap((line) => claude.parse(JSON.parse(line)));
  expect(planProgress(steps)).toEqual({ done: 3, total: 3, current: undefined });
  expect(planProgress(steps.slice(0, 4))).toEqual({ done: 0, total: 3, current: "Create a.txt" });
  // qwen 0.27.3 todo_write and the documented codex todo_list send the whole list each time.
  const todos = [{ id: "1", content: "read", status: "completed" }, { id: "2", content: "write", status: "in_progress" }];
  const fromQwen = qwen.parse({ type: "assistant", message: { content: [{ type: "tool_use", name: "todo_write", input: { todos } }] } });
  expect(planProgress(fromQwen)).toEqual({ done: 1, total: 2, current: "write" });
  const fromCodex = codex.parse({ type: "item.updated", item: { type: "todo_list", items: [{ text: "a", completed: true }, { text: "b", completed: false }] } });
  expect(planProgress(fromCodex)).toMatchObject({ done: 1, total: 2 });
  expect(planProgress([{ type: "text", text: "no list" }])).toBeUndefined();
  expect(claude.command({ cwd: "/tmp", prompt: "x", role: { cli: "claude" }, timeoutMs: 1 }).args.join(" ")).toContain("TaskCreate,TaskUpdate");
});

test("agy: flags and the real signed-out reply of agy 1.6.6", () => {
  const args = (extra = {}) => agy.command({ cwd: "/tmp", prompt: "x", role: { cli: "agy", ...extra }, timeoutMs: 90_000 }).args.join(" ");
  expect(args()).toContain("--print-timeout 90s --mode accept-edits");
  expect(args({ readOnly: true })).toContain("--mode plan");
  expect(args({ autoApprove: true })).toContain("--dangerously-skip-permissions");
  const events = agy.parse({ event: "result", result: { conversation_id: "", status: "ERROR", response: "",
    error: "authentication failed or timed out", num_turns: 0, usage: { input_tokens: 0, output_tokens: 0 }, finished_reason: "error" } });
  expect(events.at(-1)).toEqual({ type: "error", message: "authentication failed or timed out", rateLimited: false });
  expect(acpCommand("agy")).toEqual({ cmd: "agy", args: ["acp"] });
  expect(Config.safeParse({ planner: { cli: "agy", transport: "acp" } }).success).toBe(true);
});

test("each CLI is given the effort level in its own form", () => {
  const args = (adapter: typeof claude, role: Record<string, unknown>) =>
    adapter.command({ cwd: "/tmp", prompt: "x", role: { cli: adapter.cli, ...role } as any, timeoutMs: 1000 }).args.join(" ");
  expect(args(claude, { model: "claude-opus-5-5", effort: "max" })).toContain("--model claude-opus-5-5 --effort max");
  expect(args(codex, { model: "gpt-6-sol", effort: "high" })).toContain('-m gpt-6-sol -c model_reasoning_effort="high"');
  expect(args(opencode, { model: "opencode/crux-alpha-free", effort: "low" })).toContain("--model opencode/crux-alpha-free#low");
  expect(args(agy, { effort: "xhigh" })).toContain("--effort xhigh");
  for (const adapter of [claude, codex, opencode, agy]) expect(args(adapter, { model: "m" })).not.toMatch(/effort|#/);
  expect(() => Config.parse({ planner: { cli: "claude", effort: "very high" } })).toThrow();
});

test("model lists carry exact Claude versions and who takes an effort level", () => {
  const recorded = JSON.parse(readFileSync(new URL("./claude.models.json", import.meta.url), "utf8"));
  const list = claudeModels(recorded);
  expect(list.models).toContain("claude-opus-5-6");
  expect(list.models).toContain("claude-opus-5-5");
  expect(list.models).not.toContain("default");
  expect(new Set(list.models).size).toBe(list.models.length);
  expect(list.details.opus.resolves).toBe("claude-opus-5-6");
  expect(list.details.default.resolves).toMatch(/^claude-/);
  expect(effortsFor("claude", list, "claude-sonnet-5-6")).toEqual(["low", "medium", "high", "xhigh", "max"]);
  expect(effortsFor("claude", list, "claude-haiku-4-5-20251001")).toEqual([]);

  const open = opencodeModels(JSON.stringify({ data: [
    { providerID: "opencode", id: "a", variants: [{ id: "low" }, { id: "max" }], settings: { apiKey: "secret" } },
    { providerID: "opencode", id: "b", variants: [] }, { providerID: "opencode", id: "off", enabled: false },
  ] }));
  expect(open.models).toEqual(["opencode/a", "opencode/b"]);
  expect(effortsFor("opencode", open, "opencode/a")).toEqual(["low", "max"]);
  expect(effortsFor("opencode", open, "opencode/b")).toEqual([]);
  expect(effortsFor("opencode", open)).toEqual([]); // no chosen model, no variant to name
  expect(JSON.stringify(open)).not.toContain("secret");
});
