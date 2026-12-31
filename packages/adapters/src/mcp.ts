import { execFile } from "node:child_process";
import { randomUUID } from "node:crypto";
import { readFileSync, unlinkSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";
import type { CliName, McpEntry } from "@nexus/protocol";
import { resolveSpawn } from "./windows.ts";

/** One MCP server as some agent has it configured. Values stay in memory; only names are ever stored. */
export interface McpServer {
  name: string;
  owner: CliName | "nexus";
  command?: string;
  args?: string[];
  env?: Record<string, string>;
  /** Variable names the server expects from the environment NEXUS runs in. */
  forward?: string[];
  url?: string;
  headers?: Record<string, string>;
}

/** CLIs that accept a server for one run without their config being edited. */
export const takesMcp = (cli: CliName, transport?: string) =>
  transport === "acp" || ["claude", "codex", "opencode", "qwen"].includes(cli);

const strings = (value: unknown): Record<string, string> =>
  Object.fromEntries(Object.entries((value ?? {}) as object).filter(([, v]) => typeof v === "string")) as Record<string, string>;

/** `mcpServers` as claude, qwen, kimi and agy write it. */
export function jsonServers(parsed: any, owner: McpServer["owner"]): McpServer[] {
  return Object.entries<any>(parsed?.mcpServers ?? {}).flatMap(([name, s]): McpServer[] => {
    if (s?.disabled) return [];
    if (typeof s?.command === "string") return [{ name, owner, command: s.command, args: s.args ?? [], env: strings(s.env) }];
    const url = s?.httpUrl ?? s?.url;
    return typeof url === "string" ? [{ name, owner, url, headers: strings(s.headers) }] : [];
  });
}

/** opencode 1.x lists servers under `mcp`, 2.x under `mcp.servers`; `{env:NAME}` is its substitution. */
export function opencodeServers(parsed: any, source = process.env): McpServer[] {
  const fill = (values: unknown) => Object.fromEntries(Object.entries(strings(values))
    .map(([k, v]) => [k, v.replace(/\{env:([A-Za-z_]\w*)\}/g, (_, name) => source[name] ?? "")]));
  return Object.entries<any>(parsed?.mcp?.servers ?? parsed?.mcp ?? {}).flatMap(([name, s]): McpServer[] => {
    if (!s || s.enabled === false || s.disabled) return [];
    if (Array.isArray(s.command) && s.command.length)
      return [{ name, owner: "opencode", command: s.command[0], args: s.command.slice(1), env: fill(s.environment) }];
    return typeof s.url === "string" ? [{ name, owner: "opencode", url: s.url, headers: fill(s.headers) }] : [];
  });
}

/** `codex mcp list --json`. */
export function codexServers(list: any): McpServer[] {
  return (Array.isArray(list) ? list : []).flatMap((s: any): McpServer[] => {
    const t = s?.transport ?? {};
    if (s?.enabled === false) return [];
    if (t.type === "stdio") return [{ name: s.name, owner: "codex", command: t.command, args: t.args ?? [],
      env: strings(t.env), forward: (t.env_vars ?? []).map((v: any) => v?.name ?? v).filter(Boolean) }];
    if (typeof t.url !== "string") return [];
    const headers = strings(t.http_headers);
    for (const [header, name] of Object.entries(strings(t.env_http_headers))) headers[header] = process.env[name] ?? "";
    const token = t.bearer_token_env_var && process.env[t.bearer_token_env_var];
    if (token) headers.Authorization = "Bearer " + token;
    return [{ name: s.name, owner: "codex", url: t.url, headers }];
  });
}

/** Servers added to NEXUS itself; `env:NAME` references are resolved only here, at spawn time. */
export function nexusServers(entries: Record<string, McpEntry>, source = process.env): McpServer[] {
  return Object.entries(entries).map(([name, s]) => ({
    name, owner: "nexus", command: s.command, args: s.args ?? [], url: s.url,
    env: Object.fromEntries(Object.entries(s.env ?? {}).map(([k, ref]) => [k, source[ref.slice(4)] ?? ""])),
  }));
}

/** JSON with comments and trailing commas, as `opencode.jsonc` allows. */
export function readJson(path: string): any {
  try {
    const text = readFileSync(path, "utf8").replace(/("(?:\\.|[^"\\])*")|\/\/.*|\/\*[\s\S]*?\*\//g, (_, quoted) => quoted ?? "");
    return JSON.parse(text.replace(/("(?:\\.|[^"\\])*")|,(?=\s*[}\]])/g, (_, quoted) => quoted ?? "")) ?? {};
  } catch { return {}; }
}

async function fromCodex(): Promise<McpServer[]> {
  try {
    const program = resolveSpawn("codex", ["mcp", "list", "--json"]);
    const { stdout } = await promisify(execFile)(program.cmd, program.args, { timeout: 15_000, encoding: "utf8" });
    return codexServers(JSON.parse(stdout));
  } catch { return []; }
}

/** Every server the agents know, plus NEXUS's own. A name can appear once per owner. */
export async function discoverMcp(entries: Record<string, McpEntry> = {}, home = homedir()): Promise<McpServer[]> {
  const read = (...path: string[]) => readJson(join(home, ...path));
  return [
    ...nexusServers(entries),
    ...jsonServers(read(".claude.json"), "claude"),
    ...await fromCodex(),
    ...opencodeServers(read(".config", "opencode", "opencode.json")),
    ...opencodeServers(read(".config", "opencode", "opencode.jsonc")),
    ...jsonServers(read(".qwen", "settings.json"), "qwen"),
    ...jsonServers(read(".kimi-code", "mcp.json"), "kimi"),
    ...jsonServers(read(".gemini", "antigravity-cli", "mcp_config.json"), "agy"),
  ];
}

/** The shared ones, one definition per name: NEXUS's own first, then in discovery order. */
export function sharedMcp(found: McpServer[], shared: string[]): McpServer[] {
  return shared.flatMap((name) => found.filter((s) => s.name === name && /^[\w-]+$/.test(name)).slice(0, 1));
}

/**
 * What a run has to be handed. NEXUS starts claude with --strict-mcp-config and qwen in safe mode, so
 * those load nothing by themselves; the others already load their own.
 */
export function mcpFor(cli: CliName, servers: McpServer[] = [], transport?: string): McpServer[] {
  if (!takesMcp(cli, transport)) return [];
  return servers.filter((s) => s.owner !== cli || cli === "claude" || (cli === "qwen" && transport !== "acp"));
}

const environment = (s: McpServer): Record<string, string> => ({
  ...Object.fromEntries((s.forward ?? []).flatMap((name) => process.env[name] ? [[name, process.env[name]!]] : [])),
  ...s.env,
});

/** A 0600 file for `--mcp-config`: values passed on the command line would show up in `ps`. */
export function mcpConfigFile(servers: McpServer[]) {
  const path = join(tmpdir(), `nexus-mcp-${randomUUID()}.json`);
  writeFileSync(path, JSON.stringify({ mcpServers: Object.fromEntries(servers.map((s) => [s.name,
    s.command ? { command: s.command, args: s.args ?? [], env: environment(s) } : { type: "http", url: s.url, headers: s.headers ?? {} }])) }),
  { mode: 0o600, flag: "wx" });
  const remove = () => { process.off("exit", remove); try { unlinkSync(path); } catch { /* already removed */ } };
  process.once("exit", remove);
  return { path, remove };
}

// Changing these for codex itself would change how codex runs, so a server's copy goes in its own table.
const CODEX_OWN = /^(PATH|HOME|USER|SHELL|TERM|TMPDIR|TEMP|TMP|LANG|LC_.*|XDG_.*|CODEX_.*|OPENAI_.*)$/i;
const SECRET = /key|token|secret|password/i;

/** `-c` overrides for codex, and the variables they refer to. */
export function codexMcp(servers: McpServer[]): { args: string[]; env: Record<string, string> } {
  const args: string[] = [];
  const env: Record<string, string> = {};
  const set = (key: string, value: unknown) => args.push("-c", `${key}=${JSON.stringify(value)}`);
  let header = 0;
  for (const s of servers) {
    const at = "mcp_servers." + s.name;
    if (s.command) {
      set(at + ".command", s.command);
      set(at + ".args", s.args ?? []);
      const forwarded: string[] = [];
      for (const [name, value] of Object.entries(environment(s))) {
        if (!CODEX_OWN.test(name)) { env[name] = value; forwarded.push(name); }
        else if (!SECRET.test(name) && /^\w+$/.test(name)) set(`${at}.env.${name}`, value);
      }
      if (forwarded.length) set(at + ".env_vars", forwarded);
    } else {
      set(at + ".url", s.url);
      for (const [name, value] of Object.entries(s.headers ?? {})) {
        const variable = `NEXUS_MCP_HEADER_${header++}`;
        env[variable] = value;
        set(`${at}.env_http_headers.${JSON.stringify(name)}`, variable);
      }
    }
    // Headless codex cannot ask, and the operator chose to share this server.
    set(at + ".default_tools_approval_mode", "approve");
  }
  return { args, env };
}

/** The `mcp` block for OPENCODE_CONFIG_CONTENT; this shape loads on 1.x and 2.x alike. */
export function opencodeMcp(servers: McpServer[]) {
  return Object.fromEntries(servers.map((s) => [s.name, s.command
    ? { type: "local", command: [s.command, ...s.args ?? []], environment: environment(s) }
    : { type: "remote", url: s.url, headers: s.headers ?? {} }]));
}

/** `mcpServers` of ACP's session/new. */
export function acpMcp(servers: McpServer[]) {
  const pairs = (values: Record<string, string>) => Object.entries(values).map(([name, value]) => ({ name, value }));
  return servers.map((s) => s.command
    ? { name: s.name, command: s.command, args: s.args ?? [], env: pairs(environment(s)) }
    : { type: "http" as const, name: s.name, url: s.url!, headers: pairs(s.headers ?? {}) });
}
