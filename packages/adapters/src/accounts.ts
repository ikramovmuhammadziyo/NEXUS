import { execFile } from "node:child_process";
import { homedir } from "node:os";
import { join } from "node:path";
import { stripVTControlCharacters } from "node:util";
import { CliName, credentialNames } from "@nexus/protocol";
import type { AgentHealth } from "./discovery.ts";
import { readJson } from "./mcp.ts";
import { childEnv } from "./proc.ts";
import { resolveSpawn } from "./windows.ts";
import { storedKeys, validateKey } from "./keys.ts";
import { accountDir, hasOwnSignIn } from "./profiles.ts";

export interface LoginMethod {
  label: string;
  /** Arguments for the CLI's own interactive login, run with the terminal handed over. */
  args?: string[];
  /** The variable a pasted key becomes; NEXUS keeps it unless `stdin` says the CLI does. */
  key?: string;
  /** The CLI takes the key on stdin and stores it itself. */
  stdin?: string[];
  note?: string;
  /** Native setup when a provider must be registered inside the agent. */
  instruction?: string;
}

const pasteKey = (key: string, label = "Paste an API key") => ({ label: `${label} (${key})`, key, note: "Kept by NEXUS in keys.json (mode 0600)" });

export const loginMethods: Record<CliName, LoginMethod[]> = {
  claude: [
    { label: "Sign in with a Claude subscription", args: ["auth", "login", "--claudeai"] },
    { label: "Sign in with a Console account (API billing)", args: ["auth", "login", "--console"] },
    pasteKey("ANTHROPIC_API_KEY"),
  ],
  codex: [
    { label: "Sign in with ChatGPT", args: ["login"] },
    { label: "Paste an API key (codex stores it)", key: "OPENAI_API_KEY", stdin: ["login", "--with-api-key"] },
  ],
  opencode: [{ label: "Connect a provider (opencode asks which, and for its key)", args: ["auth", "login"] }],
  qwen: [
    { label: "Open qwen here and type /auth", args: [], instruction: "Type /auth in Qwen, then exit to come back." },
    pasteKey("DASHSCOPE_API_KEY", "DashScope key"),
    pasteKey("OPENROUTER_API_KEY", "OpenRouter key"),
    pasteKey("OPENAI_API_KEY", "OpenAI-compatible key"),
  ],
  agy: [{ label: "Sign in with Google", args: ["login"] }, pasteKey("GEMINI_API_KEY")],
  kimi: [
    { label: "Sign in with a Kimi account", args: ["login"] },
    // Kimi 2.x does not read KIMI_API_KEY without an api_key_env provider binding.
    { label: "Connect an API key in Kimi with /provider", args: [], instruction: "Type /provider in Kimi, then exit to come back." },
  ],
};

/** Arguments for the CLI's own sign-out, where it has one. */
export const logoutArgs: Partial<Record<CliName, string[]>> = {
  claude: ["auth", "logout"], codex: ["logout"], opencode: ["auth", "logout"], agy: ["logout"],
};

export interface Account {
  cli: CliName;
  state: "signed in" | "configured" | "not signed in" | "unknown" | "not installed";
  detail: string;
  /** Variable names NEXUS holds a key for; never the values. */
  keys: string[];
  /** An added sign-in; absent for the computer's own. */
  account?: string;
  /** Filled in where the CLI reports its limits. */
  limits?: Array<{ window: string; utilization: number; resetsAt: number }>;
  /** An added sign-in of the subscription the first one already uses. */
  same?: boolean;
}

const run = (cli: CliName, args: string[], account?: string, timeout = 20_000) => new Promise<{ code: number; output: string }>((done) => {
  const program = resolveSpawn(cli, args);
  const child = execFile(program.cmd, program.args, { env: childEnv(cli, undefined, account), timeout, killSignal: "SIGKILL", maxBuffer: 256 * 1024, windowsHide: true },
    (error, stdout, stderr) => done({ code: error ? Number(error.code ?? -1) || -1 : 0, output: stdout + "\n" + stderr }));
  child.stdin?.end();
});

