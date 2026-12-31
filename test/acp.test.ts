import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { delimiter, join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterAll, beforeAll, expect, test } from "vitest";
import { runAcpAgent, type AcpRequest } from "@nexus/adapters";

// A fake `opencode` on PATH runs the mock agent.
const bin = mkdtempSync(join(tmpdir(), "nexus-acp-"));
const path = process.env.PATH;
beforeAll(() => {
  const mock = fileURLToPath(new URL("./acp.mock-agent.mjs", import.meta.url));
  writeFileSync(join(bin, "opencode"), `#!/bin/sh\nexec "${process.execPath}" "${mock}"\n`, { mode: 0o755 });
  process.env.PATH = bin + delimiter + path;
});
afterAll(() => {
  process.env.PATH = path;
  delete process.env.OPENCODE_MOCK_MODE;
  rmSync(bin, { recursive: true, force: true });
});

const run = (mode: string, extra: Partial<AcpRequest> = {}) => {
  process.env.OPENCODE_MOCK_MODE = mode;
  return runAcpAgent({ cwd: bin, prompt: "ping", role: { cli: "opencode" }, timeoutMs: 5000, ...extra });
};

test("completes a turn", async () => {
  expect(await run("normal")).toMatchObject({ ok: true, text: "pong" });
});

test("ACP events and replies conceal private thoughts and credentials", async () => {
  const previous = process.env.OPENCODE_API_KEY;
  process.env.OPENCODE_API_KEY = "opaque-value-012345678";
  try {
    const events: unknown[] = [];
    const result = await run("sensitive", { onEvent: (event, raw) => events.push({ event, raw }) });
    expect(result).toMatchObject({ ok: true, text: "response [redacted]" });
    expect(JSON.stringify(events)).not.toMatch(/private scratch|opaque-value/);
  } finally {
    if (previous === undefined) delete process.env.OPENCODE_API_KEY;
    else process.env.OPENCODE_API_KEY = previous;
  }
});

test("model selection must be acknowledged before prompting", async () => {
  const role = { cli: "opencode", model: "fast" } as const;
  expect(await run("model", { role })).toMatchObject({ ok: true, text: "fast" });
  expect((await run("normal", { role })).error).toContain("model selection");
  expect((await run("model", { role: { ...role, model: "absent" } })).error).toContain("did not apply");
});

test("effort is set after the model, and only where the agent offers it", async () => {
  const role = { cli: "opencode", model: "fast", effort: "high" } as const;
  expect(await run("model", { role })).toMatchObject({ ok: true, text: "fast high" });
  expect((await run("model", { role: { ...role, effort: "max" } })).error).toContain("did not apply effort");
  expect((await run("model", { role: { ...role, model: "slow" } })).error).toContain("does not expose an effort");
});

test("the timeout covers initialize and outstanding operator decisions", async () => {
  expect((await run("hang", { timeoutMs: 150 })).error).toMatch(/timed out/);
  const r = await run("permission", { timeoutMs: 450, onPermission: () => new Promise(() => {}) });
  expect(r.error).toMatch(/timed out/);
  expect(r.cancelled).toBeFalsy();
});

test("permission decisions pick the offered option", async () => {
  expect((await run("permission", { onPermission: () => "ALLOW_ONCE" })).text).toBe("selected:yes");
  expect((await run("permission", { onPermission: () => "DENY" })).text).toBe("selected:no");
});

test("an unapproved command is skipped by default", async () => {
  expect(await run("permission")).toMatchObject({ ok: false, cancelled: true, error: "permission skipped by operator" });
}, 10_000);

test("truncation and early exit are failures", async () => {
  expect((await run("max_tokens")).error).toBe("output truncated (max tokens)");
  expect((await run("exit")).ok).toBe(false);
});
