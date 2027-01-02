import { chmodSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { stripVTControlCharacters } from "node:util";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { PassThrough } from "node:stream";
import { expect, test, vi } from "vitest";
import type { EnginePort } from "@nexus/core";
import { Config } from "@nexus/protocol";
import { Store } from "@nexus/storage";
import { runTui } from "../packages/tui/src/index.ts";
import { pasteImage } from "../packages/tui/src/local.ts";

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

test.skipIf(process.platform === "win32")("shell commands, Ctrl+S, /undo, /compact, /fork and Ctrl+G work from the keyboard", async () => {
  const data = mkdtempSync(join(tmpdir(), "nexus-keys-"));
  writeFileSync(join(data, "claude"), `#!${process.execPath}
const fs = require("node:fs");
const args = process.argv.slice(2);
if (args.includes("--version")) { console.log("2.1.358"); process.exit(0); }
if (args[0] === "auth") process.exit(0);
if (args.includes("--input-format")) { process.stdin.once("data", () => console.log(JSON.stringify({ type: "control_response", response: { subtype: "success", response: { models: [] } } }))); }
else {
  const prompt = fs.readFileSync(0, "utf8");
  fs.appendFileSync(${JSON.stringify(join(data, "prompts.jsonl"))}, JSON.stringify(prompt) + "\\n");
  const message = prompt.slice(prompt.lastIndexOf("User:\\n") + 6);
  const done = (result) => console.log(JSON.stringify({ type: "result", subtype: "success", result }));
  if (message === "slow task") {
    console.log(JSON.stringify({ type: "assistant", message: { content: [{ type: "text", text: "Half done" }] } }));
    setTimeout(() => {}, 60000);
  } else done(message.startsWith("Summarize the earlier") ? "SUMMARY-OF-IT" : "reply to " + message);
}
`);
  writeFileSync(join(data, "editor"), `#!${process.execPath}
require("node:fs").writeFileSync(process.argv[2], "typed in the editor\\n");
`);
  chmodSync(join(data, "claude"), 0o755);
  chmodSync(join(data, "editor"), 0o755);
  const store = new Store(":memory:");
  const config = Config.parse({ enabledAgents: ["claude"], llamaEndpoint: "http://127.0.0.1:9" });
  const engine: EnginePort = { persistent: false, send: async () => ({ busy: false, pending: [] }), subscribe: () => () => {}, close: () => {} };
  const input = Object.assign(new PassThrough(), { isTTY: true, isRaw: false, setRawMode: () => input });
  const output = Object.assign(new PassThrough(), { columns: 130, rows: 40 });
  let screen = "";
  output.on("data", (chunk) => { screen = (screen + chunk).slice(-80_000); });
  const stdin = vi.spyOn(process, "stdin", "get").mockReturnValue(input as any);
  const stdout = vi.spyOn(process, "stdout", "get").mockReturnValue(output as any);
  vi.stubEnv("PATH", data);
  vi.stubEnv("HOME", data);
  vi.stubEnv("SHELL", "/bin/sh");
  vi.stubEnv("VISUAL", join(data, "editor"));
  const pause = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));
  const type = async (text: string) => { for (const key of text) { input.write(key); await pause(3); } await pause(60); };
  const shows = async (text: string) => {
    for (let i = 0; i < 150 && !stripVTControlCharacters(screen).includes(text); i++) await pause(30);
    expect(stripVTControlCharacters(screen)).toContain(text);
  };
  const prompts = () => readFileSync(join(data, "prompts.jsonl"), "utf8").trim().split("\n").map((line) => JSON.parse(line) as string);
  const send = async (text: string, reply = "reply to " + text) => { screen = ""; await type(text + "\r"); await shows(reply); await pause(120); };
  try {
    const session = runTui({ root: data, branch: "main", store, config, engine, dataDir: data, configPath: join(data, "config.json") });
    await pause(350);
    // The operator's own shell; its output reaches the next message unless it was typed with !!.
    await send("!echo shell-$((2+3))", "shell-5");
    await send("!!echo private-$((1+1))", "private-2");
    await send("first");
    await send("/export", "Chat saved");
    const exportsDir = join(data, "exports");
    const reports = readdirSync(exportsDir).filter(name => name.endsWith(".html"));
    expect(reports).toHaveLength(1);
    const html = readFileSync(join(exportsDir, reports[0]), "utf8");
    expect(html).toContain("reply to first");
    expect(html).not.toContain("private-2");
    await type("\x1b");
    await pause(120);
    await type("/name demo chat\r");
    await shows("Chat named demo chat");
    expect(store.chats(data)[0]?.name).toBe("demo chat");
    await type("/session\r");
    await shows("Usage reported for");
    await type("\x1b");
    await pause(120);
    expect(prompts().at(-1)).toContain("shell-5");
    expect(prompts().at(-1)).not.toContain("private-2");

    // Ctrl+S stops the running turn and sends the new message with what was already said.
    await send("slow task", "Half done");
    screen = "";
    await type("do this instead");
    input.write("\x13");
    await shows("reply to do this instead");
    await pause(150);
    expect(prompts().at(-1)).toContain("User: slow task\nAssistant: Half done");

    screen = "";
    await type("/undo\r");
    await shows("Removed the last exchange");
    input.write("\x15");
    await send("again");
    // The conversation forgets it. The shared memory still records the work that was done.
    expect(prompts().at(-1)!.split("Earlier conversation")[1]).not.toContain("do this instead");

    screen = "";
    await type("/compact\r");
    await shows("Compacted");
    await send("after");
    expect(prompts().at(-1)).toContain("SUMMARY-OF-IT");
    expect(prompts().at(-1)).not.toContain("shell-5");

    const chats = store.chats(data).length;
    screen = "";
    await type("/fork\r");
    await shows("Forked");
    expect(store.chats(data).length).toBe(chats + 1);
    const fork = store.chats(data)[0];
    expect(fork.forkTurn).toBe(2);
    await send("/tree", "Conversation tree");
    await type("\r");
    await pause(120);
    const branch = store.chats(data)[0];
    expect(branch.parent).toBe(fork.runId);
    expect(store.transcript(data, branch.runId)).toHaveLength(1);
    const report = join(data, "saved chat.html");
    await send("/export chat " + report, "Transcript saved");
    expect(readFileSync(report, "utf8")).toContain("<title>NEXUS chat</title>");
    const file = join(data, "saved chat.jsonl");
    await send("/export chat " + file, "Transcript saved");
    await send("/import " + file, "Import 1 turns");
    await type("\x1b[B");
    await type("\r");
    await shows("Imported");
    expect(store.chats(data)[0].parent).toBeUndefined();
    await send("/thinking default", "Thinking · default");
    await send("/reload", "Reloaded settings");

    screen = "";
    input.write("\x07");
    await shows("typed in the editor");
    input.write("\x15");
    await pause(80);
    await type("/exit\r");
    await session;
  } finally {
    stdin.mockRestore();
    stdout.mockRestore();
    vi.unstubAllEnvs();
    store.close();
    rmSync(data, { recursive: true, force: true });
  }
}, 40_000);

test("a pasted image is saved inside the project, and nothing is left when there is none", async () => {
  const data = mkdtempSync(join(tmpdir(), "nexus-paste-"));
  try {
    const calls: string[] = [];
    const name = await pasteImage(data, "darwin", async (command, args) => { calls.push(command); writeFileSync(args.at(-1)!, "png"); return true; });
    expect(name).toMatch(/^\.nexus-paste\/paste-\d+-[0-9a-f]{4}\.png$/);
    expect(readFileSync(join(data, name!), "utf8")).toBe("png");
    expect(calls).toEqual(["osascript"]);
    expect(await pasteImage(data, "linux", async () => false)).toBeUndefined();
    expect(readdirSync(join(data, ".nexus-paste"))).toHaveLength(1);
    await expect(pasteImage(data, "win32")).rejects.toThrow("macOS and Linux");
  } finally { rmSync(data, { recursive: true, force: true }); }
});
