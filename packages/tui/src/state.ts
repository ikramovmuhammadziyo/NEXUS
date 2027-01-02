import { toolState, type ToolView } from "./tools-view.ts";
import type { AgentHealth, LlamaStatus, McpServer, ModelList, Plugin, Skill } from "@nexus/adapters";
import type { EngineSnapshot } from "@nexus/core";
import { CliName, type Config, type LogEntry, type Mode, type Plan, type RoleConfig, type TaskRecord } from "@nexus/protocol";
import type { MemoryRow, UsageSummary } from "@nexus/storage";
import { glyphs } from "./cells.ts";

export type Screen = "onboarding" | "home" | "settings" | "models" | "roles" | "limits" | "plan" | "status" | "logs" |
  "agents" | "usage" | "merge" | "memory" | "help" | "mcp" | "skills" | "plugins" | "btw" | "accounts" | "runs" | "page";

export const commands = [
  ["goal", "[objective]", "Plan work and run agents in parallel"],
  ["settings", "[roles|limits]", "Configure roles, limits and TUI settings"],
  ["agents", "[list|status]", "Inspect CLI agents and local models"],
  ["status", "[active]", "View progress across all workers"],
  ["logs", "[worker_id]", "Follow a worker’s output and diff"],
  ["usage", "[agent|stats]", "View tokens, quotas and local budgets"],
  ["merge", "[run_id]", "Verify, review diffs and merge the run"],
  ["login", "[agent]", "Sign agents in or add an API key"],
  ["chat", "[message]", "Continue the conversation in this workspace"],
  ["compact", "[focus]", "Summarize the conversation and continue from it"],
  ["undo", "", "Take back the last message"],
  ["session", "", "Show current chat, agents and reported tokens"],
  ["name", "<name>", "Name this conversation in /resume"],
  ["hotkeys", "", "Open keyboard shortcuts"],
  ["clone", "", "Copy the chat at its current position (/fork)"],
  ["tree", "[chat_id]", "Choose a message to fork from"],
  ["thinking", "[level]", "Set model effort or restore default"],
  ["reload", "", "Reload settings, skills, agents and models"],
  ["import", "<path>", "Open a NEXUS JSONL transcript as a new chat"],
  ["fork", "[turn]", "Continue in a copy of this conversation"],
  ["logout", "[agent]", "Sign an agent out"],
  ["model", "", "Choose which model each agent and role uses"],
  ["plan", "[goal]", "Plan first, then approve"],
  ["stop", "[task_id]", "Stop running agents"],
  ["diff", "[run_id|working]", "Show what changed"],
  ["review", "[run_id]", "Another agent reviews the change"],
  ["security-review", "[run_id]", "Look for security faults"],
  ["verify", "[run_id]", "An agent builds and tests the change"],
  ["simplify", "[run_id]", "Plan a cleanup of a merged change"],
  ["resume", "[id]", "Continue a chat or open a past run"],
  ["rename", "[name]", "Name the current run"],
  ["archive", "[run_id]", "Hide a run from /resume"],
  ["delete", "[run_id]", "Remove a run and its worktrees"],
  ["rewind", "", "Revert the last NEXUS merge"],
  ["memory", "[add note]", "Read or write the shared project memory"],
  ["btw", "question", "Ask a side question without interrupting the work"],
  ["copy", "", "Copy what is on screen"],
  ["export", "[run_id] | chat [path]", "Save current chat as HTML or export a run"],
  ["mcp", "", "Share MCP servers between agents"],
  ["skills", "[search]", "Share skills between agents"],
  ["plugins", "[search]", "Share plugins between agents"],
  ["hooks", "", "List the hooks that will run"],
  ["permissions", "", "What agents may do unasked"],
  ["init", "", "Write AGENTS.md and CLAUDE.md"],
  ["doctor", "", "Check agents, git and storage"],
  ["autocompact", "[200k|off|auto]", "Set when agents summarize a long context"],
  ["mode", "[plan|accept|auto]", "Switch mode (also Shift+Tab)"],
  ["theme", "[dark|light|mono]", "Change colours"],
  ["statusline", "", "Choose what the status line shows"],
  ["keymap", "", "Keyboard shortcuts and your own"],
  ["voice", "[on|off]", "Dictate: hold Space and speak"],
  ["clear", "", "Drop the plan and start fresh"],
  ["new", "", "Same as /clear"],
  ["detach", "", "Leave this swarm running and reconnect later"],
  ["help", "", "Show keyboard shortcuts and commands"],
  ["exit", "", "Close the terminal workspace"],
];

