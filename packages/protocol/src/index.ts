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
  // An added sign-in of that agent (/login). Absent: the computer's own.
  account: z.string().regex(/^[a-z0-9][a-z0-9_-]{0,23}$/).optional(),
  env: z.record(z.string(), z.string().regex(/^env:[A-Za-z_][A-Za-z0-9_]*$/, "use env:VARIABLE_NAME")).optional(),
  model: z.string().max(512).regex(/^[^\x00-\x1f\x7f]*$/, "invalid model ID").optional(),
  // Reasoning effort, in the CLI's own words (claude --effort, codex model_reasoning_effort, opencode variant).
  effort: z.string().regex(/^[A-Za-z0-9][A-Za-z0-9_.-]{0,63}$/, "invalid effort or model variant").optional(),
  instructions: z.string().optional(),
  paths: z.array(Glob).min(1).optional(),
  allowedTools: z.array(z.string()).optional(), // claude only
  autoApprove: z.boolean().optional(),
  readOnly: z.boolean().optional(),
  // qwen only (spec 2.4): --max-session-turns and --max-tool-calls.
  maxTurns: z.number().int().positive().optional(),
  maxToolCalls: z.number().int().positive().optional(),
  // Spec `4: for agents with native ACP prefer @agentclientprotocol/sdk over
  // stdout scraping, so roles can opt into the ACP transport per task.
  transport: z.enum(["headless", "acp"]).optional(),
}).refine((r) => Object.keys(r.env ?? {}).every((name) => credentialNames[r.cli].includes(name)),
  "unsupported credential name for this agent")
  .refine((r) => !r.effort || r.cli === "opencode" || /^[a-z]{1,20}$/.test(r.effort),
  "invalid effort for this agent")
  .refine((r) => r.transport !== "acp" || ["agy", "opencode", "kimi", "qwen"].includes(r.cli),
  "ACP requires agy, opencode, kimi or qwen");
export type RoleConfig = z.infer<typeof RoleConfig>;

/** Also a TOML bare key and a tool-name prefix, which every CLI accepts. */
export const ServerName = z.string().regex(/^[A-Za-z0-9_-]{1,64}$/, "use letters, digits, _ or -");
/** A server added to NEXUS itself. Secrets stay references, as in role configs. */
export const McpEntry = z.object({
  command: z.string().min(1).optional(),
  args: z.array(z.string()).optional(),
  env: z.record(z.string(), z.string().regex(/^env:[A-Za-z_][A-Za-z0-9_]*$/, "use env:VARIABLE_NAME")).optional(),
  url: z.url({ protocol: /^https?$/ }).refine((value) => {
    const url = URL.parse(value);
    return !!url && !url.username && !url.password && !url.hash &&
      ![...url.searchParams.keys()].some((key) => /(?:api[-_]?key|token|secret|password|authorization|signature|^key$)/i.test(key));
  }, "keep credentials out of the server URL").optional(),
}).refine((s) => !s.command !== !s.url, "give either a command or a URL");
export type McpEntry = z.infer<typeof McpEntry>;

export const Mode = z.enum(["plan", "accept", "auto"]);
export type Mode = z.infer<typeof Mode>;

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
  // Another agent takes over when one runs out of limit, before the local fallback.
  handover: z.boolean().default(true),
  // Another sign-in of the same agent takes over first, keeping its model.
  switchAccounts: z.boolean().default(true),
  // Set by the workspace for each run (Shift+Tab); "auto" also loosens the agents' own approvals.
  mode: Mode.default("plan"),
  // Context size in tokens at which agents summarise, or "off". Absent: each CLI's own setting.
  autoCompact: z.union([z.literal("off"), z.number().int().min(100_000).max(2_000_000)]).optional(),
  mcp: z.object({ servers: z.record(ServerName, McpEntry).default({}), shared: z.array(ServerName).default([]) })
    .default({ servers: {}, shared: [] }),
  // Names of skills given to agents that do not have them.
  skills: z.array(z.string().min(1).max(128)).default([]),
  plugins: z.array(z.string().min(1).max(128)).default([]),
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
  // Spec 2.4: git worktrees lack ignored files. Paths relative to the repository; `*` in the last part.
  bootstrapCopy: z.array(Glob).default([]),
  bootstrapLink: z.array(Glob).default([]),
  testCommand: z.string().optional(),
  // Spec `4: configurable auto-allow rules for safe reads inside the
  // cooperative PermissionBroker (tool names or ACP tool kinds).
  permissions: z.object({ autoAllowTools: z.array(z.string()).default([]) }).optional(),
  tui: z.object({ fullscreen: z.boolean().default(false), mouseClickExpand: z.boolean().default(false),
    hideThinking: z.boolean().default(false),
    quietStartup: z.boolean().default(false),
    autocompleteRows: z.number().int().min(3).max(12).default(7),
    wheelRows: z.number().int().min(1).max(10).default(3),
    toolDensity: z.enum(["compact", "balanced", "detailed"]).default("balanced") })
    .prefault({}),
  // `/voice`: holding Space records, and a model on this computer writes the words down.
  voice: z.boolean().default(false),
  theme: z.enum(["dark", "light", "mono"]).default("dark"),
  statusline: z.array(z.enum(["agents", "worktrees", "slots", "memory", "cpu", "usage", "context", "model", "cost", "branch"])).optional(),
  // The operator's own Ctrl+letter shortcuts for / commands. Ctrl+C and Ctrl+D keep their meaning.
  keys: z.record(z.string().regex(/^ctrl\+[bfgklnopqrtvxyz]$/, "use ctrl+ one of b f g k l n o p q r t v x y z"), z.string().startsWith("/")).default({}),
});
export type Config = z.infer<typeof Config>;

