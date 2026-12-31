import { spawn } from "node:child_process";
import { toolCall, toolTracker } from "./tools.ts";
import { createInterface } from "node:readline";
import type { AgentEvent, CliName, RoleConfig } from "@nexus/protocol";
import { codex } from "./codex.ts";
import { qwen } from "./qwen.ts";
import { agy } from "./agy.ts";
import { kimi } from "./kimi.ts";
import { inspectAgent, requireKimi2 } from "./discovery.ts";
import { agentEnv, killTree, protectOutput, runMcp, type ProcessOptions } from "./proc.ts";
import { storedKeys } from "./keys.ts";
import { codexMcp, mcpConfigFile } from "./mcp.ts";
import { resolveSpawn } from "./windows.ts";

export { agentEnv, childEnv, killTree, localProvider, runMcp } from "./proc.ts";
export * from "./mcp.ts";
export * from "./skills.ts";
export * from "./plugins.ts";
export * from "./accounts.ts";
export * from "./hooks.ts";
export * from "./keys.ts";
export * from "./profiles.ts";
export * from "./limits.ts";

export interface RunRequest extends ProcessOptions {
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
  command(request: RunRequest): { cmd: string; args: string[]; stdin?: string; cleanup?: () => void };
  parse(message: any): AgentEvent[];
}

export interface RunResult { ok: boolean; text: string; error?: string; rateLimited: boolean; cancelled?: boolean }

const RATE_LIMIT = /\b429\b|rate.?limit|quota|usage limit|hit your [\w -]{0,30}limit|(session|weekly|spend) limit/i;
const failure = (message: string): AgentEvent => ({ type: "error", message, rateLimited: RATE_LIMIT.test(message) });

