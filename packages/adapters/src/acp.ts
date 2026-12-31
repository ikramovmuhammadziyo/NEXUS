import { spawn } from "node:child_process";
import { toolCall, toolTracker } from "./tools.ts";
import { Readable, Writable } from "node:stream";
import {
  client,
  methods,
  ndJsonStream,
  type ClientContext,
  type PromptResponse,
  type RequestPermissionRequest,
  type RequestPermissionResponse,
  type SessionUpdate,
  type StopReason,
} from "@agentclientprotocol/sdk";
import type { AgentEvent, CliName, PermissionDecision, PermissionRequest, RoleConfig } from "@nexus/protocol";
import { acpMcp } from "./mcp.ts";
import { agentEnv, killTree, protectOutput, runMcp, type ProcessOptions } from "./proc.ts";
import { requireKimi2 } from "./discovery.ts";
import { resolveSpawn } from "./windows.ts";

export interface AcpRequest extends ProcessOptions {
  cwd: string;
  prompt: string;
  role: RoleConfig;
  timeoutMs: number;
  signal?: AbortSignal;
  onEvent?: (event: AgentEvent, raw: string) => void;
  /**
   * Spec §4 cooperative broker. Return a decision synchronously for auto-allow
   * rules, or a promise that resolves when the operator answers (SKIP cancels).
   */
  onPermission?: (request: PermissionRequest, signal: AbortSignal) => PermissionDecision | Promise<PermissionDecision>;
}

export interface AcpResult {
  ok: boolean;
  text: string;
  error?: string;
  rateLimited: boolean;
  /** Operator cancelled (SKIP/abort): the core maps this to CANCELLED, not FAILED. */
  cancelled?: boolean;
}

/** opencode attaches tokens to the prompt response; the schema does not. */
interface PromptUsage {
  inputTokens?: number;
  outputTokens?: number;
  cachedReadTokens?: number;
  cachedWriteTokens?: number;
}

const RATE_LIMIT = /\b429\b|rate.?limit|quota|usage limit|hit your [\w -]{0,30}limit|(session|weekly|spend) limit/i;
/** Spec §4: read/search/think never need an operator. */
const SAFE_KINDS = new Set(["read", "search", "think"]);
/** Grace between session/cancel and the hard kill of a stuck agent. */
const GRACE_MS = 2000;

/** Spec §4: which CLI ships an ACP transport (claude and codex do not). */
export function acpCommand(cli: CliName): { cmd: string; args: string[] } {
  if (cli === "opencode") return { cmd: "opencode", args: ["acp"] };
  if (cli === "qwen") return { cmd: "qwen", args: ["--acp"] };
  if (cli === "kimi") return { cmd: "kimi", args: ["acp"] };
  if (cli === "agy") return { cmd: "agy", args: ["acp"] };
  throw new Error(`no ACP transport for ${cli}`);
}

/** Modal line 2: the exact command or file path the agent wants to act on. */
function commandOrPath(toolCall: RequestPermissionRequest["toolCall"]): string {
  const raw = toolCall.rawInput as Record<string, unknown> | undefined;
  if (typeof raw === "string") return raw;
  for (const key of ["command", "filePath", "path", "file_path", "pattern"]) {
    const value = raw?.[key];
    if (typeof value === "string" && value) return value;
    if (Array.isArray(value)) return JSON.stringify(value);
  }
  if (raw && Object.keys(raw).length) return JSON.stringify(raw);
  return toolCall.title ?? toolCall.toolCallId ?? "";
}

/** Map a broker decision onto the option the agent offered (spec §4: y/n). */
function outcomeFor(
  decision: PermissionDecision,
  options: RequestPermissionRequest["options"],
): RequestPermissionResponse["outcome"] {
  const want = decision === "ALLOW_ONCE" || decision === "ALLOW_SWARM" ? "allow"
    : decision === "DENY" ? "reject" : null;
  if (!want) return { outcome: "cancelled" };
  // Never choose a provider-wide "always" rule for a run-scoped grant.
  const option = options.find((candidate) => candidate.kind === `${want}_once`);
  return option ? { outcome: "selected", optionId: option.optionId } : { outcome: "cancelled" };
}

function eventsFor(update: SessionUpdate): AgentEvent[] {
  switch (update.sessionUpdate) {
    case "agent_message_chunk":
      return update.content.type === "text" ? [{ type: "text", text: update.content.text }] : [];
    case "agent_thought_chunk":
      return update.content.type === "text" ? [{ type: "thinking", text: "" }] : [];
    case "tool_call":
    case "tool_call_update": {
      const name = update.name ?? update.title ?? "Tool";
      const call = toolCall(update.toolCallId, name, { ...update, output: update.content?.map((p: any) => p.content?.text ?? p.diff ?? "").join("\n") ?? update.rawOutput },
        update.status === "completed" ? "completed" : "running");
      return [{ type: "tool", name, call }];
    }
    case "plan": // ACP: the agent always sends the whole list
      return [{ type: "plan", replace: true, steps: update.entries.map((e, i) => ({ id: String(i), title: e.content, status: e.status })) }];
    default:
      return []; // notice/session_info/... are UI sugar, not adapter events
  }
}

