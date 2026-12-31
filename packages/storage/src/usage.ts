import type { DatabaseSync } from "node:sqlite";
import type { CliName } from "@nexus/protocol";

export interface UsagePeriod { input: number; output: number; tokens: number; localTokens: number; cost: number | null; partial: boolean }
export interface UsageSummary {
  cli: CliName;
  rolling: UsagePeriod;
  week: UsagePeriod;
  days: Array<UsagePeriod & { date: string }>;
  expiresAt?: number;
  quota: Record<string, { utilization: number; resetsAt: number }>;
}

const empty = (): UsagePeriod => ({ input: 0, output: 0, tokens: 0, localTokens: 0, cost: null, partial: false });
const dayOf = (ms: number) => {
  const d = new Date(ms);
  return [d.getFullYear(), String(d.getMonth() + 1).padStart(2, "0"), String(d.getDate()).padStart(2, "0")].join("-");
};

export function summarizeUsage(db: DatabaseSync, now: number, include: CliName[]): UsageSummary[] {
  const period = 5 * 3600_000;
  const start = new Date(now);
  start.setHours(0, 0, 0, 0);
  start.setDate(start.getDate() - 6);
  const dates = Array.from({ length: 7 }, (_, i) => {
    const day = new Date(start);
    return dayOf(day.setDate(start.getDate() + i));
  });
  const result = new Map<CliName, UsageSummary>();
  function item(cli: CliName) {
    if (!result.has(cli)) result.set(cli, { cli, rolling: empty(), week: empty(), days: dates.map((date) => ({ date, ...empty() })), quota: {} });
    return result.get(cli)!;
  }
  include.forEach(item);
  const sum = `SELECT cli, SUM(input_tokens) AS input, SUM(output_tokens) AS output,
    SUM(CASE WHEN model LIKE 'nexus-local/%' THEN input_tokens+output_tokens ELSE 0 END) AS local_tokens,
    SUM(cost_usd) AS cost, COUNT(cost_usd)<COUNT(*) AS partial, MIN(ts_ms) AS oldest,
    date(ts_ms/1000, 'unixepoch','localtime') AS day FROM usage_events
    WHERE ts_ms BETWEEN ? AND ? AND is_rate_limit_error=0 GROUP BY cli`;
  for (const which of ["rolling", "week", "day"] as const) {
    const rows = db.prepare(sum + (which === "day" ? ", day" : "")).all(which === "rolling" ? now - period : +start, now);
    for (const row of rows) {
      const agent = item(row.cli as CliName);
      const values = {
        input: Number(row.input), output: Number(row.output), tokens: Number(row.input) + Number(row.output),
        localTokens: Number(row.local_tokens), cost: row.cost === null ? null : Number(row.cost), partial: !!row.partial && row.cost !== null,
      };
      if (which === "day") {
        const day = agent.days.find((d) => d.date === row.day);
        if (day) Object.assign(day, values);
      } else agent[which] = values;
      if (which === "rolling") agent.expiresAt = Number(row.oldest) + period;
    }
  }
  for (const row of db.prepare("SELECT * FROM quota WHERE resets_at>? AND reported_at<=?").all(now, now)) {
    // "cli@name" rows belong to an added account; the usage screen reports the main sign-in.
    if (String(row.cli).includes("@")) continue;
    item(row.cli as CliName).quota[String(row.window)] = { utilization: Number(row.utilization), resetsAt: Number(row.resets_at) };
  }
  return [...result.values()];
}

/**
 * What the last five hours of local tokens might have cost in the cloud: local tokens times the
 * average reported price per token over the week. Undefined unless both have been measured.
 */
export function localSavings(db: DatabaseSync, now: number) {
  const tokens = "COALESCE(SUM(input_tokens+output_tokens),0)";
  const local = Number(db.prepare(`SELECT ${tokens} AS n FROM usage_events WHERE ts_ms BETWEEN ? AND ? AND model LIKE 'nexus-local/%'`)
    .get(now - 5 * 3600_000, now)!.n);
  const paid = db.prepare(`SELECT SUM(cost_usd) AS usd, ${tokens} AS n FROM usage_events WHERE ts_ms BETWEEN ? AND ? AND cost_usd>0
    AND COALESCE(model,'') NOT LIKE 'nexus-local/%' AND is_rate_limit_error=0`)
    .get(now - 7 * 86400_000, now)!;
  return { tokens: local, usd: local && Number(paid.n) ? local * Number(paid.usd) / Number(paid.n) : undefined };
}

export function usageCsv(rows: UsageSummary[]) {
  const header = "cli,period,input_tokens,output_tokens,usd,partial_cost,local_tokens";
  return [header, ...rows.flatMap((row) => [
    ["5h", row.rolling] as const, ["7d", row.week] as const, ...row.days.map((day) => [day.date, day] as const),
  ].map(([period, value]) => [row.cli, period, value.input, value.output, value.cost ?? "", value.partial, value.localTokens].join(",")))].join("\n") + "\n";
}
