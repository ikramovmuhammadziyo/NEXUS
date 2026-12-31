import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { PassThrough } from "node:stream";
import { expect, test, vi } from "vitest";
import type { EngineAction, EngineEvent, EnginePort, EngineSnapshot } from "@nexus/core";
import { Config, type RunRecord } from "@nexus/protocol";
import { Store } from "@nexus/storage";
import { runTui } from "../packages/tui/src/index.ts";

// The swarm can finish while the operator is half way through a command. The keys that follow must
// never read as "Merge All": merging writes to the operator's own branch.
test("neither an automatic screen switch nor a doubled Enter merges a run", async () => {
  const data = mkdtempSync(join(tmpdir(), "nexus-tui-"));
  const store = new Store(":memory:");
  const config = Config.parse({ llamaEndpoint: "http://127.0.0.1:9" });
  const run: RunRecord = {
    runId: "r1", root: data, base: "main", baseCommit: "a", head: "b", integration: data,
    integrationBranch: "nexus/r1/integration", goal: "g", status: "RUNNING", createdAt: Date.now(),
    ownerPid: process.pid, tests: "unconfigured", config,
    tasks: [{ id: "a", title: "a", role: "backend", prompt: "p", paths: ["a/**"], dependsOn: [], cli: "claude",
      status: "RUNNING", updatedAt: Date.now(), files: [], input: 0, output: 0 }],
  };
  const sent: EngineAction[] = [];
  let emit!: (event: EngineEvent) => void;
  let state: EngineSnapshot = { busy: true, run, pending: [] };
  const engine: EnginePort = {
    persistent: false,
    send: async (action) => { sent.push(action); return state; },
    subscribe: (listener) => { emit = listener; return () => {}; },
    close: () => {},
  };

  const input = Object.assign(new PassThrough(), { isTTY: true, isRaw: false, setRawMode: () => input });
  const output = Object.assign(new PassThrough(), { columns: 120, rows: 36 });
  output.resume();
  const stdin = vi.spyOn(process, "stdin", "get").mockReturnValue(input as any);
  const stdout = vi.spyOn(process, "stdout", "get").mockReturnValue(output as any);
  vi.stubEnv("PATH", data); // no agent CLIs to probe

  const pause = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));
  const type = async (text: string) => { for (const key of text) { input.write(key); await pause(5); } };
  const merges = () => sent.filter((action) => action.type === "review").length;
  try {
    const session = runTui({ root: data, branch: "main", store, config, engine, dataDir: data,
      configPath: join(data, "config.json"), initial: "attach" });
    await vi.waitFor(() => expect(emit).toBeTypeOf("function"));
    await pause(100);

    await type("/stat");
    state = { busy: false, run: { ...run, status: "READY", tasks: [{ ...run.tasks[0], status: "DONE" }] }, pending: [] };
    emit({ type: "state", state });
    await type("us\r"); // completes "/status"; the screen must not have moved to the merge review
    expect(merges()).toBe(0);

    await pause(600);
    await type("\r\r"); // the first opens the merge review, the second follows too closely
    expect(merges()).toBe(0);

    await pause(600);
    await type("\r");
    expect(merges()).toBe(1);

    // Esc must act at once: a key typed just after it is its own key, not Alt+key.
    input.write("\x1b");
    await pause(120);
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
