import { accountStatus, discoverAgents } from "@nexus/adapters";
import type { CliName, Config, RoleConfig } from "@nexus/protocol";
import type { Store, UsageSummary } from "@nexus/storage";

const enabled = (config: Config) => new Set(config.enabledAgents ?? [config.planner, ...Object.values(config.roles)].map((r) => r.cli));

/** Avoid automatically sending a task to an unconfigured or signed-out provider. */
export type ReadyAgents = (config: Config) => Promise<CliName[]>;
export const readyAgents: ReadyAgents = async (config) => {
  const selected = enabled(config);
  const agents = (await discoverAgents()).filter((a) => selected.has(a.cli) && (a.status === "Ready" || a.status === "Auth missing"));
  const usable = await Promise.all(agents.map(async (a) => {
    const role = standInRole(config, a.cli, config.planner);
    const refs = Object.values(role.env ?? {});
    if (refs.length) return refs.every((ref) => !!process.env[ref.slice(4)]);
    const account = await accountStatus(a);
    return ["signed in", "configured"].includes(account.state) ||
      a.cli === "opencode" && !!role.model?.endsWith("-free");
  }));
  return agents.filter((_, i) => usable[i]).map((a) => a.cli);
};

/** Share of the tightest reported window still free; undefined when the CLI reports no limit. */
export function headroom(usage?: UsageSummary) {
  const windows = Object.values(usage?.quota ?? {});
  return windows.length ? Math.max(0, 1 - Math.max(...windows.map((w) => w.utilization))) : undefined;
}

/** Agents whose reported limit is already used up. */
export const spentAgents = (store: Store) => new Set(store.usage().filter((u) => headroom(u) === 0).map((u) => u.cli));

/** Prefer the most reported headroom. Unknown quotas follow, least recent usage first. */
export function standIns(config: Config, ready: CliName[], usage: UsageSummary[], spent: Set<CliName>): CliName[] {
  const of = (cli: CliName) => usage.find((u) => u.cli === cli);
  const selected = enabled(config);
  return ready.filter((cli) => !spent.has(cli) && selected.has(cli) && headroom(of(cli)) !== 0)
    .sort((a, b) => (headroom(of(b)) ?? -1) - (headroom(of(a)) ?? -1)
      || (of(a)?.rolling.tokens ?? 0) - (of(b)?.rolling.tokens ?? 0));
}

/** The replacement works as the operator already set that agent up, under the task's own limits. */
export function standInRole(config: Config, cli: CliName, original: RoleConfig): RoleConfig {
  const mine = [config.planner, ...Object.values(config.roles)].filter((r) => r.cli === cli && !/^(?:local|nexus-local)\//.test(r.model ?? ""));
  const source = mine.find((r) => r.model) ?? mine[0];
  return {
    cli, model: source?.model, effort: source?.effort, env: source?.env, transport: source?.transport,
    paths: original.paths, instructions: original.instructions, readOnly: original.readOnly,
  };
}

export const who = (role: { cli: CliName; model?: string; effort?: string }) =>
  role.cli + (role.model ? ` (${role.model}${role.effort ? ", " + role.effort : ""})` : "");

/** The next agent to try, or undefined. `spent` collects those that ran out. */
export async function nextStandIn(config: Config, original: RoleConfig, store: Store | undefined, spent: Set<CliName>, ready: ReadyAgents) {
  if (!config.handover) return;
  const [cli] = standIns(config, await ready(config), store?.usage() ?? [], spent);
  return cli && standInRole(config, cli, original);
}
