import { existsSync, readFileSync } from "node:fs";
import { expect, test } from "vitest";
import { childEnv, codex, runAgent } from "@nexus/adapters";
import type { AgentEvent, RoleConfig } from "@nexus/protocol";

// Fixtures recorded from codex-cli 0.174.0 (`codex exec --json`), ChatGPT account.
const replay = (name: string): AgentEvent[] =>
  readFileSync(new URL(`./codex.${name}.jsonl`, import.meta.url), "utf8")
    .trim().split("\n").map((line) => codex.parse(JSON.parse(line))).flat();

const role: RoleConfig = { cli: "codex" };
const request = (extra: Partial<Parameters<typeof codex.command>[0]> = {}) =>
  codex.command({ cwd: "/tmp", prompt: "do it", role, timeoutMs: 1000, ...extra });

test("codex: exec is non-interactive — json stream, stdin prompt, workspace sandbox", () => {
  const { cmd, args, stdin } = request();
  expect(cmd).toBe("codex");
  expect(args[0]).toBe("exec");
  expect(args).toContain("--json");
  expect(args.slice(args.indexOf("--sandbox") + 1)[0]).toBe("workspace-write");
  expect(args).toContain("approval_policy=never"); // exec rejects approvals immediately otherwise
  expect(args).not.toContain("--full-auto"); // removed upstream (CLAUDE.md trap)
  expect(stdin).toBe("do it");
  expect(request({ role: { cli: "codex", model: "o4-mini" } }).args).toContain("o4-mini");
});

test("codex: planner mode writes the schema to a temp file and cleans it up", () => {
  const first = request({ jsonSchema: { type: "object" } });
  const schemaPath = first.args[first.args.indexOf("--output-schema") + 1];
  expect(existsSync(schemaPath)).toBe(true);
  expect(JSON.parse(readFileSync(schemaPath, "utf8"))).toEqual({ type: "object" });
  expect(first.args[first.args.indexOf("--sandbox") + 1]).toBe("read-only");

  const second = request({ jsonSchema: { type: "string" } });
  const nextPath = second.args[second.args.indexOf("--output-schema") + 1];
  expect(existsSync(schemaPath)).toBe(true);
  first.cleanup?.();
  expect(existsSync(schemaPath)).toBe(false);
  expect(existsSync(nextPath)).toBe(true);
  second.cleanup?.();
  expect(existsSync(nextPath)).toBe(false);
});

test("codex: a clean run streams text, then usage, then done", () => {
  const events = replay("ok");
  expect(events.map((e) => e.type)).toEqual(["text", "usage", "done"]);
  expect(events[0]).toEqual({ type: "text", text: "OK" });
  expect(events[1]).toMatchObject({ inputTokens: 22501, outputTokens: 5, cacheReadTokens: 8192 });
  expect(events[2]).toEqual({ type: "done" }); // text rebuilt from streamed chunks by runAgent
});

test("codex: command start and completion share the same id", () => {
  const events = replay("tool");
  expect(events.map((e) => e.type)).toEqual(["text", "tool", "tool", "text", "usage", "done"]);
  expect(events[1]).toMatchObject({ type: "tool", call: { id: "item_1", status: "running", kind: "Bash" } });
  expect(events[2]).toMatchObject({ type: "tool", call: { id: "item_1", status: "completed", output: "hi\n" } });
  expect(events.at(-1)).toEqual({ type: "done" });
});

test("codex: exit 1 surfaces the turn.failed message and never completes", () => {
  const events = replay("fail");
  expect(events.some((e) => e.type === "done")).toBe(false);
  const errors = events.filter((e): e is Extract<AgentEvent, { type: "error" }> => e.type === "error");
  expect(errors.at(-1)?.message).toMatch(/not supported/);
  expect(errors.at(-1)?.rateLimited).toBe(false);
});

test("codex: quota wording in a failed turn is classified as rate-limited", () => {
  const [event] = codex.parse({ type: "turn.failed", error: { message: "429 rate limit exceeded" } });
  expect(event).toEqual({ type: "error", message: "429 rate limit exceeded", rateLimited: true });
});

test("codex: child env keeps OPENAI_/CODEX_ credentials only", () => {
  const env = childEnv("codex", { PATH: "/bin", OPENAI_API_KEY: "k", CODEX_HOME: "/h", SECRET: "s" });
  expect(env).toEqual({ PATH: "/bin", OPENAI_API_KEY: "k", CODEX_HOME: "/h" });
});

test("codex: separate messages do not run together in the handoff text", async () => {
  const lines = ["Checking.", "Created hello.txt."].map((text) =>
    JSON.stringify({ type: "item.completed", item: { type: "agent_message", text } }));
  lines.push(JSON.stringify({ type: "turn.completed", usage: {} }));
  const result = await runAgent({ ...codex, command: () => ({ cmd: "printf", args: ["%s\\n", ...lines] }) },
    { cwd: process.cwd(), prompt: "x", role, timeoutMs: 5000 });
  expect(result.text).toBe("Checking.\nCreated hello.txt.");
});
