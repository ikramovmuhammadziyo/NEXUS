import { chmodSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { stripVTControlCharacters } from "node:util";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { PassThrough } from "node:stream";
import { expect, test, vi } from "vitest";
import type { EnginePort } from "@nexus/core";
import { Config } from "@nexus/protocol";
import { Store } from "@nexus/storage";
import { runTui } from "../packages/tui/src/index.ts";

test.skipIf(process.platform === "win32")("chat renders folded thinking, tool metadata, context and Ctrl+R history", async () => {
  const data = mkdtempSync(join(tmpdir(), "nexus-chat-"));
  writeFileSync(join(data, "claude"), `#!${process.execPath}
const fs = require("node:fs");
const args = process.argv.slice(2);
if (args.includes("--version")) { console.log("2.1.358"); process.exit(0); }
if (args[0] === "auth") process.exit(0);
if (args.includes("--input-format")) process.stdin.once("data", () => console.log(JSON.stringify({ type: "control_response", response: { subtype: "success", response: { models: [] } } })));
else fs.readFileSync(0, "utf8");
if (!args.includes("--input-format") && !args.includes("--version") && args[0] !== "auth") {
  console.log(JSON.stringify({ type: "assistant", message: { content: [
    { type: "thinking", thinking: "private scratch text", signature: "private-signature" },
    { type: "text", text: "Salom, men tayyorman." },
  ] } }));
  console.log(JSON.stringify({ type: "assistant", message: { content: [
    { type: "tool_use", id: "t1", name: "Bash", input: { command: "npm test" } },
  ] } }));
  console.log(JSON.stringify({ type: "user", message: { content: [{ type: "tool_result", tool_use_id: "t1", content: "ok\\n2 passed" }] } }));
  console.log(JSON.stringify({ type: "result", subtype: "success", result: "Salom, men tayyorman.",
    usage: { input_tokens: 12000, output_tokens: 500 }, total_cost_usd: 0.02 }));
}
`);
  chmodSync(join(data, "claude"), 0o755);
  const store = new Store(":memory:");
  const config = Config.parse({ enabledAgents: ["claude"], llamaEndpoint: "http://127.0.0.1:9" });
  const engine: EnginePort = { persistent: false, send: async () => ({ busy: false, pending: [] }), subscribe: () => () => {}, close: () => {} };
  const input = Object.assign(new PassThrough(), { isTTY: true, isRaw: false, setRawMode: () => input });
  const output = Object.assign(new PassThrough(), { columns: 130, rows: 40 });
  let screen = "";
  output.on("data", (chunk) => { screen = (screen + chunk).slice(-80_000); });
  const visible = () => stripVTControlCharacters(screen);
  const stdin = vi.spyOn(process, "stdin", "get").mockReturnValue(input as any);
  const stdout = vi.spyOn(process, "stdout", "get").mockReturnValue(output as any);
  vi.stubEnv("PATH", data);
  const pause = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));
  const type = async (text: string) => { for (const key of text) { input.write(key); await pause(4); } await pause(50); };
  const shows = async (text: string) => { for (let i = 0; i < 120 && !visible().includes(text); i++) await pause(30); expect(visible()).toContain(text); };
  try {
    const session = runTui({ root: data, branch: "main", store, config, engine, dataDir: data, configPath: join(data, "config.json") });
    await pause(350);
    await type("Salom\r");
    await shows("Salom, men tayyorman.");
    await shows("◇ Thinking");
    await shows("↓ 12.0k ↑ 500");
    await shows("$0.0200");
    await shows("ctx 12.5k/200k 6%");
    expect(visible()).toContain("reasoning hidden");
    expect(visible()).not.toContain("private scratch");
    expect(visible()).toContain("Bash");

    await pause(200);
    input.write("\x12");
    await shows("History search");
    await type("Salom");
    await type("\r");
    await pause(120);
    expect(visible()).toContain("Salom");
    input.write("\x15"); // Ctrl+U clears the prompt
    await type("/exit\r");
    await session;
  } finally {
    stdin.mockRestore();
    stdout.mockRestore();
    vi.unstubAllEnvs();
    store.close();
    rmSync(data, { recursive: true, force: true });
  }
}, 30_000);
