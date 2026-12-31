import { execFile, type ChildProcess } from "node:child_process";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { credentialNames, type CliName, type Config, type RoleConfig } from "@nexus/protocol";
import { llamaRoot, LLAMA_ENDPOINT } from "./llama.ts";
import { storedKeys } from "./keys.ts";
import { accountEnv } from "./profiles.ts";
import { codexMcp, mcpFor, opencodeMcp, type McpServer } from "./mcp.ts";

const ENV_ALLOW = /^(PATH|PATHEXT|COMSPEC|HOME|USER|LOGNAME|SHELL|TERM|TEMP|TMP|TMPDIR|LANG|LC_.*|XDG_.*|SystemRoot|APPDATA|LOCALAPPDATA|USERPROFILE)$/i;
const ENV_PER_CLI: Record<CliName, RegExp> = {
  claude: /^(ANTHROPIC_|CLAUDE_CONFIG_DIR)/,
  opencode: /^OPENCODE_/,
  codex: /^(OPENAI_|CODEX_)/,
  agy: /^(GEMINI_API_KEY|GOOGLE_API_KEY|ANTIGRAVITY_)/,
  kimi: /^(KIMI_|MOONSHOT_)/,
  qwen: /^(QWEN_|DASHSCOPE_|OPENROUTER_|OPENAI_|EXO_)/,
};

/** The env an agent child sees: generic vars plus the ones that CLI needs. */
export function childEnv(cli?: CliName, source = process.env, account?: string): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = Object.fromEntries(Object.entries(source).filter(([k]) => ENV_ALLOW.test(k) || cli && ENV_PER_CLI[cli].test(k)));
  if (!cli) return env;
  if (account) {
    // An added account is its own sign-in: a key from the shell or from main would override it.
    for (const name of credentialNames[cli]) delete env[name];
    Object.assign(env, accountEnv(cli, account));
  }
  // What the operator pasted at /login, for this agent and account only.
  return { ...env, ...storedKeys(cli, account) };
}

/** Redact the actual child credentials even when an error repeats an unlabelled, opaque key. */
export function protectOutput(cli: CliName, env: NodeJS.ProcessEnv, servers: McpServer[]) {
  const values = [...credentialNames[cli].map((name) => env[name]), ...servers.flatMap((server) => [
    ...Object.values(server.env ?? {}), ...Object.values(server.headers ?? {}), ...(server.forward ?? []).map((name) => env[name]),
  ])].filter((value): value is string => !!value && value.length >= 8);
  const secrets = [...new Set(values)].sort((a, b) => b.length - a.length);
  function text(value: string) {
    for (const key of secrets) value = value.replaceAll(key, "[redacted]");
    return value;
  }
  // Several CLIs emit thought blocks and public text together in one JSON line.
  // Preserve public fields for the raw view, dropping the private blocks in their entirety.
  function json(value: unknown) {
    return JSON.stringify(value, (key, child) => {
      if (/^(?:thinking|reasoning|reasoning_content|redacted_thinking|signature)$/i.test(key)) return;
      if (child && typeof child === "object" && /^(?:thinking|redacted_thinking|reasoning)$/.test(child.type)) return { type: child.type };
      return typeof child === "string" ? text(child) : child;
    });
  }
  return { text, json };
}

export function localProvider(role: RoleConfig, endpoint = LLAMA_ENDPOINT) {
  if (role.cli !== "opencode" || !role.model?.startsWith("nexus-local/")) return;
  const model = role.model.slice("nexus-local/".length);
  if (!model) throw new Error("Select a local llama.cpp model");
  return { endpoint, model };
}

export interface ProcessOptions {
  onSpawn?: (pid: number) => void;
  onExit?: (code: number | null) => void;
  dataDir?: string;
  local?: { endpoint: string; model: string };
  /** Shared MCP servers to hand to this run. */
  mcp?: McpServer[];
  autoCompact?: Config["autoCompact"];
  /** Auto mode: let the agent's own approval logic decide instead of only accepting edits. */
  auto?: boolean;
}

