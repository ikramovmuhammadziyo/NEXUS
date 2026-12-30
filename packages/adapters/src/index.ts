import { execFile, spawn, type ChildProcess } from "node:child_process";
import { createInterface } from "node:readline";
import type { AgentEvent, CliName, RoleConfig } from "@nexus/protocol";
import { codex } from "./codex.ts";
import { qwen } from "./qwen.ts";

export interface RunRequest {
  cwd: string;
  prompt: string;
  role: RoleConfig;
  timeoutMs: number;
  signal?: AbortSignal;
  onEvent?: (event: AgentEvent, raw: string) => void;
  /** Planner mode: read-only tools and structured output. */
  jsonSchema?: object;
}

export interface AgentAdapter {
  cli: CliName;
  command(request: RunRequest): { cmd: string; args: string[]; stdin?: string };
  parse(message: any): AgentEvent[];
}

export interface RunResult { ok: boolean; text: string; error?: string; rateLimited: boolean }

const RATE_LIMIT = /\b429\b|rate.?limit|quota|usage limit/i;
const failure = (message: string): AgentEvent => ({ type: "error", message, rateLimited: RATE_LIMIT.test(message) });

export const claude: AgentAdapter = {
  cli: "claude",
  command({ prompt, role, jsonSchema }) {
    // Repo settings, hooks and MCP servers are untrusted. --bare is stricter but
    // disables OAuth, so it is only usable with an API key.
    const args = ["-p", "--output-format", "stream-json", "--verbose", "--setting-sources", "user",
      "--strict-mcp-config", "--no-session-persistence"];
    if (process.env.ANTHROPIC_API_KEY) args.push("--bare");
    if (role.model) args.push("--model", role.model);
    if (jsonSchema) args.push("--json-schema", JSON.stringify(jsonSchema), "--tools", "Read,Glob,Grep");
    else args.push("--permission-mode", "acceptEdits");
    if (role.allowedTools?.length) args.push("--allowedTools", role.allowedTools.join(","));
    return { cmd: "claude", args, stdin: prompt };
  },
  parse(m) {
    if (m.type === "assistant") {
      return (m.message?.content ?? []).flatMap((block: any): AgentEvent[] =>
        block.type === "text" ? [{ type: "text", text: block.text }]
          : block.type === "tool_use" ? [{ type: "tool", name: block.name }] : []);
    }
    if (m.type === "rate_limit_event") {
      const info = m.rate_limit_info ?? {};
      const events: AgentEvent[] = Object.entries<any>(info.unifiedWindows ?? {}).map(([window, w]) =>
        ({ type: "quota", window, utilization: w.utilization, resetsAt: w.resetsAt }));
      if (info.status === "rejected") events.push({ type: "error", message: "rate limit rejected", rateLimited: true });
      return events;
    }
    if (m.type !== "result") return [];
    const usage: AgentEvent = {
      type: "usage",
      inputTokens: m.usage?.input_tokens ?? 0,
      outputTokens: m.usage?.output_tokens ?? 0,
      cacheReadTokens: m.usage?.cache_read_input_tokens ?? 0,
      cacheWriteTokens: m.usage?.cache_creation_input_tokens ?? 0,
      costUsd: m.total_cost_usd,
    };
    // is_error can be true while subtype is "success".
    if (m.is_error || m.subtype !== "success") return [usage, failure(String(m.result || m.subtype))];
    const text = m.structured_output ? JSON.stringify(m.structured_output) : m.result || undefined;
    return [usage, { type: "done", text }];
  },
};

export const opencode: AgentAdapter = {
  cli: "opencode",
  command({ cwd, prompt, role }) {
    const args = ["run", prompt, "--format", "json", "--pure", "--dir", cwd];
    if (role.model) args.push("--model", role.model);
    if (role.autoApprove) args.push("--auto");
    return { cmd: "opencode", args };
  },
  parse(m) {
    const part = m.part ?? {};
    if (m.type === "text") return [{ type: "text", text: part.text ?? "" }];
    if (m.type === "tool_use") return [{ type: "tool", name: part.tool }];
    if (m.type === "error") return [failure(m.error?.data?.message ?? m.error?.name ?? "opencode error")];
    if (m.type !== "step_finish") return [];
    const events: AgentEvent[] = [{
      type: "usage",
      inputTokens: part.tokens?.input ?? 0,
      outputTokens: part.tokens?.output ?? 0,
      cacheReadTokens: part.tokens?.cache?.read ?? 0,
      cacheWriteTokens: part.tokens?.cache?.write ?? 0,
      costUsd: part.cost,
    }];
    if (part.reason === "stop") events.push({ type: "done" });
    else if (part.reason === "length") events.push(failure("output truncated (max tokens)"));
    return events;
  },
};