export async function runAcpAgent(request: AcpRequest): Promise<AcpResult> {
  if (request.signal?.aborted) {
    return { ok: false, text: "", error: "aborted", rateLimited: false, cancelled: true };
  }
  const { cmd, args } = acpCommand(request.role.cli);
  if (request.role.cli === "kimi") await requireKimi2();
  const program = resolveSpawn(cmd, args);
  const env = agentEnv(request.role.cli, request);
  const safe = protectOutput(request.role.cli, env, runMcp(request.role.cli, request));
  const track = toolTracker();
  const child = spawn(program.cmd, program.args, {
    cwd: request.cwd,
    env,
    detached: process.platform !== "win32",
  });
  if (child.pid) request.onSpawn?.(child.pid);

  let stderr = "";
  let exitCode: number | null = null;
  let spawnError: Error | undefined;
  let stopReason = ""; // abort/timeout/skip; wins over the agent's own stop
  let cancelled = false;
  let streamed = "";
  let ctx: ClientContext | undefined;
  let sessionId: string | undefined;
  let killTimer: ReturnType<typeof setTimeout> | undefined;
  const stopWaiters = new Set<() => void>();
  const permissionAbort = new AbortController();

  child.stderr?.on("data", (chunk: Buffer) => { stderr = (stderr + chunk).slice(-2000); });
  child.on("error", (error) => { spawnError = error; });
  const childClosed = new Promise<void>((done) => {
    child.on("close", (code) => { exitCode = code; done(); });
  });
  const exited = (what: string) =>
    new Error(spawnError?.message ?? `${what} (exit ${exitCode ?? "?"}${stderr.trim() ? `: ${stderr.trim()}` : ""})`);

  const notifyCancel = () => {
    if (!ctx || !sessionId) return;
    void ctx.notify(methods.agent.session.cancel, { sessionId }).catch(() => {});
  };

  const requestStop = (reason: string) => {
    if (stopReason) return;
    stopReason = reason;
    permissionAbort.abort();
    notifyCancel();
    for (const waiter of [...stopWaiters]) waiter();
    if (!sessionId) killTree(child);
    else killTimer = setTimeout(() => killTree(child), GRACE_MS);
  };

  const decide = request.onPermission ?? ((permission: PermissionRequest): PermissionDecision =>
    request.role.autoApprove || SAFE_KINDS.has(permission.toolKind ?? "") ? "ALLOW_ONCE" : "SKIP");

  const app = client({ name: "nexus" });
  app.onRequest(methods.client.session.requestPermission, async (context): Promise<RequestPermissionResponse> => {
    const params: RequestPermissionRequest = context.params;
    const tool = params.toolCall;
    const permission: PermissionRequest = {
      reqId: String(context.requestId),
      sessionId: params.sessionId,
      toolName: safe.text(tool.name ?? tool.title ?? "unknown"),
      commandOrPath: safe.text(commandOrPath(tool)),
      toolKind: tool.kind ?? undefined,
      options: (params.options ?? []).map((option) => ({ optionId: option.optionId, name: option.name, kind: option.kind })),
    };
    request.onEvent?.({
      type: "permission_request",
      reqId: permission.reqId,
      toolName: permission.toolName,
      commandOrPath: permission.commandOrPath,
    }, safe.json(permission));
    // Race the operator against abort/timeout so a pending prompt can never hang the run.
    if (stopReason || !sessionId || sessionId !== params.sessionId) return { outcome: { outcome: "cancelled" } };
    const decision = await new Promise<PermissionDecision>((settled) => {
      const finish = (value: PermissionDecision) => { stopWaiters.delete(wait); settled(value); };
      const wait = () => finish("SKIP");
      stopWaiters.add(wait);
      Promise.resolve().then(() => decide(permission, permissionAbort.signal)).then(finish, () => finish("SKIP"));
    });
    if (decision !== "ALLOW_ONCE" && decision !== "ALLOW_SWARM" && decision !== "DENY") {
      if (!stopReason) cancelled = true;
      requestStop("permission skipped by operator");
      return { outcome: { outcome: "cancelled" } };
    }
    return { outcome: outcomeFor(decision, params.options ?? []) };
  });

  // Cover initialize, model selection and permission callbacks as well as prompting.
  const timer = setTimeout(() => requestStop(`timed out after ${request.timeoutMs} ms`), request.timeoutMs);
  const onAbort = () => { cancelled = true; requestStop("aborted"); };
  request.signal?.addEventListener("abort", onAbort, { once: true });
  if (request.signal?.aborted) onAbort();
  try {
    const stream = ndJsonStream(
      Writable.toWeb(child.stdin!),
      Readable.toWeb(child.stdout!) as ReadableStream<Uint8Array>,
    );
    const operation = app.connectWith(stream, async (connection) => {
      ctx = connection;
      const session = await connection.buildSession({ cwd: request.cwd, mcpServers: acpMcp(runMcp(request.role.cli, request)) }).start();
      try {
        sessionId = session.sessionId;
        if (stopReason) throw new Error(stopReason);
        request.onEvent?.({ type: "init", sessionId }, JSON.stringify({ sessionId }));
        let options = session.newSessionResponse.configOptions;
        if (request.role.model) {
          const model = options?.find((option) => option.category === "model" || option.id === "model");
          if (!model || model.type !== "select") throw new Error("ACP agent does not expose model selection");
          if (model.currentValue !== request.role.model) {
            const applied = await connection.request(methods.agent.session.setConfigOption, { sessionId, configId: model.id, value: request.role.model });
            if (!applied.configOptions.some((o) => o.id === model.id && o.currentValue === request.role.model))
              throw new Error(`ACP agent did not apply model ${request.role.model}`);
            options = applied.configOptions; // the effort levels on offer follow the model
          }
        }
        if (request.role.effort) {
          const effort = options?.find((option) => option.category === "thought_level" || option.id === "effort");
          if (!effort || effort.type !== "select") throw new Error("ACP agent does not expose an effort setting for this model");
          if (effort.currentValue !== request.role.effort) {
            const applied = await connection.request(methods.agent.session.setConfigOption, { sessionId, configId: effort.id, value: request.role.effort });
            if (!applied.configOptions.some((o) => o.id === effort.id && o.currentValue === request.role.effort))
              throw new Error(`ACP agent did not apply effort ${request.role.effort}`);
          }
        }

        let stop: StopReason | undefined;
        let response: PromptResponse | undefined;
        let costUsd: number | undefined;
        let usage: PromptUsage | undefined;

        if (stopReason) throw new Error(stopReason);
        void session.prompt(request.prompt); // the stop message arrives via nextUpdate()
        for (;;) {
          const next = await session.nextUpdate();
          if (next.kind === "stop") { stop = next.stopReason; response = next.response; break; }
          const update = next.update;
          if (update.sessionUpdate === "usage_update") {
            // usage_update is context size + cumulative cost, not token counts.
            if (update.cost && update.cost.currency === "USD") costUsd = update.cost.amount;
            continue;
          }
          const raw = update.sessionUpdate === "agent_thought_chunk" ? JSON.stringify({ sessionUpdate: update.sessionUpdate }) : safe.json(update);
          for (const event of eventsFor(update.sessionUpdate === "agent_thought_chunk" ? update : JSON.parse(raw))) {
            if (event.type === "text") streamed = (streamed + event.text).slice(-2_000_000);
            if (event.type === "tool" && event.call) event.call = track(event.call);
            request.onEvent?.(event, raw);
          }
        }
        usage = (response as (PromptResponse & { usage?: PromptUsage }) | undefined)?.usage;
        if (usage || costUsd !== undefined) {
          request.onEvent?.({
            type: "usage",
            inputTokens: usage?.inputTokens ?? 0,
            outputTokens: usage?.outputTokens ?? 0,
            cacheReadTokens: usage?.cachedReadTokens ?? 0,
            cacheWriteTokens: usage?.cachedWriteTokens ?? 0,
            costUsd,
          }, JSON.stringify({ usage, costUsd }));
        }

        let error: string | undefined;
        if (stopReason) error = stopReason; // aborted / timed out / permission skipped
        else if (stop === "end_turn") { /* success */ }
        else if (stop === "max_tokens") error = "output truncated (max tokens)";
        else if (stop === "cancelled") { cancelled = true; error = "cancelled"; }
        else if (stop === "refusal") error = "agent refused the task";
        else if (stop) error = `agent stopped (${stop})`; // max_turn_requests
        else error = exited("agent exited without a stop").message;

        const result: AcpResult = {
          ok: !error,
          text: safe.text(streamed),
          error,
          rateLimited: RATE_LIMIT.test(error ?? ""),
          cancelled,
        };
        request.onEvent?.(result.ok
          ? { type: "done" }
          : { type: "error", message: error!, rateLimited: result.rateLimited }, JSON.stringify(result));
        return result;
      } finally {
        session.dispose();
      }
    });
    return await Promise.race([operation, childClosed.then(() => { throw exited("agent exited without a stop"); })]);
  } catch (failure) {
    // A stop we already recorded beats the raw stream/protocol failure it caused.
    const message = safe.text(stopReason || (failure instanceof Error ? failure.message : String(failure)));
    return { ok: false, text: safe.text(streamed), error: message, rateLimited: RATE_LIMIT.test(message), cancelled };
  } finally {
    clearTimeout(timer);
    request.signal?.removeEventListener("abort", onAbort);
    clearTimeout(killTimer);
    permissionAbort.abort();
    killTree(child); // never leave an agent process behind
    request.onExit?.(exitCode);
  }
}