export const roleLabels: Record<string, string> = {
  planner: "Planner / Architect", backend: "Backend & API", frontend: "Frontend & UI",
  database: "Database & Migrations", tester: "Tester / QA", docs: "Docs & Refactor", reviewer: "Security & Reviewer",
};

export class Editor {
  value = "";
  cursor = 0;
  set(s: string) { this.value = s; this.cursor = s.length; }
  insert(s: string) {
    this.value = this.value.slice(0, this.cursor) + s + this.value.slice(this.cursor);
    this.cursor += s.length;
  }
  move(amount: number) {
    const s = amount < 0 ? this.value.slice(0, this.cursor) : this.value.slice(this.cursor);
    const glyph = amount < 0 ? glyphs(s).at(-1) : glyphs(s)[0];
    this.cursor += amount * (glyph?.length ?? 0);
  }
  remove(backwards: boolean) {
    const pos = this.cursor;
    this.move(backwards ? -1 : 1);
    const start = Math.min(pos, this.cursor);
    this.value = this.value.slice(0, start) + this.value.slice(Math.max(pos, this.cursor));
    this.cursor = start;
  }
  /** Move between logical lines of a multi-line prompt, keeping the column when possible. */
  moveVertical(direction: -1 | 1) {
    const value = this.value;
    const start = this.cursor > 0 ? value.lastIndexOf("\n", this.cursor - 1) + 1 : 0;
    const endAt = value.indexOf("\n", this.cursor);
    const end = endAt === -1 ? value.length : endAt;
    const column = this.cursor - start;
    if (direction < 0) {
      if (start === 0) return false;
      const previousEnd = start - 1;
      const previousStart = previousEnd > 0 ? value.lastIndexOf("\n", previousEnd - 1) + 1 : 0;
      this.cursor = previousStart + Math.min(column, previousEnd - previousStart);
    } else {
      if (end === value.length) return false;
      const nextStart = end + 1;
      const nextEndAt = value.indexOf("\n", nextStart);
      const nextEnd = nextEndAt === -1 ? value.length : nextEndAt;
      this.cursor = nextStart + Math.min(column, nextEnd - nextStart);
    }
    return true;
  }
}

export class Ring<T> {
  private items: T[] = [];
  private index = 0;
  private capacity: number;
  constructor(capacity = 2000) { this.capacity = capacity; }
  add(item: T) {
    this.items[this.index] = item;
    this.index = (this.index + 1) % this.capacity;
  }
  values() { return this.items.length < this.capacity ? this.items.slice() : [...this.items.slice(this.index), ...this.items.slice(0, this.index)]; }
}

export interface Dialog {
  title: string;
  help?: string;
  field: Editor;
  placeholder?: string;
  options?: string[];
  custom?: boolean;
  /** The typed value is a credential: show dots. */
  secret?: boolean;
  index: number;
  accept: (input: string) => void;
}
/** A scrollable page of text: a diff, a review, a list. */
export interface Page {
  title: string;
  lines: string[];
  /** Still being written by an agent. */
  busy?: string;
  diff?: boolean;
  hint?: string;
  keys?: Record<string, () => void>;
  /** A check that finished while another screen was up. */
  unread?: string;
}

