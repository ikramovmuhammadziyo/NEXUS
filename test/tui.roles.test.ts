import { chmodSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { PassThrough } from "node:stream";
import { expect, test, vi } from "vitest";
import type { EnginePort } from "@nexus/core";
import { Config } from "@nexus/protocol";
import { readConfig, Store } from "@nexus/storage";
import { codexModels, kimiModels, lineModels, qwenModels } from "@nexus/adapters";
import { runTui } from "../packages/tui/src/index.ts";

test("model lists are read from what each CLI prints", () => {
  const codex = codexModels(JSON.stringify({ models: [
    { slug: "gpt-6-sol", visibility: "list", default_reasoning_level: "medium", supported_reasoning_levels: [{ effort: "low" }, { effort: "ultra" }] },
    { slug: "gpt-6-luna", visibility: "list", supported_reasoning_levels: [{ effort: "low" }] },
    { slug: "codex-auto-review", visibility: "hide" }] }));
  expect(codex.models).toEqual(["gpt-6-sol", "gpt-6-luna"]);
  expect([codex.details["gpt-6-sol"].efforts, codex.details.default.efforts]).toEqual([["low", "ultra"], ["low"]]);
  expect(lineModels("Available models:\nopencode/big-pickle\nopenai/gpt-6\n\n")).toEqual(["opencode/big-pickle", "openai/gpt-6"]);
  expect(qwenModels('{"env":{"KEY":"secret"},"model":{"name":"a"},"modelProviders":{"openai":[{"id":"b"}]}}')).toEqual(["a", "b"]);
  expect(kimiModels('[models."kimi/k2"]\nprovider="x"\n[providers.local]\n[models.small]\n')).toEqual(["kimi/k2", "small"]);
});

// The stand-in `claude` is a script, which Windows cannot run directly.
test.skipIf(process.platform === "win32")("a role, its exact model and its effort are chosen by keyboard only", async () => {
  const data = mkdtempSync(join(tmpdir(), "nexus-roles-"));
  const configPath = join(data, "config.json");
  // Answers the model question with what the real Claude Code 2.1.358 reported.
  const reply = { type: "control_response", response: { subtype: "success", response: JSON.parse(readFileSync(new URL("./claude.models.json", import.meta.url), "utf8")) } };
  writeFileSync(join(data, "claude"), `#!${process.execPath}
if (process.argv.includes("--input-format")) process.stdin.once("data", () => console.log(${JSON.stringify(JSON.stringify(reply))}));
else console.log("2.1.358");
`);
  chmodSync(join(data, "claude"), 0o755);
  const store = new Store(":memory:");
  const config = Config.parse({ llamaEndpoint: "http://127.0.0.1:9", enabledAgents: ["claude"] });
  const engine: EnginePort = { persistent: false, send: async () => ({ busy: false, pending: [] }), subscribe: () => () => {}, close: () => {} };
  const input = Object.assign(new PassThrough(), { isTTY: true, isRaw: false, setRawMode: () => input });
  const output = Object.assign(new PassThrough(), { columns: 140, rows: 44 });
  let screen = "";
  output.on("data", (chunk) => { screen = (screen + chunk).slice(-60_000); });
  const stdin = vi.spyOn(process, "stdin", "get").mockReturnValue(input as any);
  const stdout = vi.spyOn(process, "stdout", "get").mockReturnValue(output as any);
  vi.stubEnv("PATH", data);
  const pause = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));
  const type = async (text: string) => { for (const key of text) { input.write(key); await pause(4); } await pause(60); };
  const press = async (sequence: string, times = 1) => { for (let i = 0; i < times; i++) { input.write(sequence); await pause(30); } };
  const shows = async (text: string) => { for (let i = 0; i < 100 && !screen.includes(text); i++) await pause(30); expect(screen).toContain(text); };
  try {
    const session = runTui({ root: data, branch: "main", store, config, engine, dataDir: data, configPath });
    await pause(300);

    await type("/settings\r");
    await shows("Roles & Agents");
    await type("\r"); // the first option opens Roles & Agents
    await shows("claude-opus-5-6"); // the default, spelled out once the list has arrived
    await press("\x1b[B", 7); // planner and six roles, then "[+] Add Custom Role"
    await type("\r");
    await type("devops\r"); // name
    await type("\r"); // agent: the first one, claude
    await type("opus-5-5\r"); // an older version, by its exact ID
    await type("high\r"); // effort
    await type("infra/**\r");
    await type("Writes CI pipelines\r");
    await press("\x13"); // Ctrl+S
    await pause(200);
    expect(readConfig(configPath).roles.devops).toEqual({ cli: "claude", model: "claude-opus-5-5", effort: "high", paths: ["infra/**"], instructions: "Writes CI pipelines" });

    await type("/model\r");
    await pause(200);
    await shows("Models your agents offer");
    await type("\r"); // planner's model
    await type("haiku-4\r"); // this one has no effort setting, so no effort step follows
    await pause(200);
    expect(readConfig(configPath).planner).toEqual({ cli: "claude", model: "claude-haiku-4-5-20251001" }); // saved at once
    screen = "";
    await press("\x1b[C"); // the effort column
    await type("\r");
    await shows("has no effort setting");

    await press("\x1b[B"); // backend: claude, the only enabled agent
    await press("\x1b[D"); // back to its model
    await type("\r");
    await type("sonnet-5-6\r");
    await type("max\r");
    await pause(200);
    expect(readConfig(configPath).roles.backend).toMatchObject({ model: "claude-sonnet-5-6", effort: "max" });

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
