import { randomUUID } from "node:crypto";
import { lstatSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { credentialNames, type CliName } from "@nexus/protocol";
import { seatKey } from "./profiles.ts";

/** API keys for CLIs that cannot store one themselves: one private file, never the config. */
let file: string | undefined;
export const useKeyFile = (path: string | undefined) => { file = path; };

function all(): Record<string, Record<string, string>> {
  if (!file) return {};
  try {
    const stat = lstatSync(file);
    if (!stat.isFile() || (process.platform !== "win32" && (stat.mode & 0o077)))
      throw new Error("Expected a private credential file");
    const parsed = JSON.parse(readFileSync(file, "utf8"));
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) throw new Error("Invalid key store");
    return parsed;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return {};
    // JSON parse errors may contain fragments of a credential. Never forward them.
    throw new Error("Cannot read keys.json. Check its JSON and private file permissions (0600).");
  }
}

/** The keys held for one agent, limited to the variables that agent may be given. */
export function storedKeys(cli: CliName, account?: string): Record<string, string> {
  return Object.fromEntries(Object.entries(all()[seatKey(cli, account)] ?? {}).filter(([name, value]) =>
    credentialNames[cli].includes(name) && typeof value === "string" && value.length > 0));
}

function write(keys: Record<string, Record<string, string>>) {
  if (!file) throw new Error("No place to keep keys");
  const next = file + "." + randomUUID() + ".tmp";
  try {
    writeFileSync(next, JSON.stringify(keys, null, 2) + "\n", { mode: 0o600, flag: "wx" });
    renameSync(next, file);
  } finally { rmSync(next, { force: true }); }
}

export function saveKey(cli: CliName, name: string, value: string, account?: string) {
  const key = value.trim();
  if (!credentialNames[cli].includes(name)) throw new Error(`${cli} does not take ${name}`);
  validateKey(key);
  const keys = all();
  const slot = seatKey(cli, account);
  keys[slot] = { ...keys[slot], [name]: key };
  write(keys);
}

export function validateKey(key: string) {
  if (key.length < 8 || key.length > 8192 || /[\s\x00-\x1f\x7f]/.test(key))
    throw new Error("Enter one valid API key without whitespace");
}

export function removeKeys(cli: CliName, account?: string) {
  const keys = all();
  const slot = seatKey(cli, account);
  const names = Object.keys(keys[slot] ?? {});
  if (names.length) { delete keys[slot]; write(keys); }
  return names;
}