export interface Workspace extends ToolView {
  /** What `/voice` is doing right now, and how far the model download is. */
  voice?: import("./voice.ts").VoiceStatus;
  voiceDownload?: number;
  queued: string[];
  accounts?: import("@nexus/adapters").Account[];
  runs?: (import("@nexus/core").PastRun | ReturnType<import("@nexus/storage").Store["chats"]>[number])[];
  archived?: boolean;
  page?: Page;
  root: string;
  branch: string;
  /** `origin` URL with any credentials removed. */
  remote?: string;
  configPath: string;
  config: Config;
  draft?: Config;
  screen: Screen;
  previous: Screen;
  prompt: Editor;
  palette: number;
  completion: string[];
  dialog?: Dialog;
  agents: AgentHealth[];
  /** Model lists, read from each CLI when first needed. */
  models: Partial<Record<CliName, ModelList>>;
  llama?: LlamaStatus;
  host?: string;
  scanning: boolean;
  enabled: Set<CliName>;
  usage: UsageSummary[];
  savings?: { tokens: number; usd?: number };
  dollars: boolean;
  memory: MemoryRow[];
  worktrees: number;
  warnings: string[];
  goal: string;
  plan?: Plan;
  routing?: Config;
  planWarnings: string[];
  planning: boolean;
  engine: EngineSnapshot;
  persistent: boolean;
  mode: Mode;
  /** Highlighted answer under a plan, and what the operator has asked to change so far. */
  choice: number;
  feedback: string[];
  servers?: McpServer[];
  skills?: Skill[];
  plugins?: Plugin[];
  aside?: { question: string; by: string; answer?: string; error?: string };
  logs: Map<string, Ring<LogEntry>>;
  diff: string;
  diffOnly: boolean;
  raw: boolean;
  search: string;
  selected: number;
  field: number;
  /** Remembered option in the `/settings` picker when returning from a sub-screen. */
  settingsFocus: number;
  worker: number;
  scroll: number;
  /** Whether the workspace checkout has uncommitted changes. */
  dirty: boolean;
  chatId?: string;
  chat: import("@nexus/storage").ChatMessage[];
  permScroll: number;
  folded: Set<string>;
  notice: string;
  error: string;
  now: number;
  cpu?: number;
  rss: number;
}
export function workspace(root: string, branch: string, configPath: string, config: Config): Workspace {
  return {
    root, branch, configPath, config, screen: "home", previous: "home", prompt: new Editor(), palette: 0, completion: [],
    agents: [], models: {}, scanning: true, enabled: new Set(config.enabledAgents ?? CliName.options),
    usage: [], dollars: false, memory: [], worktrees: 0, warnings: [],
    goal: "", planWarnings: [], planning: false, engine: { busy: false, pending: [] }, persistent: false, mode: "plan", choice: 0, feedback: [],
    logs: new Map(), diff: "", diffOnly: false, raw: false, search: "", selected: 0, field: 0, settingsFocus: 0, worker: 0,
    ...toolState(), queued: [], chat: [], scroll: 0, dirty: false, permScroll: 0, folded: new Set(), notice: "", error: "", now: Date.now(), rss: process.memoryUsage().rss,
  };
}

export const statuslineItems = ["agents", "worktrees", "slots", "memory", "cpu", "usage", "context", "model", "cost", "branch"] as const;
export type StatuslineItem = (typeof statuslineItems)[number];
export const defaultStatusline: readonly StatuslineItem[] = ["agents", "worktrees", "slots", "memory", "cpu", "usage", "context", "branch"];

export const builtInRoles = ["planner", "backend", "frontend", "database", "tester", "docs", "reviewer"];

export function roles(config: Config): Array<[string, RoleConfig]> {
  return [["planner", config.planner], ...Object.entries(config.roles)];
}
export const active = (t: TaskRecord) => t.status === "RUNNING" || t.status === "WAIT_PERM";
export const enabled = (config: Config, cli: CliName) => !config.enabledAgents || config.enabledAgents.includes(cli);
export const shownRoles = (config: Config, cli: CliName) =>
  roles(config).filter(([, role]) => role.cli === cli).map(([name]) => name[0].toUpperCase() + name.slice(1));
export const selectedTask = (ui: Workspace) => ui.engine.run?.tasks[ui.worker];
export const agentIds = (ui: Workspace) => ui.agents.filter((a) => enabled(ui.config, a.cli) && a.path).map((a) => a.cli);
export const choices = (dialog: Dialog) => dialog.options?.filter((o) => o.toLowerCase().includes(dialog.field.value.toLowerCase())) ?? [];
export const slashMatches = (ui: Workspace) => {
  if (!/^\/[a-z-]*$/i.test(ui.prompt.value)) return [];
  const typed = ui.prompt.value.slice(1).toLowerCase();
  // The command typed in full comes first: Enter on "/mode" must not open /model.
  return commands.filter(([name]) => name.startsWith(typed)).sort((a, b) => Number(b[0] === typed) - Number(a[0] === typed));
};
export const clamp = (n: number, length: number) => Math.max(0, Math.min(n, length - 1));