/** A read-only run gets no servers: an MCP tool can write wherever it likes. */
export function runMcp(cli: CliName, request: ProcessOptions & { role?: RoleConfig }): McpServer[] {
  if (request.role?.readOnly || request.local) return [];
  return mcpFor(cli, request.mcp, request.role?.transport);
}

export function agentEnv(cli: CliName, request: ProcessOptions & { role?: RoleConfig }) {
  const account = request.role?.cli === cli ? request.role.account : undefined;
  const env = childEnv(cli, undefined, account);
  // A role's env references belong to the main sign-in.
  if (request.role?.cli === cli && !request.local && !account) {
    for (const [name, ref] of Object.entries(request.role.env ?? {})) {
      if (!credentialNames[cli].includes(name) || !ref.startsWith("env:"))
        throw new Error(`Invalid credential reference for ${cli}`);
      const value = process.env[ref.slice(4)];
      if (!value) throw new Error(`Missing ${ref} for ${cli}`);
      env[name] = value;
    }
  }
  if (cli === "opencode") env.OPENCODE_PURE = "true";
  const servers = runMcp(cli, request);
  const { autoCompact } = request;
  if (cli === "claude" && autoCompact) {
    if (autoCompact === "off") env.DISABLE_AUTO_COMPACT = "1";
    else env.CLAUDE_CODE_AUTO_COMPACT_WINDOW = String(autoCompact);
  }
  // ACP agents get their servers in session/new.
  if (request.role?.transport !== "acp") {
    if (cli === "codex") Object.assign(env, codexMcp(servers).env);
    const extra = {
      ...(servers.length ? { mcp: opencodeMcp(servers) } : {}),
      ...(autoCompact === "off" ? { compaction: { auto: false } } : {}),
    };
    if (cli === "opencode" && !request.local && Object.keys(extra).length) env.OPENCODE_CONFIG_CONTENT = JSON.stringify(extra);
  }
  if (request.dataDir) env.NEXUS_DATA = request.dataDir;
  if (request.local && cli === "opencode") {
    const { endpoint, model } = request.local;
    // Only this child gets the local provider. Never persist a user config override.
    env.OPENCODE_CONFIG_CONTENT = JSON.stringify({
      provider: { "nexus-local": {
        npm: "@ai-sdk/openai-compatible", name: "Local llama.cpp",
        options: { baseURL: llamaRoot(endpoint) + "/v1" },
        models: { [model]: { name: model } },
      } },
      model: `nexus-local/${model}`,
      enabled_providers: ["nexus-local"],
      // Each of these costs thousands of prompt tokens a small model does not have.
      permission: { skill: "deny", websearch: "deny", webfetch: "deny", task: "deny", question: "deny" },
      tools: { skill: false, websearch: false, webfetch: false, task: false, subagent: false, question: false },
    });
    // The operator's global plugins, MCP servers and skill catalogues are for cloud models: with
    // them one tiny task was a 97k-token request. This child only needs the provider above.
    env.OPENCODE_DISABLE_CLAUDE_CODE = "true";
    env.XDG_CONFIG_HOME = join(request.dataDir ?? tmpdir(), "local-agent-config");
  }
  return env;
}

/** Kills the whole tree; the child must have been spawned detached on POSIX. */
export function killTree(child: ChildProcess, graceMs = 2000) {
  const close = () => {
    child.stdin?.destroy();
    child.stdout?.destroy();
    child.stderr?.destroy();
  };
  if (!child.pid) return close();
  if (process.platform === "win32") {
    execFile("taskkill", ["/PID", String(child.pid), "/T", "/F"], close);
    return;
  }
  const signal = (name: NodeJS.Signals | 0) => { try { return process.kill(-child.pid!, name); } catch { return false; } };
  if (!signal("SIGTERM")) return close();
  child.stdin?.destroy();
  // A grandchild can hold a pipe open even when its parent exits promptly.
  const timer = setInterval(() => {
    if (!signal(0)) { clearInterval(timer); clearTimeout(deadline); close(); }
  }, 50);
  const deadline = setTimeout(() => {
    clearInterval(timer);
    signal("SIGKILL");
    close();
  }, graceMs);
}
