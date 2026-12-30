import { z } from "zod";

export const CliName = z.enum(["claude", "opencode", "codex", "qwen"]);
export type CliName = z.infer<typeof CliName>;

export const TaskSpec = z.object({
  id: z.string().regex(/^[a-z0-9][a-z0-9_-]{0,40}$/i),
  title: z.string(),
  role: z.string(),
  prompt: z.string(),
  paths: z.array(z.string()).min(1),
  dependsOn: z.array(z.string()).default([]),
});
export type TaskSpec = z.infer<typeof TaskSpec>;
export const Plan = z.object({ tasks: z.array(TaskSpec).min(1) });
export type Plan = z.infer<typeof Plan>;

export const RoleConfig = z.object({
  cli: CliName,
  model: z.string().optional(),
  instructions: z.string().optional(),
  paths: z.array(z.string()).optional(),
  allowedTools: z.array(z.string()).optional(), // claude only
  autoApprove: z.boolean().optional(), // opencode --auto; explicit opt-in
  // Spec §4: for agents with native ACP prefer @agentclientprotocol/sdk over
  // stdout scraping, so roles can opt into the ACP transport per task.
  transport: z.enum(["headless", "acp"]).optional(),
});
export type RoleConfig = z.infer<typeof RoleConfig>;

export const Config = z.object({
  planner: RoleConfig.default({ cli: "claude" }),
  roles: z.record(z.string(), RoleConfig).default({
    backend: { cli: "claude" },
    frontend: { cli: "claude" },
    tester: { cli: "opencode" },
    docs: { cli: "opencode" },
  }),
  fallback: RoleConfig.optional(),
  cliLimits: z.partialRecord(CliName, z.number().int().positive()).default({}),
  maxWorkers: z.number().int().positive().default(4),
  taskTimeoutMs: z.number().int().positive().default(600_000),
  bootstrapCommand: z.string().optional(),
  testCommand: z.string().optional(),
  // Spec §4: configurable auto-allow rules for safe reads inside the
  // cooperative PermissionBroker (tool names or ACP tool kinds).
  permissions: z.object({ autoAllowTools: z.array(z.string()).default([]) }).optional(),
});
export type Config = z.infer<typeof Config>;

export type AgentEvent =
  | { type: "text"; text: string }
  | { type: "thinking"; text: string }
  | { type: "tool"; name: string }
  | { type: "permission_request"; reqId: string; toolName: string; commandOrPath: string }
  | { type: "usage"; inputTokens: number; outputTokens: number; cacheReadTokens: number; cacheWriteTokens: number; costUsd?: number }
  | { type: "quota"; window: string; utilization: number; resetsAt: number }
  | { type: "done"; text?: string }
  | { type: "error"; message: string; rateLimited: boolean };

export type TaskStatus =
  | "PENDING" | "WAIT_DEP" | "WAIT_SLOT" | "WAIT_PERM" | "RUNNING" | "RETRYING"
  | "DONE" | "FAILED" | "CANCELLED";

/** Spec §2.3 permission_requests.decision: PENDING until an operator answers. */
export type PermissionDecision = "PENDING" | "ALLOW_ONCE" | "ALLOW_SWARM" | "DENY" | "SKIP";

export type PermissionOptionKind = "allow_once" | "allow_always" | "reject_once" | "reject_always";

export interface PermissionOption {
  optionId: string;
  name: string;
  kind: PermissionOptionKind;
}

/** One session/request_permission round-trip as the broker and audit table see it. */
export interface PermissionRequest {
  reqId: string;
  sessionId?: string;
  /** The tool the agent wants to run (modal line 1: requesting worker's tool). */
  toolName: string;
  /** Exact command or file path the agent wants to act on (modal line 2). */
  commandOrPath: string;
  /** ACP ToolKind (read/edit/execute/...); drives the safe-read auto-allow rule. */
  toolKind?: string;
  options: PermissionOption[];
}
