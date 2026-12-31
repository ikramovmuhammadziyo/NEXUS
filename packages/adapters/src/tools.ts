import type { ToolCall } from "@nexus/protocol";
import { stripVTControlCharacters } from "node:util";

// Tokenize without evaluating the command. Unquoted operators end a simple command.
function words(s: string) {
  const args: string[] = [];
  let word = "", quote = "", started = false;
  for (let i = 0; i < s.length; i++) {
    const c = s[i];
    if (c === "\\" && quote !== "'" && i + 1 < s.length && (!quote || /["\\$`\n]/.test(s[i + 1]))) word += s[++i];
    else if (quote) { if (c === quote) quote = ""; else word += c; }
    else if (c === "'" || c === '"') quote = c;
    else if (/[;&|<>\n]/.test(c)) return;
    else if (/\s/.test(c)) {
      if (started) args.push(word);
      word = ""; started = false; continue;
    } else word += c;
    started = true;
  }
  if (quote) return;
  if (started) args.push(word);
  return args;
}

export function unwrapShell(cmd: string) {
  const args = words(cmd.trim());
  return args?.length === 3 && /(?:^|\/)(?:ba|z)?sh$/.test(args[0]) && /^-l?c$/.test(args[1]) ? args[2] : cmd.trim();
}

export function classifyCommand(rawCmd: string): Pick<ToolCall, "kind" | "title"> {
  const title = unwrapShell(rawCmd);
  const bash = { kind: "Bash" as const, title };
  const simple = /^(?:\S+\/)?rg\s/.test(title) ? title.replace(/\s*\|\s*head(?:\s+(?:-n\s*)?\d+|\s+-\d+)?\s*$/, "") : title;
  const args = words(simple);
  if (!args?.length || /\$\(|`/.test(title)) return bash;
  let cmd = args.shift()!.split("/").pop()!;
  if (cmd === "git" && args.shift() === "grep") cmd = "grep";
  const values: string[] = [];
  let flags = true;
  for (let i = 0; i < args.length; i++) {
    const arg = args[i];
    if (flags && arg === "--") { flags = false; continue; }
    if (flags && /^-./.test(arg)) {
      if (/^(-[ABCgtm]|--glob|--type|--max-count|--context|--color)$/.test(arg) ||
        /^(head|tail|bat)$/.test(cmd) && /^(-n|-c|--lines|--style|--language)$/.test(arg) &&
          (arg !== "-n" || cmd !== "bat")) i++;
      continue;
    }
    values.push(arg);
  }
  if (cmd === "find") {
    const at = args.findIndex((v) => /^-(?:i?name|path|regex)$/.test(v));
    return { kind: "Search", title: at >= 0 ? JSON.stringify(args[at + 1]) + " in " + (args[0].startsWith("-") ? "." : args[0]) : title };
  }
  if (["rg","grep","ag","fd"].includes(cmd) && values.length)
    return { kind: "Search", title: JSON.stringify(values[0]) + (values.length > 1 ? " in " + values.slice(1).join(" ") : "") };
  if (cmd === "sed" && args.includes("-n") && /^\d+(?:,(?:\d+|\$))?p$/.test(values[0])) values.shift();
  else if (!["cat","head","tail","nl","bat"].includes(cmd)) return bash;
  return values.length === 1 ? { kind: "Read", title: values[0] } : bash;
}

export const duration = (ms?: number) => ms == null || ms < 0 ? "" : (ms / 1000).toFixed(1) + "s";
const plural = (n: number, noun: string) => n + " " + noun + (n === 1 ? "" : "s");
export function summarizeOutput(item: Pick<ToolCall, "status" | "kind" | "title" | "output" | "durationMs" | "exitCode">) {
  const time = duration(item.durationMs);
  const timed = (s: string) => [s, time].filter(Boolean).join(" · ");
  if (item.status === "failed" || item.exitCode) return timed(item.exitCode ? "exit " + item.exitCode : "failed");
  if (item.status === "running") return "running…";
  const text = stripVTControlCharacters(item.output ?? "").trim();
  if (!text) return time;
  const lines = text.split(/\r?\n/).filter((v) => v.trim());
  if (item.kind === "Search") {
    const matches = text.match(/(\d+) match(?:es)?\b/i)?.[1], files = text.match(/(\d+) files? (?:contained matches|with matches)/i)?.[1]
      ?? text.match(/\bin (\d+) files?\b/i)?.[1];
    if (matches && files) return `Found ${matches} matches in ${files} files`;
    const names = lines.map((s) => s.match(/^(.+?):(?:\d+:)?/)?.[1]);
    if (names.every(Boolean)) return "Found " + lines.length + (lines.length === 1 ? " match" : " matches") + " in " + plural(new Set(names).size, "file");
    return plural(lines.length, "line");
  }
  if (item.kind === "Read") return plural(lines.length, "line");
  if (/\b(?:(?:npm|pnpm|cargo|go) (?:run )?test|vitest|pytest)\b/.test(item.title)) {
    const passed = text.match(/(\d+) passed\b/i)?.[1] ?? text.match(/(?:^|\n)# pass (\d+)/)?.[1];
    const failed = text.match(/(\d+) failed\b/i)?.[1] ?? text.match(/(?:^|\n)# fail (\d+)/)?.[1];
    if (passed || failed) return timed([passed && "✓ " + passed + " passed", Number(failed) ? failed + " failed" : ""].filter(Boolean).join(", "));
    const ok = lines.filter((s) => /^ok\s/.test(s)).length;
    if (ok) return timed("✓ " + ok + " passed");
    return timed(plural(lines.length, "line"));
  }
  return timed(lines.length === 1 && text.length < 100 ? text : plural(lines.length, "line"));
}

export function fileChange(change: any): NonNullable<ToolCall["changes"]>[number] {
  const path = String(change.path ?? change.file_path ?? "");
  const kind = change.kind === "add" || change.kind === "delete" ? change.kind : "update";
  const stats = change.stats ?? change.diff_stats ?? change.diffStats ?? change;
  const added = stats.added ?? stats.additions ?? stats.insertions, removed = stats.removed ?? stats.deletions;
  const diff = change.diff ?? change.patch;
  if ([added, removed].every((v) => Number.isInteger(v) && v >= 0))
    return { path, kind, added, removed, diff: typeof diff === "string" ? diff : undefined };
  if (typeof diff === "string") {
    const rows = diff.split("\n").filter((s) => !/^(?:\+\+\+ |--- )/.test(s));
    const a = rows.filter((s) => s.startsWith("+")).length, r = rows.filter((s) => s.startsWith("-")).length;
    return { path, kind, diff, ...(a || r ? { added: a, removed: r } : {}) };
  }
  return { path, kind };
}
export const fileVerb = { add: "Write", update: "Edit", delete: "Delete" } as const;

export function toolCall(id: string, name: string, data: any, status: ToolCall["status"]): ToolCall {
  const input = data.input ?? data.rawInput ?? data;
  const command = typeof input === "string" ? input : input.command ?? input.cmd ?? data.command;
  const rawCommand = Array.isArray(command) ? command.join(" ") : command;
  const changes: ToolCall["changes"] = Array.isArray(data.changes) ? data.changes.map(fileChange) : undefined;
  const file = changes?.[0];
  const path = input.file_path ?? input.filePath ?? input.path ?? input.absolute_path ?? data.locations?.[0]?.path;
  const kind = /search|grep|glob/i.test(name) ? "Search" : /read|view/i.test(name) ? "Read" :
    /write|create/i.test(name) ? "Write" : /delete|remove/i.test(name) ? "Delete" : /edit|patch/i.test(name) ? "Edit" : "Tool";
  const result: ToolCall = { id, status, kind, title: String(path ?? input.pattern ?? input.query ?? name) };
  const diff = data.diff ?? data.patch ?? data.metadata?.diff;
  if (typeof diff === "string") result.diff = diff;
  else if (kind === "Edit" && typeof input.old_string === "string" && typeof input.new_string === "string")
    result.diff = [input.old_string && input.old_string.replace(/^/gm, "-"), input.new_string && input.new_string.replace(/^/gm, "+")].filter(Boolean).join("\n");
  else if (kind === "Write" && typeof input.content === "string") result.diff = input.content.replace(/^/gm, "+");
  const count = data.line_count ?? data.lineCount ?? data.total_lines;
  if (Number.isSafeInteger(count) && count >= 0) result.lineCount = count;
  if (kind === "Search" && (input.pattern ?? input.query))
    result.title = JSON.stringify(input.pattern ?? input.query) + (path ? " in " + path : "");
  if (rawCommand) Object.assign(result, classifyCommand(String(rawCommand)), { rawCommand: String(rawCommand), command: unwrapShell(String(rawCommand)) });
  if (file) Object.assign(result, { kind: fileVerb[file.kind], title: file.path, changes });
  else if (data.diff || data.stats || data.diffStats) {
    const info = fileChange(data);
    if (info.added != null && info.removed != null) result.diffStats = { added: info.added, removed: info.removed };
  }
  if (file?.added != null && file.removed != null && changes?.length === 1) result.diffStats = { added: file.added, removed: file.removed };
  const output = data.aggregated_output ?? data.output ?? data.content ?? data.error?.message ?? data.error;
  if (output != null) result.output = (typeof output === "string" ? output : Array.isArray(output) ? output.map((p) => p?.text ?? "").join("\n") : JSON.stringify(output));
  if (data.stderr) result.output = [result.output, data.stderr].filter(Boolean).join("\n");
  const exit = data.exit_code ?? data.exitCode ?? data.metadata?.exit;
  if (typeof exit === "number") result.exitCode = exit;
  if (result.exitCode || /failed|error|declined/.test(data.status) || data.is_error || data.error) result.status = "failed";
  const ms = data.duration_ms ?? data.durationMs ?? (typeof data.duration === "number" ? data.duration :
    data.duration?.secs * 1000 + (data.duration?.nanos ?? 0) / 1e6);
  if (Number.isFinite(ms) && ms >= 0) result.durationMs = ms;
  return result;
}

/** A tracker belongs to one subprocess. IDs can repeat in parallel workers. */
export function toolTracker(now = Date.now) {
  const calls = new Map<string, ToolCall>(), starts = new Map<string, number>();
  let seq = 0;
  return (call: ToolCall) => {
    if (!call.id) call.id = "tool-" + (++seq);
    const prior = calls.get(call.id);
    if (call.status === "running" && !prior) starts.set(call.id, now());
    const updated = { ...prior, ...call };
    if (updated.status === "running" && starts.has(call.id)) updated.startedAt = starts.get(call.id);
    if (prior && (call.kind === "Tool" || call.title === call.kind)) { updated.kind = prior.kind; updated.title = prior.title; }
    if (prior?.changes && call.changes) {
      const previous = new Map(prior.changes.map((f) => [f.path, f]));
      updated.changes = call.changes.map((f) => ({ ...previous.get(f.path), ...f }));
    }
    if (updated.status !== "running") {
      if (updated.durationMs == null && starts.has(call.id)) updated.durationMs = now() - starts.get(call.id)!;
      starts.delete(call.id);
      calls.delete(call.id);
    } else calls.set(call.id, updated);
    updated.summary = summarizeOutput(updated);
    return updated;
  };
}
