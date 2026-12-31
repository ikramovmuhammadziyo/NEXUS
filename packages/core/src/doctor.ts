import { discoverAgents, probeLlama } from "@nexus/adapters";
import type { Config } from "@nexus/protocol";
import type { Store } from "@nexus/storage";
import { git, inspectRepo } from "./git.ts";

/** The checks behind `nexus doctor` and /doctor. */
export async function checkHealth(store: Store, root: string, config: Config) {
  const [tools, llama, version] = await Promise.all([discoverAgents(), probeLlama(config.llamaEndpoint),
    git(root, "--version").catch(() => "")]);
  const repo = await inspectRepo(root).catch(() => undefined);
  const gitCapable = await git(root, "worktree", "list", "--porcelain").then(() => true, () => false);
  const routed = new Set([config.planner.cli, ...Object.values(config.roles).map((r) => r.cli)]);
  if (config.fallback) routed.add(config.fallback.cli);
  const sqlite = store.db.prepare("PRAGMA journal_mode").get()?.journal_mode;
  const ok = gitCapable && sqlite === "wal" && !tools.some((t) => routed.has(t.cli) && t.status !== "Ready");
  const lines = [
    `[${gitCapable ? "ok" : "warn"}] ${version || "git unavailable"} · ${gitCapable ? "worktrees supported" : "open a Git repository"}`,
    `[ok] SQLite · ${sqlite} · ${store.directory}`,
    ...tools.map((t) => `[${t.status === "Ready" ? "ok" : routed.has(t.cli) ? "missing" : "optional"}] ${t.cli}  ${t.version ?? "—"} · ${t.status} · auth ${t.auth}  ${t.path ?? ""}`),
    `[${llama.ready ? "ok" : "warn"}] llama-server ${llama.health.status} · ${llama.endpoint} · ${llama.health.latencyMs} ms`,
  ];
  return { ok, version, gitCapable, repo, sqlite, tools, llama, lines };
}
