import { randomUUID } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, realpathSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { Config } from "@nexus/protocol";

export function readConfig(path: string) {
  if (!existsSync(path)) return Config.parse({});
  try { return Config.parse(JSON.parse(readFileSync(path, "utf8"))); }
  catch (e) { throw new Error(`Invalid config at ${path}: ${(e as Error).message}`); }
}

export function writeConfig(path: string, value: unknown) {
  const config = Config.parse(value);
  writeJson(path, config);
  return config;
}

function writeJson(path: string, value: unknown) {
  mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
  const tmp = `${path}.${randomUUID()}.tmp`;
  try {
    writeFileSync(tmp, JSON.stringify(value, null, 2) + "\n", { mode: 0o600, flag: "wx" });
    renameSync(tmp, path);
  } finally { rmSync(tmp, { force: true }); }
}

/** Project folders the operator agreed to run agents in. A missing or damaged file means ask again. */
function trustedFolders(dataDir: string): string[] {
  try {
    const { folders } = JSON.parse(readFileSync(join(dataDir, "trusted.json"), "utf8"));
    return Array.isArray(folders) ? folders : [];
  } catch { return []; }
}

export const isTrusted = (dataDir: string, folder: string) => trustedFolders(dataDir).includes(realpathSync(folder));

export function trustFolder(dataDir: string, folder: string) {
  const folders = [...new Set([...trustedFolders(dataDir), realpathSync(folder)])];
  writeJson(join(dataDir, "trusted.json"), { folders });
}

/** Strip common credentials before saving text from an external process. */
export function redact(text: string) {
  return text
    .replace(/\b(Bearer|Basic)\s+[^\s"',;\\]+/gi, "$1 [redacted]")
    .replace(/((?:[\w-]*(?:api[-_]?key|access[-_]?token|auth[-_]?token|password|secret)|authorization)["']?\s*[:=]\s*["']?)(?!env:)[^\s,"'\\}]+/gi, "$1[redacted]")
    .replace(/\b(?:sk-[A-Za-z0-9_-]{12,}|gh[pousr]_[A-Za-z0-9_]{15,}|github_pat_[\w-]{20,}|AIza[\w-]{30,})\b/g, "[redacted]")
    .replace(/(https?:\/\/)[^/\s@]+@/gi, "$1[redacted]@");
}