export const claude: AgentAdapter = {
  cli: "claude",
  command(request) {
    const { prompt, role, jsonSchema, auto } = request;
    // Repo settings, hooks and MCP servers are untrusted. --bare is stricter but
    // disables OAuth, so it is only usable with an API key.
    const args = ["-p", "--output-format", "stream-json", "--verbose", "--setting-sources", "user",
      "--strict-mcp-config", "--no-session-persistence"];
    const key = role.account ? storedKeys("claude", role.account).ANTHROPIC_API_KEY
      : process.env.ANTHROPIC_API_KEY || role.env?.ANTHROPIC_API_KEY || storedKeys("claude").ANTHROPIC_API_KEY;
    if (key) args.push("--bare");
    if (role.model) args.push("--model", role.model);
    if (role.effort) args.push("--effort", role.effort);
    if (jsonSchema) args.push("--json-schema", JSON.stringify(jsonSchema), "--tools", "Read,Glob,Grep");
    else if (role.readOnly) args.push("--tools", "Read,Glob,Grep");
    else {
      // Headless claude offers TaskCreate/TaskUpdate (the source of progress) only when named. The list
      // also keeps a worker away from schedulers, messaging and remote triggers.
      args.push("--tools", "Bash,Read,Edit,Write,NotebookEdit,Glob,Grep,WebFetch,WebSearch,Skill,Task,TaskCreate,TaskUpdate");
      if (role.autoApprove) args.push("--dangerously-skip-permissions");
      else args.push("--permission-mode", auto ? "auto" : "acceptEdits");
    }
    // Only servers the operator shared reach a worker; --strict-mcp-config keeps out the rest.
    const servers = jsonSchema ? [] : runMcp("claude", request);
    const file = servers.length ? mcpConfigFile(servers) : undefined;
    if (file) args.push("--mcp-config", file.path);
    const allowed = [...(role.allowedTools ?? []), ...(jsonSchema || role.readOnly ? [] : ["Bash(nexus memory:*)"]),
      ...servers.map((s) => "mcp__" + s.name)];
    if (allowed.length) args.push("--allowedTools", allowed.join(","));
    return { cmd: "claude", args, stdin: prompt, cleanup: file?.remove };
  },
  parse(m) {
    if (m.type === "assistant") {
      return (m.message?.content ?? []).flatMap((block: any): AgentEvent[] =>
        block.type === "text" ? [{ type: "text", text: block.text }]
          : block.type === "thinking" || block.type === "redacted_thinking" ? [{ type: "thinking", text: "" }]
          : block.type === "tool_use" ? [{ type: "tool", name: block.name, call: toolCall(block.id, block.name, block, "running") }] : []);
    }
    if (m.type === "rate_limit_event") {
      const info = m.rate_limit_info ?? {};
      const events: AgentEvent[] = Object.entries<any>(info.unifiedWindows ?? {}).map(([window, w]) =>
        ({ type: "quota", window, utilization: w.utilization, resetsAt: w.resetsAt }));
      if (info.status === "rejected") events.push({ type: "error", message: "rate limit rejected", rateLimited: true });
      return events;
    }
    if (m.type === "user") {
      const results = (Array.isArray(m.message?.content) ? m.message.content : []).filter((b: any) => b.type === "tool_result");
      const task = m.tool_use_result?.task, change = m.tool_use_result?.statusChange;
      if (task?.id && task.subject) return [{ type: "plan", steps: [{ id: String(task.id), title: task.subject, status: "pending" }] }];
      if (change?.to) return [{ type: "plan", steps: [{ id: String(m.tool_use_result.taskId), status: change.to }] }];
      if (results.length) return results.map((b: any) => ({ type: "tool", name: "Tool",
        call: toolCall(b.tool_use_id, "Tool", b, "completed") }));
      return [];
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
  command({ prompt, role, jsonSchema, auto }) {
    const args = ["run", "--format", "json"];
    // opencode names effort as a variant of the model, so it needs a chosen model.
    if (role.model) args.push("--model", role.effort ? role.model + "#" + role.effort : role.model);
    if (jsonSchema || role.readOnly) args.push("--agent", "plan");
    else if (role.autoApprove || auto) args.push("--auto");
    args.push("--", prompt);
    return { cmd: "opencode", args };
  },
  parse(m) {
    const part = m.part ?? {};
    if (m.type === "reasoning" || part.type === "reasoning") return [{ type: "thinking", text: "" }];
    if (m.type === "text") return [{ type: "text", text: part.text ?? "" }];
    if (m.type === "tool_use") {
      const state = part.state ?? {};
      const call = toolCall(part.callID ?? part.id, part.tool ?? "Tool", { ...state, durationMs: state.time?.end - state.time?.start },
        ["pending", "running"].includes(state.status) ? "running" : "completed");
      return [{ type: "tool", name: part.tool, call }];
    }
    // 1.x nests the text under error.data, 2.x puts it on error itself.
    if (m.type === "error") return [failure(m.error?.data?.message ?? m.error?.message ?? m.error?.name ?? "opencode error")];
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

export { agy, kimi, codex, qwen };
export * from "./discovery.ts";
export { resolveSpawn } from "./windows.ts";
export { claudeModels, codexModels, effortsFor, kimiModels, lineModels, listModels, opencodeModels, qwenModels, type ModelDetail, type ModelList } from "./models.ts";
export { hostInfo } from "./host.ts";
export { acpCommand, runAcpAgent } from "./acp.ts";
export type { AcpRequest, AcpResult } from "./acp.ts";
export { LLAMA_ENDPOINT, llamaReady, probeHealth, probeLlama, probeModels, probeProps } from "./llama.ts";
export type { LlamaHealth, LlamaProps, LlamaStatus } from "./llama.ts";
export const adapters: Record<CliName, AgentAdapter> = { claude, opencode, codex, qwen, agy, kimi };

export async function runAgent(adapter: AgentAdapter, request: RunRequest): Promise<RunResult> {
  if (adapter === kimi && !request.signal?.aborted) await requireKimi2();
  // OpenCode 2 normally delegates to a background service, which can outlive the
  // worktree and miss the child-only provider config. 1.x is already standalone.
  const standalone = adapter === opencode && !request.signal?.aborted
    && Number((await inspectAgent("opencode")).version?.split(".")[0]) >= 2;
  // agy 1.6+ can attach to a shared server that outlives the worktree; keep the run self-contained.
  const embedded = adapter === agy && !request.signal?.aborted
    && /^(1\.([6-9]|\d\d)|[2-9])\./.test((await inspectAgent("agy")).version ?? "");
  return new Promise((resolve) => {
    if (request.signal?.aborted) return resolve({ ok: false, text: "", error: "aborted", rateLimited: false });
    const env = agentEnv(adapter.cli, request);
    const safe = protectOutput(adapter.cli, env, runMcp(adapter.cli, request));
    const { cmd, args, stdin, cleanup } = adapter.command(request);
    if (standalone) args.splice(1, 0, "--standalone");
    if (embedded) args.push("--no-server");
    const program = resolveSpawn(cmd, args);
    const child = spawn(program.cmd, program.args, {
      cwd: request.cwd, env, detached: process.platform !== "win32",
    });
    if (child.pid) request.onSpawn?.(child.pid);
    const track = toolTracker();
    let streamed = "", final = "", stderr = "", done = false, stopReason = "";
    let error: Extract<AgentEvent, { type: "error" }> | undefined;

    const stop = (reason: string) => { if (!stopReason) { stopReason = reason; killTree(child); } };
    const timer = setTimeout(() => stop(`timed out after ${request.timeoutMs} ms`), request.timeoutMs);
    const abort = () => stop("aborted");
    request.signal?.addEventListener("abort", abort);

    createInterface({ input: child.stdout! }).on("line", (line) => {
      let message: unknown;
      try { message = JSON.parse(line); } catch { return; } // plugin noise on stdout
      try {
        const raw = safe.json(message);
        if (raw !== line) message = JSON.parse(raw);
        for (const event of adapter.parse(message)) {
          if (event.type === "tool" && event.call) event.call = track(event.call);
          if (event.type === "text") {
            // codex sends whole messages, the others may send pieces of one.
            streamed = (streamed + (adapter.cli === "codex" && streamed ? "\n" : "") + event.text).slice(-2_000_000);
          }
          if (event.type === "done") { done = true; final = event.text ?? final; }
          if (event.type === "error") error = event;
          request.onEvent?.(event, raw);
        }
      } catch (e) { stop(`bad ${adapter.cli} event: ${(e as Error).message}`); }
    });
    createInterface({ input: child.stderr! }).on("line", (text) => {
      text = safe.text(text);
      stderr = (stderr + text + "\n").slice(-2000);
      try { request.onEvent?.({ type: "stderr", text }, text); }
      catch (e) { stop((e as Error).message); }
    });
    child.stdin!.on("error", () => {});
    child.stdin!.end(stdin ?? "");

    let finished = false;
    const finish = (code: number | null, spawnError?: Error) => {
      if (finished) return;
      finished = true;
      clearTimeout(timer);
      cleanup?.();
      request.signal?.removeEventListener("abort", abort);
      request.onExit?.(code);
      const empty = (adapter === qwen || adapter === kimi) && !(final || streamed).trim();
      const message = stopReason || spawnError?.message || error?.message
        || (code !== 0 ? `exit ${code}: ${stderr.trim()}` : !done ? "stream ended without a completion event" : empty ? "empty output" : "");
      resolve({
        ok: !message,
        text: safe.text(final || streamed), // `result` can be empty despite billed tokens
        error: message ? safe.text(message) : undefined,
        rateLimited: !stopReason && ((adapter.cli === "agy" && code === 3) || !!error?.rateLimited || RATE_LIMIT.test(message)),
      });
    };
    child.on("error", (spawnError) => finish(null, spawnError));
    child.on("close", (code) => finish(code));
  });
}
export { summarizeOutput } from "./tools.ts";