export { codex, qwen };
export { LLAMA_ENDPOINT, llamaReady, probeHealth, probeLlama, probeModels, probeProps } from "./llama.ts";
export type { LlamaHealth, LlamaProps, LlamaStatus } from "./llama.ts";
export const adapters: Record<CliName, AgentAdapter> = { claude, opencode, codex, qwen };

const ENV_ALLOW = /^(PATH|HOME|USER|LOGNAME|SHELL|TERM|TMPDIR|LANG|LC_.*|XDG_.*|SystemRoot|APPDATA|LOCALAPPDATA|USERPROFILE)$/i;
const ENV_PER_CLI: Record<CliName, RegExp> = {
  claude: /^(ANTHROPIC_|CLAUDE_CONFIG_DIR)/,
  opencode: /^OPENCODE_/,
  codex: /^(OPENAI_|CODEX_)/,
  qwen: /^(QWEN_|DASHSCOPE_|OPENROUTER_|OPENAI_|EXO_)/,
};

export function childEnv(cli: CliName, source = process.env): NodeJS.ProcessEnv {
  return Object.fromEntries(Object.entries(source).filter(([k]) => ENV_ALLOW.test(k) || ENV_PER_CLI[cli].test(k)));
}

/** Kills the whole tree; the child must have been spawned detached on POSIX. */
export function killTree(child: ChildProcess, graceMs = 2000) {
  if (!child.pid) return;
  if (process.platform === "win32") {
    execFile("taskkill", ["/PID", String(child.pid), "/T", "/F"], () => {});
    return;
  }
  const signal = (name: NodeJS.Signals) => { try { process.kill(-child.pid!, name); } catch { /* group gone */ } };
  signal("SIGTERM");
  setTimeout(() => {
    signal("SIGKILL");
    child.stdout?.destroy();
    child.stderr?.destroy();
  }, graceMs);
}

export function runAgent(adapter: AgentAdapter, request: RunRequest): Promise<RunResult> {
  return new Promise((resolve) => {
    if (request.signal?.aborted) return resolve({ ok: false, text: "", error: "aborted", rateLimited: false });
    const { cmd, args, stdin } = adapter.command(request);
    const child = spawn(cmd, args, {
      cwd: request.cwd, env: childEnv(adapter.cli), detached: process.platform !== "win32",
    });
    let streamed = "", final = "", stderr = "", done = false, stopReason = "";
    let error: Extract<AgentEvent, { type: "error" }> | undefined;

    const stop = (reason: string) => { stopReason = reason; killTree(child); };
    const timer = setTimeout(() => stop(`timed out after ${request.timeoutMs} ms`), request.timeoutMs);
    const abort = () => stop("aborted");
    request.signal?.addEventListener("abort", abort);

    createInterface({ input: child.stdout! }).on("line", (line) => {
      let message: unknown;
      try { message = JSON.parse(line); } catch { return; } // plugin noise on stdout
      for (const event of adapter.parse(message)) {
        if (event.type === "text") streamed += event.text;
        if (event.type === "done") { done = true; final = event.text ?? final; }
        if (event.type === "error") error = event;
        request.onEvent?.(event, line);
      }
    });
    child.stderr!.on("data", (chunk) => { stderr = (stderr + chunk).slice(-2000); });
    child.stdin!.on("error", () => {});
    child.stdin!.end(stdin ?? "");

    const finish = (code: number | null, spawnError?: Error) => {
      clearTimeout(timer);
      request.signal?.removeEventListener("abort", abort);
      const message = stopReason || spawnError?.message || error?.message
        || (code !== 0 ? `exit ${code}: ${stderr.trim()}` : done ? "" : "stream ended without a completion event");
      resolve({
        ok: !message,
        text: final || streamed, // `result` can be empty despite billed tokens
        error: message || undefined,
        rateLimited: !stopReason && (error?.rateLimited ?? RATE_LIMIT.test(message)),
      });
    };
    child.on("error", (spawnError) => finish(null, spawnError));
    child.on("close", (code) => finish(code));
  });
}
