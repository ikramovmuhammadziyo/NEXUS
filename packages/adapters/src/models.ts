import { execFile, spawn } from "node:child_process";
import { readFile } from "node:fs/promises";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import { createInterface } from "node:readline";
import type { CliName } from "@nexus/protocol";
import { childEnv } from "./proc.ts";
import { resolveSpawn } from "./windows.ts";

export interface ModelDetail {
  /** Effort levels this model accepts; empty means it has no such setting. */
  efforts: string[];
  defaultEffort?: string;
  /** The exact model ID behind an alias, or behind "default". */
  resolves?: string;
}

export interface ModelList {
  models: string[];
  /** Keyed by model ID, alias or "default" (what runs when no model is chosen). */
  details: Record<string, ModelDetail>;
  /** Why the list is short or empty. Any model ID can still be typed by hand. */
  note?: string;
}

/** `agy --help`; agy does not say which of these a particular model takes. */
const AGY_EFFORTS = ["none", "low", "medium", "high", "xhigh", "max"];
const listOf = (entries: [string, ModelDetail][], extra: Record<string, ModelDetail> = {}): ModelList =>
  ({ models: [...new Set(entries.map(([id]) => id))], details: { ...extra, ...Object.fromEntries(entries) } });

/** Claude Code's reply to the stream-json `initialize` control request. */
export function claudeModels(reply: any): ModelList {
  const entries: [string, ModelDetail][] = [], aliases: Record<string, ModelDetail> = {};
  for (const m of reply?.models ?? []) {
    const id = String(m.resolvedModel ?? m.value);
    const detail: ModelDetail = { efforts: m.supportsEffort ? m.supportedEffortLevels ?? [] : [] };
    aliases[m.value] = { ...detail, resolves: id };
    // "default" and "opusplan" are settings, not models of their own.
    if (m.value !== "default" && m.value !== "opusplan") entries.push([id, detail]);
  }
  return listOf(entries, aliases);
}

/** `codex debug models`: the catalogue, including hidden internal entries. */
export function codexModels(json: string): ModelList {
  const entries = (JSON.parse(json).models ?? []).filter((m: any) => m.visibility !== "hide").map((m: any): [string, ModelDetail] =>
    [String(m.slug), { efforts: (m.supported_reasoning_levels ?? []).map((l: any) => String(l.effort)), defaultEffort: m.default_reasoning_level }]);
  // Which model codex uses by default is in its own config, so offer what every listed model takes.
  const common = entries.map(([, d]: [string, ModelDetail]) => d.efforts)
    .reduce((all: string[], next: string[]) => all.filter((e) => next.includes(e)), entries[0]?.[1].efforts ?? []);
  return listOf(entries, { default: { efforts: common } });
}

/** `opencode api get /api/model`. Only IDs and variant names are kept: the reply also carries provider settings. */
export function opencodeModels(json: string): ModelList {
  return listOf((JSON.parse(json).data ?? []).filter((m: any) => m.enabled !== false).map((m: any): [string, ModelDetail] =>
    [`${m.providerID}/${m.id}`, { efforts: (m.variants ?? []).map((v: any) => String(v.id)) }]));
}

/** `opencode models` and `agy models`: one ID per line, possibly among headings. */
export const lineModels = (out: string): string[] =>
  out.split("\n").map((line) => line.trim().split(/\s+/)[0]).filter((id) => /^[\w.:-]+[\/-][\w.:\/-]+$/.test(id));
