import { execFileSync } from "node:child_process";
import { mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { delimiter, join } from "node:path";
import { fileURLToPath } from "node:url";
import { expect, test, vi } from "vitest";
import { connectEngine, NexusEngine, serveEngine, socketPath, type EnginePort } from "@nexus/core";
import { Config } from "@nexus/protocol";
import { Store } from "@nexus/storage";

test("an ACP approval survives disconnect, permits another worker to finish and resumes through merge", async () => {
  const repo = realpathSync(mkdtempSync(join(tmpdir(), "nexus-rpc-")));
  const data = mkdtempSync(join(tmpdir(), "nexus-ctl-"));
  const store = new Store(join(data, "nexus.db"));
  const endpoint = socketPath(repo, data);
  const service = new NexusEngine(store, repo, data);
  const server = await serveEngine(service, endpoint);
  let client: EnginePort | undefined;
  try {
    const git = (...args: string[]) => execFileSync("git", args, { cwd: repo, encoding: "utf8" }).trim();
    git("init", "-q", "-b", "main");
    git("config", "user.name", "example");
    git("config", "user.email", "example@example.org");
    git("commit", "-qm", "first", "--allow-empty");
    const mock = fileURLToPath(new URL("./acp.mock-agent.mjs", import.meta.url));
    writeFileSync(join(data, "opencode"), `#!/bin/sh\nexec "${process.execPath}" "${mock}"\n`, { mode: 0o755 });
    writeFileSync(join(data, "claude"), `#!/bin/sh\ncat >/dev/null\necho ok > sibling.txt\necho '{"type":"result","subtype":"success","result":"done"}'\n`, { mode: 0o755 });
    vi.stubEnv("PATH", data + delimiter + process.env.PATH);
    vi.stubEnv("OPENCODE_MOCK_MODE", "worker");
    client = await connectEngine(endpoint);
    const config = Config.parse({ roles: { tool: { cli: "opencode", transport: "acp" }, second: { cli: "claude" } } });
    await client.send({ type: "start", config, goal: "two tasks", plan: { tasks: [
      { id: "a", title: "Request", role: "tool", prompt: "ask", paths: ["approved.txt"], dependsOn: [] },
      { id: "b", title: "Write", role: "second", prompt: "write", paths: ["sibling.txt"], dependsOn: [] },
    ] } });
    client.close();
    await vi.waitFor(() => {
      const state = service.snapshot();
      expect(state.pending).toHaveLength(1);
      expect(state.run?.tasks.map((t) => t.status)).toEqual(["WAIT_PERM", "DONE"]);
    }, { timeout: 9000 });
    client = await connectEngine(endpoint);
    const { pending, run } = await client.send({ type: "snapshot" });
    expect(pending[0].cwd).toContain(".worktrees/");
    const runId = run!.runId;
    expect(store.permissionRequests(runId)[0].decision).toBe("PENDING");
    await client.send({ type: "answer", reqId: pending[0].reqId, decision: "ALLOW_ONCE" });
    await service.settled();
    expect(store.permissionRequests(runId)[0].decision).toBe("ALLOW_ONCE");
    expect((await client.send({ type: "snapshot" })).run?.status).toBe("READY");
    await client.send({ type: "review", runId, merge: true });
    await service.settled();
    expect((await client.send({ type: "snapshot" })).run?.status).toBe("MERGED");
    expect(readFileSync(join(repo, "approved.txt"), "utf8")).toBe("approved\n");
    expect(git("worktree", "list").split("\n")).toHaveLength(1);
  } finally {
    client?.close();
    await server.close();
    store.close();
    vi.unstubAllEnvs();
    rmSync(repo, { recursive: true, force: true });
    rmSync(data, { recursive: true, force: true });
  }
}, 20_000);