export interface PlanStep { id: string; title?: string; status: "pending" | "in_progress" | "completed" | "deleted" }

export interface ToolCall {
  id: string;
  kind: "Search" | "Read" | "Edit" | "Write" | "Delete" | "Bash" | "Tool";
  status: "running" | "completed" | "failed";
  title: string;
  rawCommand?: string;
  diff?: string;
  lineCount?: number;
  command?: string;
  summary?: string;
  output?: string;
  exitCode?: number;
  durationMs?: number;
  diffStats?: { added: number; removed: number };
  changes?: Array<{ path: string; kind: "add" | "update" | "delete"; added?: number; removed?: number; diff?: string }>;
  /** Set by the tool tracker while a call is running, for live elapsed time. */
  startedAt?: number;
}

/** A folded reasoning block in a chat turn. Text may be empty when a CLI keeps thoughts private. */
export interface ThinkingPart {
  type: "thinking";
  text: string;
  startedAt?: number;
  endedAt?: number;
}
export const isThinkingPart = (part: string | ToolCall | ThinkingPart): part is ThinkingPart =>
  typeof part !== "string" && (part as ThinkingPart).type === "thinking";

export type AgentEvent =
  | { type: "init"; sessionId?: string }
  | { type: "stderr"; text: string }
  | { type: "tool_result"; name: string; text: string }
  | { type: "text"; text: string }
  | { type: "thinking"; text: string }
  | { type: "tool"; name: string; call?: ToolCall }
  | { type: "permission_request"; reqId: string; toolName: string; commandOrPath: string }
  /** The agent's own todo list. `replace` sends the whole list, otherwise only the changed steps. */
  | { type: "plan"; replace?: boolean; steps: PlanStep[] }
  | { type: "usage"; inputTokens: number; outputTokens: number; cacheReadTokens: number; cacheWriteTokens: number; costUsd?: number }
  | { type: "quota"; window: string; utilization: number; resetsAt: number }
  | { type: "done"; text?: string }
  | { type: "error"; message: string; rateLimited: boolean };

export type TaskStatus =
  | "PENDING" | "WAIT_DEP" | "WAIT_SLOT" | "WAIT_PERM" | "RUNNING" | "RETRYING"
  | "DONE" | "FAILED" | "CANCELLED";

/** Spec `2.3 permission_requests.decision: PENDING until an operator answers. */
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
/** `note` is the agent's own one-line description of the change. */
export interface FileStat { path: string; added: number; removed: number; binary?: boolean; note?: string }
export interface TaskRecord extends TaskSpec {
  status: TaskStatus;
  cli: CliName;
  model?: string;
  effort?: string;
  /** The agent this one took over from after it ran out of limit. */
  replaced?: { cli: CliName; account?: string; model?: string; effort?: string };
  account?: string;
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
  /** The operator accepted a diff that left the task's paths. */
  approved?: boolean;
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
  /** Passed/total read from the test command's output, when it prints one. */
  testSummary?: string;
  config: Config;
}
export interface PendingPermission extends PermissionRequest {
  taskId: string;
  cwd: string;
}
export interface LogEntry { ts: number; event: AgentEvent; raw: string }
