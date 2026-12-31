import { execFile } from "node:child_process";
import { access, constants } from "node:fs/promises";
import { delimiter, resolve } from "node:path";
import { CliName } from "@nexus/protocol";
import { childEnv } from "./proc.ts";
import { storedKeys } from "./keys.ts";
import { resolveSpawn } from "./windows.ts";

export const labels: Record<CliName, string> = {
  claude: "Claude Code", codex: "Codex CLI", agy: "Antigravity CLI",
  opencode: "OpenCode", qwen: "Qwen Code", kimi: "Kimi Code",
};

export interface AgentHealth {
  cli: CliName;
  path?: string;
  version?: string;
  auth: "verified" | "unknown" | "missing";
  status: "Ready" | "Auth missing" | "Not found in PATH" | "Probe failed" | "Legacy 1.x" | "Unsupported version";
  latencyMs: number;
}

async function locate(cli: CliName) {
  const suffixes = process.platform === "win32" ? [".exe", ".cmd", ".bat", ""] : [""];
  for (const dir of (process.env.PATH || "").split(delimiter).filter(Boolean)) {
    for (const suffix of suffixes) {
      const path = resolve(dir, cli + suffix);
      try { await access(path, constants.X_OK); return path; } catch { /* try next PATH entry */ }
    }
  }
}

function probe(cli: CliName, path: string, args: string[], timeout: number) {
  return new Promise<{ output: string; code: number | string | undefined }>((done) => {
    const program = resolveSpawn(path, args);
    const proc = execFile(program.cmd, program.args, {
      env: childEnv(cli), timeout, killSignal: "SIGKILL", maxBuffer: 128 * 1024, windowsHide: true,
    }, (err, output, diagnostic) => done({
      output: (output.trim() || diagnostic.trim()).split("\n").find((line) => /\d+\.\d+/.test(line)) ?? output.trim(),
      code: err ? err.code ?? undefined : 0,
    }));
    proc.stdin?.end();
  });
}

export async function inspectAgent(cli: CliName, timeout = 3000): Promise<AgentHealth> {
  const start = Date.now();
  const path = await locate(cli);
  const result: AgentHealth = { cli, path, auth: "unknown", status: "Not found in PATH", latencyMs: 0 };
  if (!path) return result;
  const { output, code } = await probe(cli, path, ["--version"], timeout);
  result.version = output.match(/\b[vV]?(\d+(?:\.\d+){1,3}(?:-[\w.]+)?)/)?.[1];
  result.status = code === 0 && result.version ? "Ready" : "Probe failed";
  if (cli === "kimi" && result.version && !result.version.startsWith("2."))
    result.status = result.version.startsWith("1.") ? "Legacy 1.x" : "Unsupported version";
  // Only use documented noninteractive probes. An unknown login is never a verified login.
  const authArgs = { agy: ["login", "--status"], codex: ["login", "status"], claude: ["auth", "status"] };
  if (result.status === "Ready" && Object.hasOwn(authArgs, cli)) {
    const check = await probe(cli, path, authArgs[cli as keyof typeof authArgs], timeout);
    if (check.code === 0) result.auth = "verified";
    // A CLI can report no subscription even when we supply a separate provider key.
    // Let the actual request verify that key, without claiming a successful login.
    if (check.code === 1 && !Object.keys(storedKeys(cli)).length) { result.auth = "missing"; result.status = "Auth missing"; }
  }
  result.latencyMs = Date.now() - start;
  return result;
}

export const discoverAgents = () => Promise.all(CliName.options.map((cli) => inspectAgent(cli)));

export async function requireKimi2() {
  const health = await inspectAgent("kimi");
  if (health.status !== "Ready") throw new Error(`Kimi Code 2.x required (${health.status})`);
}