/** What each agent says about its own sign-in. Only method names are read, never a credential. */
export async function accountStatus(health: AgentHealth, home = homedir(), name?: string): Promise<Account> {
  const cli = health.cli;
  const keys = Object.keys(storedKeys(cli, name));
  const account = (state: Account["state"], detail: string): Account => ({ cli, state, detail, keys, ...(name ? { account: name } : {}) });
  if (!health.path) return account("not installed", "install the CLI first");
  if (keys.length && cli !== "codex" && cli !== "opencode" && cli !== "kimi")
    return account("configured", "API key kept by NEXUS · not verified");
  // agy and kimi keep one sign-in per computer, so an added account of theirs is only its key.
  if (name && !hasOwnSignIn(cli)) return account("not signed in", "add an API key");
  if (cli === "opencode") {
    const { code, output } = await run(cli, ["auth", "list"], name);
    const lines = stripVTControlCharacters(output).split("\n").map((s) => s.trim()).filter((s) => s && !s.startsWith("Warning"));
    if (code) return account("unknown", "opencode auth list failed");
    if (lines.some((s) => /no authenticated|\b0 credentials\b/i.test(s)) || !lines.length)
      return account("not signed in", "free models work without an account");
    const stored = lines.filter((s) => /\bstored$/i.test(s)).length;
    if (stored || lines.some((s) => /\b[1-9]\d* credentials?\b/i.test(s)))
      return account("configured", stored ? `${stored} saved integration${stored === 1 ? "" : "s"}` : "provider credentials saved");
    return account("unknown", "unrecognized response from opencode auth list");
  }
  if (cli === "qwen") {
    const settings = readJson(join(name ? accountDir(cli, name) : process.env.QWEN_HOME || join(home, ".qwen"), "settings.json"));
    const type = settings.security?.auth?.selectedType;
    const ambient = !name && credentialNames.qwen.some((key) => process.env[key]);
    return type || ambient ? account("configured", type ? "auth method selected in Qwen" : "key in the environment")
      : account("not signed in", "no auth type or key");
  }
  if (cli === "kimi") return account("unknown", "kimi reports no sign-in state");
  if (name) {
    const { code } = await run(cli, cli === "claude" ? ["auth", "status"] : ["login", "status"], name);
    return code === 0 ? account("signed in", "the CLI reports it") : account("not signed in", "the CLI reports no login");
  }
  if (health.auth === "verified") return account("signed in", "the CLI reports it");
  return health.auth === "missing" ? account("not signed in", "the CLI reports no login") : account("unknown", "status check failed");
}

/** Hands a key to a CLI that stores it itself, on stdin so it never appears in the process list. */
export function sendKey(cli: CliName, args: string[], key: string, account?: string) {
  return new Promise<void>((resolve, reject) => {
    validateKey(key);
    const program = resolveSpawn(cli, args);
    const child = execFile(program.cmd, program.args, { env: childEnv(cli, undefined, account), timeout: 30_000, windowsHide: true }, (error) =>
      // The CLI's words could quote the key back; keep them out of the message.
      error ? reject(new Error(`${cli} did not accept the key (${error.code ?? "cancelled"})`)) : resolve());
    child.stdin?.on("error", () => {}); // The CLI may exit before reading stdin.
    child.stdin?.end(key + "\n");
  });
}

/** The CLI's own login or logout, to be run with the terminal handed over. */
export function interactive(cli: CliName, args: string[], account?: string) {
  const env = childEnv(cli, undefined, account);
  // A key NEXUS holds would make the CLI think it is already signed in.
  for (const name of credentialNames[cli]) delete env[name];
  // Opening a browser needs the desktop session on Linux.
  for (const name of ["DISPLAY", "WAYLAND_DISPLAY", "DBUS_SESSION_BUS_ADDRESS", "BROWSER", "COLORTERM", "SSH_CONNECTION", "SSH_TTY"])
    if (process.env[name]) env[name] = process.env[name];
  return { ...resolveSpawn(cli, args), env };
}

/** Who a claude sign-in belongs to, to notice the same subscription added twice. Never show or log it. */
export async function claudeIdentity(account?: string) {
  const { code, output } = await run("claude", ["auth", "status"], account);
  if (code) return;
  try {
    const status = JSON.parse(output);
    if (status.email) return `${status.orgId ?? ""}:${status.email}`;
  } catch { /* a version that prints prose */ }
}
