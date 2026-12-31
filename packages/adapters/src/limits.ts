import { execFile, spawn } from "node:child_process";
import { tmpdir } from "node:os";
import type { CliName } from "@nexus/protocol";
import { childEnv, killTree } from "./proc.ts";
import { resolveSpawn } from "./windows.ts";

export interface Limit { window: string; utilization: number; resetsAt: number }
export interface LimitReport { limits: Limit[]; /** Tells two sign-ins apart. Never shown or logged. */ identity?: string }

const HOUR = 3600_000;
const spans: Record<string, number> = { five_hour: 5 * HOUR, seven_day: 7 * 24 * HOUR };

const months = ["jan", "feb", "mar", "apr", "may", "jun", "jul", "aug", "sep", "oct", "nov", "dec"];

/** "10:10pm", "Dec 31 at 10pm", "Jan 6, 2027 at 3pm", in this computer's time zone. */
export function resetTime(text: string, now = Date.now()) {
  const m = text.match(/(?:\b([A-Z][a-z]{2}) (\d{1,2})(?:, (\d{4}))?,? (?:at )?)?\b(\d{1,2})(?::(\d{2}))?\s*([ap])\.?m\b/i);
  if (!m) return;
  const at = new Date(now);
  const month = m[1] ? months.indexOf(m[1].toLowerCase()) : -1;
  if (month >= 0) at.setFullYear(Number(m[3] ?? at.getFullYear()), month, Number(m[2]));
  at.setHours(Number(m[4]) % 12 + (m[6]!.toLowerCase() === "p" ? 12 : 0), Number(m[5] ?? 0), 0, 0);
  if (at.getTime() < now) {
    if (month < 0) at.setDate(at.getDate() + 1);
    else if (!m[3]) at.setFullYear(at.getFullYear() + 1);
  }
  return at.getTime();
}

/** The text of `claude -p /usage`: the 5-hour session and the week across all models. */
export function claudeLimits(text: string, now = Date.now()): Limit[] {
  const lines = [["five_hour", /^Current session:(.*)$/m], ["seven_day", /^Current week \(all models\):(.*)$/m]] as const;
  return lines.flatMap(([window, pattern]) => {
    const line = text.match(pattern)?.[1];
    const used = line?.match(/(\d+(?:\.\d+)?)% used/)?.[1];
    if (used === undefined) return [];
    const reset = line!.split(/\bresets\b/i)[1];
    return [{ window, utilization: Number(used) / 100, resetsAt: (reset && resetTime(reset, now)) || now + spans[window]! }];
  });
}

/** The reply of codex's `account/rateLimits/read`. */
export function codexLimits(result: any, now = Date.now()): Limit[] {
  const rates = result?.rateLimits ?? {};
  const limits = [rates.primary, rates.secondary].flatMap((w): Limit[] => {
    if (!w || !Number.isFinite(w.usedPercent)) return [];
    const minutes = Number(w.windowDurationMins);
    const window = minutes === 300 ? "five_hour" : minutes === 10080 ? "seven_day" : `${minutes}m`;
    return [{ window, utilization: w.usedPercent / 100, resetsAt: w.resetsAt ? w.resetsAt * 1000 : now + HOUR }];
  });
  // Codex can refuse work while both percentages still read below 100.
  if (rates.rateLimitReachedType && limits.length && !limits.some((l) => l.utilization >= 1))
    limits.push({ window: "limit", utilization: 1, resetsAt: limits[0]!.resetsAt });
  return limits;
}

/** A local command: no model call, no tokens. */
function claudeUsage(account: string | undefined, timeout: number) {
  return new Promise<LimitReport | undefined>((done) => {
    const program = resolveSpawn("claude", ["-p", "/usage", "--output-format", "json", "--setting-sources", "user",
      "--strict-mcp-config", "--no-session-persistence"]);
    const child = execFile(program.cmd, program.args, { cwd: tmpdir(), env: childEnv("claude", undefined, account), timeout,
      killSignal: "SIGKILL", maxBuffer: 1024 * 1024, windowsHide: true }, (_, output) => {
      try {
        const parsed = JSON.parse(output);
        const reply = Array.isArray(parsed) ? parsed.at(-1) : parsed;
        const limits = reply.num_turns ? [] : claudeLimits(String(reply.result ?? ""));
        done(limits.length ? { limits } : undefined);
      } catch { done(undefined); }
    });
    child.stdin?.end();
  });
}

/** Asks codex's app server, which reads the account's limits without starting a turn. */
function codexUsage(account: string | undefined, timeout: number) {
  return new Promise<LimitReport | undefined>((done) => {
    const program = resolveSpawn("codex", ["app-server"]);
    const child = spawn(program.cmd, program.args, { cwd: tmpdir(), env: childEnv("codex", undefined, account),
      stdio: ["pipe", "pipe", "ignore"], detached: process.platform !== "win32", windowsHide: true });
    let buffer = "", open = true;
    const finish = (report?: LimitReport) => {
      if (!open) return;
      open = false;
      clearTimeout(timer);
      killTree(child);
      done(report);
    };
    const timer = setTimeout(() => finish(), timeout);
    const send = (message: object) => child.stdin.write(JSON.stringify(message) + "\n");
    child.stdin.on("error", () => {});
    child.once("error", () => finish());
    child.once("exit", () => finish());
    child.stdout.setEncoding("utf8").on("data", (chunk: string) => {
      buffer += chunk;
      if (buffer.length > 1024 * 1024) return finish();
      for (let end = buffer.indexOf("\n"); end >= 0 && open; end = buffer.indexOf("\n")) {
        const line = buffer.slice(0, end);
        buffer = buffer.slice(end + 1);
        let message: any;
        try { message = JSON.parse(line); } catch { continue; }
        if (message.id === 1) {
          send({ method: "initialized" });
          send({ id: 2, method: "account/rateLimits/read" });
        } else if (message.id === 2) {
          const limits = codexLimits(message.result);
          finish(message.result ? { limits, identity: message.result.accountId } : undefined);
        }
      }
    });
    send({ id: 1, method: "initialize", params: { clientInfo: { name: "nexus", version: "1.0.0" } } });
  });
}

/** What this sign-in has used of its limits, or undefined where its CLI cannot say. */
export async function readLimits(cli: CliName, account?: string, timeout = 30_000): Promise<LimitReport | undefined> {
  try {
    if (cli === "claude") return await claudeUsage(account, timeout);
    if (cli === "codex") return await codexUsage(account, timeout);
  } catch { /* a missing CLI or account has no limits to report */ }
}