/** Model IDs from qwen's settings. Nothing else is read out of the file: it also holds keys. */
export const qwenModels = (json: string): string[] => {
  const settings = JSON.parse(json);
  return [settings.model?.name, ...Object.values<any>(settings.modelProviders ?? {}).flat().map((m) => m?.id)].filter(Boolean);
};
/** Aliases of the `[models.…]` tables in kimi's config.toml. */
export const kimiModels = (toml: string): string[] => [...toml.matchAll(/^\[models\.(?:"([^"]+)"|([\w.\/-]+))\]/gm)].map((m) => m[1] ?? m[2]);

/** The effort levels to offer for a model; `undefined` while the list is still being read. */
export function effortsFor(cli: CliName, list: ModelList | undefined, model?: string): string[] | undefined {
  if (!list) return;
  const known = list.details[model ?? "default"];
  if (known) return known.efforts;
  // An ID typed by hand: these CLIs take --effort with any model. opencode needs the model's own variant names.
  return cli === "claude" || cli === "codex" || cli === "agy" ? list.details.default?.efforts ?? [] : [];
}

const run = (cli: CliName, args: string[]) => new Promise<string>((done, fail) => {
  const program = resolveSpawn(cli, args);
  const child = execFile(program.cmd, program.args, { env: childEnv(cli), timeout: 20_000, maxBuffer: 32 * 1024 * 1024 },
    (error, out) => error ? fail(error) : done(out));
  child.stdin?.end();
});

/** Asks Claude Code which models this account can use. No prompt is sent, so it costs nothing. */
function askClaude(): Promise<unknown> {
  const program = resolveSpawn("claude", ["-p", "--input-format", "stream-json", "--output-format", "stream-json", "--verbose",
    "--setting-sources", "user", "--strict-mcp-config", "--no-session-persistence", "--settings", '{"disableAllHooks":true}']);
  return new Promise((done, fail) => {
    const child = spawn(program.cmd, program.args, { cwd: tmpdir(), env: childEnv("claude"), stdio: ["pipe", "pipe", "ignore"] });
    const finish = (reply?: unknown) => {
      clearTimeout(timer);
      child.kill();
      if (reply) done(reply); else fail(new Error("Claude Code did not report its models"));
    };
    const timer = setTimeout(finish, 20_000);
    child.once("error", () => finish());
    child.once("close", () => finish());
    child.stdin.on("error", () => {});
    createInterface({ input: child.stdout }).on("line", (line) => {
      try {
        const message = JSON.parse(line);
        if (message.type === "control_response") finish(message.response?.response);
      } catch { /* not a protocol line */ }
    });
    child.stdin.write(JSON.stringify({ type: "control_request", request_id: "models", request: { subtype: "initialize" } }) + "\n");
  });
}

async function fromOpencode(): Promise<ModelList> {
  // The background service can answer with an empty catalogue while it is still starting.
  for (let attempt = 0; attempt < 2; attempt++) {
    try {
      const list = opencodeModels(await run("opencode", ["api", "get", "/api/model"]));
      if (list.models.length) return list;
    } catch { break; /* opencode 1.x has no `api` command */ }
    await new Promise((resolve) => setTimeout(resolve, 1500));
  }
  const models = lineModels(await run("opencode", ["models"]));
  return { models, details: {}, note: "This opencode does not report effort levels" };
}

const plain = (models: string[], efforts: string[] = []): ModelList => listOf(models.map((id): [string, ModelDetail] => [id, { efforts }]));

/** The models the installed CLI offers, asked from the CLI itself wherever it can say. */
export async function listModels(cli: CliName): Promise<ModelList> {
  try {
    let list: ModelList;
    if (cli === "claude") {
      list = await askClaude().then(claudeModels).catch(() => ({ models: [], details: {} }));
      // An older Claude Code has no model list; its aliases still work.
      if (!list.models.length) return { ...plain(["opus", "sonnet", "haiku"]), note: "This Claude Code did not report exact versions; these are its aliases" };
    } else if (cli === "codex") list = codexModels(await run(cli, ["debug", "models"]));
    else if (cli === "opencode") list = await fromOpencode();
    else if (cli === "agy") {
      list = plain(lineModels(await run(cli, ["models"])), AGY_EFFORTS);
      list.details.default = { efforts: AGY_EFFORTS };
    } else if (cli === "qwen") list = plain(qwenModels(await readFile(join(process.env.QWEN_HOME ?? join(homedir(), ".qwen"), "settings.json"), "utf8")));
    else list = plain(kimiModels(await readFile(join(process.env.KIMI_CODE_HOME ?? join(homedir(), ".kimi-code"), "config.toml"), "utf8")));
    return list.models.length ? list : { ...list, note: `${cli} reported no models` };
  } catch {
    const hint = cli === "agy" ? "run `agy login` first" : "type the model ID by hand";
    return { models: [], details: {}, note: `Could not read the model list from ${cli}; ${hint}` };
  }
}
