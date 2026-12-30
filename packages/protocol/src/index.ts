import { z } from "zod";

export const CliName = z.enum(["claude", "codex", "agy", "opencode", "qwen", "kimi"]);
export type CliName = z.infer<typeof CliName>;

const Glob = z.string().min(1).max(512).refine((s) =>
  !/^(?:\/|[a-z]:)|\\|[\x00-\x1f]|(?:^|\/)(?:\.\.|\.git|\.worktrees)(?:\/|$)/i.test(s)
  && !!s.replace(/^\.\//, "").trim(), "expected a relative repository glob");
const RoleName = z.string().regex(/^[a-zA-Z0-9][a-zA-Z0-9._-]{0,63}$/);

export const TaskSpec = z.object({
  id: z.string().regex(/^[a-z0-9][a-z0-9_-]{0,40}$/i).refine((s) => s.toLowerCase() !== "integration", "reserved branch name"),
  title: z.string().min(1),
  role: RoleName,
  prompt: z.string().min(1),
  paths: z.array(Glob).min(1),
  dependsOn: z.array(z.string()).default([]),
});
export type TaskSpec = z.infer<typeof TaskSpec>;
export const Plan = z.object({ tasks: z.array(TaskSpec).min(1) });
export type Plan = z.infer<typeof Plan>;

/** Only credential destinations are mappable. Arbitrary process settings stay out of role configs. */
export const credentialNames: Record<CliName, readonly string[]> = {
  claude: ["ANTHROPIC_API_KEY", "ANTHROPIC_AUTH_TOKEN"],
  codex: ["OPENAI_API_KEY", "CODEX_API_KEY"],
  agy: ["GEMINI_API_KEY", "GOOGLE_API_KEY"],
  opencode: ["OPENAI_API_KEY", "ANTHROPIC_API_KEY", "GEMINI_API_KEY", "OPENROUTER_API_KEY", "OPENCODE_API_KEY"],
  qwen: ["DASHSCOPE_API_KEY", "OPENAI_API_KEY", "QWEN_API_KEY", "OPENROUTER_API_KEY"],
  kimi: ["KIMI_API_KEY", "MOONSHOT_API_KEY"],
};

export const RoleConfig = z.object({
  cli: CliName,
  env: z.record(z.string(), z.string().regex(/^env:[A-Za-z_][A-Za-z0-9_]*$/, "use env:VARIABLE_NAME")).optional(),
  model: z.string().optional(),
  instructions: z.string().optional(),
  paths: z.array(Glob).min(1).optional(),
  allowedTools: z.array(z.string()).optional(), // claude only
  autoApprove: z.boolean().optional(),
  readOnly: z.boolean().optional(),
  // Spec §4: for agents with native ACP prefer @agentclientprotocol/sdk over
  // stdout scraping, so roles can opt into the ACP transport per task.
  transport: z.enum(["headless", "acp"]).optional(),
}).refine((r) => Object.keys(r.env ?? {}).every((name) => credentialNames[r.cli].includes(name)),
  "unsupported credential name for this agent")
  .refine((r) => r.transport !== "acp" || ["opencode", "kimi", "qwen"].includes(r.cli),
  "ACP requires opencode, kimi or qwen");
export type RoleConfig = z.infer<typeof RoleConfig>;

const Parallel = z.number().int().positive();
const Budget = z.object({ tokens: z.number().int().positive().optional(), usd: z.number().positive().optional() });
export const Config = z.object({
  enabledAgents: z.array(CliName).min(1).optional(),
  planner: RoleConfig.default({ cli: "claude" }),
  roles: z.record(RoleName, RoleConfig).default({
    backend: { cli: "claude" },
    frontend: { cli: "claude" },
    database: { cli: "claude" },
    tester: { cli: "opencode" },
    docs: { cli: "opencode" },
    reviewer: { cli: "claude", readOnly: true },
  }),
  fallback: RoleConfig.optional(),
  llamaEndpoint: z.url({ protocol: /^https?$/ }).refine((s) => {
    const url = new URL(s);
    return !url.username && !url.password && !url.search && !url.hash;
  }, "expected an HTTP endpoint without credentials, query or fragment").optional(),
  maxRetries: z.number().int().min(0).max(10).default(0),
  retryDelayMs: z.number().int().positive().default(1000),
  autoResume: z.boolean().default(false),
  autoMerge: z.boolean().optional(),
  autoCleanup: z.boolean().default(true),
  budgets: z.partialRecord(CliName, Budget).default({}),
  cliLimits: z.partialRecord(CliName, z.union([Parallel, z.object({ maxParallel: Parallel })])
    .transform((v) => typeof v === "number" ? v : v.maxParallel)).default({}),
  maxWorkers: z.number().int().positive().default(4),
  taskTimeoutMs: z.number().int().positive().max(2_147_483_647).default(600_000),
  bootstrapCommand: z.string().optional(),
  testCommand: z.string().optional(),
  // Spec §4: configurable auto-allow rules for safe reads inside the
  // cooperative PermissionBroker (tool names or ACP tool kinds).
  permissions: z.object({ autoAllowTools: z.array(z.string()).default([]) }).optional(),
});
export type Config = z.infer<typeof Config>;

export type AgentEvent =
  | { type: "init"; sessionId?: string }
  | { type: "stderr"; text: string }
  | { type: "tool_result"; name: string; text: string }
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

export type PermissionAnswer = Exclude<PermissionDecision, "PENDING">;
export type RunStatus = "RUNNING" | "READY" | "MERGED" | "FAILED" | "CANCELLED" | "REVIEWING";
export interface FileStat { path: string; added: number; removed: number; binary?: boolean }
export interface TaskRecord extends TaskSpec {
  status: TaskStatus;
  cli: CliName;
  model?: string;
  branch?: string;
  worktree?: string;
  from?: string;
  commit?: string;
  pid?: number;
  exitCode?: number;
  detail?: string;
  startedAt?: number;
  updatedAt: number;
  files: FileStat[];
  input: number;
  output: number;
  cost?: number;
}
export interface RunRecord {
  runId: string;
  root: string;
  base: string;
  baseCommit: string;
  integrationBranch: string;
  integration: string;
  head: string;
  goal: string;
  status: RunStatus;
  createdAt: number;
  finishedAt?: number;
  ownerPid: number;
  tasks: TaskRecord[];
  error?: string;
  tests: "unconfigured" | "pending" | "passed" | "failed";
  config: Config;
}
export interface PendingPermission extends PermissionRequest {
  taskId: string;
  cwd: string;
}
export interface LogEntry { ts: number; event: AgentEvent; raw: string }
