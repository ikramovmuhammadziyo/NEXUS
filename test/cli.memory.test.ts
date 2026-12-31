import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { delimiter, join } from "node:path";
import { fileURLToPath } from "node:url";
import { expect, test } from "vitest";

const entry = fileURLToPath(new URL("../packages/cli/src/main.ts", import.meta.url));

test("two live CLI workers exchange attributed notes, a third gets both handoffs and linked worktrees share the ledger", () => {
  const base = realpathSync(mkdtempSync(join(tmpdir(), "nexus-live-memory-")));
  const repo = join(base, "primary"), linked = join(base, "feature"), separate = join(base, "unrelated");
  const bin = join(base, "bin"), data = join(base, "data"), config = join(base, "config.json");
  const env = { PATH: bin + delimiter + process.env.PATH, HOME: base, NEXUS_DATA: data, NEXUS_CONFIG: config };
  const git = (cwd: string, ...args: string[]) => execFileSync("git", args, { cwd, env, encoding: "utf8" }).trim();
  const nexus = (cwd: string, ...args: string[]) => execFileSync(process.execPath, ["--disable-warning=ExperimentalWarning", entry, ...args],
    { cwd, env, timeout: 25_000, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }).trim();
  try {
    for (const cwd of [repo, separate]) {
      mkdirSync(cwd);
      git(cwd, "init", "-qb", "main");
      git(cwd, "config", "user.name", "Tester");
      git(cwd, "config", "user.email", "test@example.org");
      git(cwd, "commit", "--allow-empty", "-qm", "Start");
    }
    git(repo, "worktree", "add", "-qb", "feature", linked);
    mkdirSync(bin);
    symlinkSync(entry, join(bin, "nexus"));
    const mock = `#!/usr/bin/env node
const { execFileSync } = require("node:child_process");
const { readFileSync, writeFileSync } = require("node:fs");
const path = require("node:path");
const cli = path.basename(process.argv[1]);
const prompt = readFileSync(0, "utf8");
const memory = (...args) => execFileSync("nexus", ["memory", ...args], { encoding: "utf8" });
const publish = text => memory("add", "--as", "pretend", text);
const waitFor = text => {
  for (let attempt = 0; attempt < 22; attempt++) {
    if (memory().includes(text)) return;
    Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 80);
  }
  throw new Error("Missing live handoff from " + text);
};
const emit = obj => console.log(JSON.stringify(obj));
if (!prompt.includes("use shared v3") || prompt.includes("unrelated marker")) throw new Error("wrong context");
if (cli === "codex") {
  publish("schema channel open");
  waitFor("[claude/ui] received schema");
  writeFileSync("schema.txt", "v3");
  emit({type:"item.completed", item:{type:"agent_message", text:"schema handoff OK"}});
  emit({type:"turn.completed", usage:{input_tokens:11, output_tokens:7}});
} else {
  if (prompt.startsWith("Build UI")) {
    waitFor("[codex/schema] schema channel open");
    publish("received schema");
    writeFileSync("ui.txt", "v3");
  } else {
    if (!prompt.includes("UI handoff OK") || !prompt.includes("schema handoff OK")) throw new Error("missing staged handoff");
    writeFileSync("check.txt", readFileSync("schema.txt", "utf8") + readFileSync("ui.txt", "utf8"));
  }
  emit({type:"result",subtype:"success",result: prompt.startsWith("Build UI") ? "UI handoff OK" : "verified v3",usage:{input_tokens:9,output_tokens:4}});
}
`;
    for (const cli of ["claude", "codex"]) writeFileSync(join(bin, cli), mock, { mode: 0o755 });
    writeFileSync(config, JSON.stringify({
      enabledAgents: ["claude", "codex"], maxWorkers: 2, taskTimeoutMs: 12_000, handover: false,
      roles: { schema: { cli: "codex" }, client: { cli: "claude" } }, testCommand: 'test "$(cat check.txt)" = "v3v3"',
    }));
    const plan = join(base, "plan.json");
    writeFileSync(plan, JSON.stringify({ tasks: [
      { id: "schema", title: "Schema", prompt: "Write schema", paths: ["schema.txt"], role: "schema" },
      { id: "ui", title: "UI", prompt: "Build UI", paths: ["ui.txt"], role: "client" },
      { id: "check", title: "Check", prompt: "Check both", paths: ["check.txt"], role: "client", dependsOn: ["schema", "ui"] },
    ] }));
    nexus(repo, "memory", "add", "--as", "kimi", "use shared v3");
    nexus(separate, "memory", "add", "unrelated marker");
    nexus(linked, "trust");
    const report = JSON.parse(nexus(linked, "goal", "--plan", plan, "--yes", "--no-merge", "--json"));
    const status = JSON.parse(nexus(linked, "status", "--json"));
    expect(status.error).toBeUndefined();
    expect(status.status, JSON.stringify(status.tasks)).toBe("READY");
    expect(report.tasks).toEqual({ schema: "DONE", ui: "DONE", check: "DONE" });
    expect(existsSync(join(linked, "check.txt"))).toBe(false);
    expect(JSON.parse(nexus(linked, "merge", "--yes", "--json")).merged).toBe(true);
    expect(readFileSync(join(linked, "check.txt"), "utf8")).toBe("v3v3");
    expect(existsSync(join(repo, "check.txt"))).toBe(false);
    const notes = nexus(repo, "memory");
    expect(notes).toContain("[claude/ui] received schema");
    expect(notes).toContain("[codex/schema] schema channel open");
    expect(notes).not.toContain("[pretend/");
    expect(notes).toContain("verified v3");
    expect(notes).toContain("Merged " + report.runId);
    expect(nexus(linked, "memory", "--json")).toEqual(nexus(repo, "memory", "--json"));
    expect(nexus(separate, "memory")).not.toContain("verified v3");
    expect(JSON.parse(nexus(linked, "logs", "schema", "--json"))).not.toHaveLength(0);
    const exported = JSON.parse(nexus(linked, "export", "--json"));
    expect(readFileSync(exported.html, "utf8")).toContain("schema handoff OK");
    expect(readFileSync(exported.markdown, "utf8")).toContain("UI handoff OK");
    expect(git(linked, "status", "--porcelain")).toBe("");
  } finally { rmSync(base, { recursive: true, force: true }); }
}, 45_000);
