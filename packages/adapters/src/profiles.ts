import { existsSync, mkdirSync, readdirSync, rmSync, symlinkSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import type { CliName } from "@nexus/protocol";

/**
 * Extra sign-ins of one agent. "main" is whatever the CLI is signed into on this computer; every
 * other account is a private home for that CLI, so signing into one never replaces another.
 */
let root: string | undefined;
export const useAccountDir = (path: string | undefined) => { root = path; };

const NAME = /^[a-z0-9][a-z0-9_-]{0,23}$/;

/** How one account is written in logs, the store and the key file. */
export const seatKey = (cli: CliName, account?: string) => account ? `${cli}@${account}` : cli;

// The variables that point a CLI at another home. agy and kimi have none: their extra accounts are keys.
const homes: Partial<Record<CliName, (dir: string) => Record<string, string>>> = {
  claude: (dir) => ({ CLAUDE_CONFIG_DIR: dir }),
  codex: (dir) => ({ CODEX_HOME: dir }),
  opencode: (dir) => ({ XDG_DATA_HOME: join(dir, "data"), XDG_STATE_HOME: join(dir, "state") }),
  qwen: (dir) => ({ QWEN_HOME: dir }),
};
export const hasOwnSignIn = (cli: CliName) => !!homes[cli];

// The operator's instructions and skills, linked into a new home. Nothing here holds a sign-in:
// claude's settings.json is left out because it can carry a key that would override the account.
const shared: Partial<Record<CliName, { from: () => string; names: string[] }>> = {
  claude: { from: () => process.env.CLAUDE_CONFIG_DIR || join(homedir(), ".claude"), names: ["CLAUDE.md", "skills", "commands", "agents"] },
  codex: { from: () => process.env.CODEX_HOME || join(homedir(), ".codex"), names: ["config.toml", "AGENTS.md", "prompts", "skills"] },
};

export function listAccounts(cli: CliName): string[] {
  if (!root) return [];
  try {
    return readdirSync(join(root, cli), { withFileTypes: true })
      .filter((e) => e.isDirectory() && NAME.test(e.name) && e.name !== "main").map((e) => e.name).sort();
  } catch { return []; }
}

export function accountDir(cli: CliName, account: string) {
  if (!root) throw new Error("No place to keep accounts");
  if (!NAME.test(account) || account === "main")
    throw new Error("Name an account with lower-case letters, digits, - or _ (not \"main\")");
  return join(root, cli, account);
}

export function accountEnv(cli: CliName, account: string): Record<string, string> {
  const dir = accountDir(cli, account);
  if (!existsSync(dir)) throw new Error(`There is no ${cli} account called ${account}. Add it with /login.`);
  return homes[cli]?.(dir) ?? {};
}

export function addAccount(cli: CliName, name: string) {
  const dir = accountDir(cli, name);
  if (existsSync(dir)) throw new Error(`${cli} already has an account called ${name}`);
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  const source = shared[cli];
  for (const item of source?.names ?? []) {
    const from = join(source!.from(), item);
    // Windows may refuse a link; the account then starts without that file.
    if (existsSync(from)) try { symlinkSync(from, join(dir, item)); } catch { /* optional */ }
  }
}

/** Deletes the account's home. Links in it are removed, never followed. */
export function dropAccount(cli: CliName, name: string) {
  rmSync(accountDir(cli, name), { recursive: true, force: true });
}
