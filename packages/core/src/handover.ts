import {
  accountStatus, claudeIdentity, discoverAgents, inspectAgent, listAccounts, readLimits, resetTime, seatKey, type Limit,
} from "@nexus/adapters";
import type { CliName, Config, RoleConfig } from "@nexus/protocol";
import type { Store, UsageSummary } from "@nexus/storage";

const enabled = (config: Config) => new Set(config.enabledAgents ?? [config.planner, ...Object.values(config.roles)].map((r) => r.cli));

const signedIn = (state: string) => state === "signed in" || state === "configured";

/** What can be learned about one sign-in before work is sent to it. */
export interface AccountProbe {
  signedIn(cli: CliName, account?: string): Promise<boolean>;
  /** Undefined where the CLI cannot say. */
  limits(cli: CliName, account?: string): Promise<Limit[] | undefined>;
}
export const liveProbe: AccountProbe = {
  async signedIn(cli, account) {
    // With one sign-in, being ready already answered this.
    if (!account && !listAccounts(cli).length) return true;
    return signedIn((await accountStatus(await inspectAgent(cli), undefined, account)).state);
  },
  limits: async (cli, account) => (await readLimits(cli, account, 5000))?.limits,
};
/** For stand-in agents in tests, which have no accounts to ask. */
export const noProbe: AccountProbe = { signedIn: async () => true, limits: async () => undefined };

/** Avoid automatically sending a task to an unconfigured or signed-out provider. */
export type ReadyAgents = (config: Config) => Promise<CliName[]>;
export const readyAgents: ReadyAgents = async (config) => {
  const selected = enabled(config);
  const agents = (await discoverAgents()).filter((a) => selected.has(a.cli) && (a.status === "Ready" || a.status === "Auth missing"));
  const usable = await Promise.all(agents.map(async (a) => {
    const role = standInRole(config, a.cli, config.planner);
    const refs = Object.values(role.env ?? {});
    if (refs.length && refs.every((ref) => !!process.env[ref.slice(4)])) return true;
    const account = refs.length ? undefined : await accountStatus(a);
    if (account && (signedIn(account.state) || a.cli === "opencode" && !!role.model?.endsWith("-free"))) return true;
    if (!config.switchAccounts) return false;
    for (const name of listAccounts(a.cli))
      if (signedIn((await accountStatus(a, undefined, name)).state)) return true;
    return false;
  }));
  return agents.filter((_, i) => usable[i]).map((a) => a.cli);
};

/** Share of the tightest reported window still free; undefined when the CLI reports no limit. */
export function headroom(usage?: Pick<UsageSummary, "quota">) {
  const windows = Object.values(usage?.quota ?? {});
  return windows.length ? Math.max(0, 1 - Math.max(...windows.map((w) => w.utilization))) : undefined;
}

/** Sign-ins whose reported limit is already used up: "cli", or "cli@name" for an added account. */
export const spentAgents = (store: Store) => new Set<string>(store.spentSeats());

/** This agent's sign-ins not known to be out of limit. */
const seats = (config: Config, cli: CliName, spent: Set<string>) =>
  [undefined, ...(config.switchAccounts ? listAccounts(cli) : [])].filter((account) => !spent.has(seatKey(cli, account)));

/** The most limit any of those has left, when known. */
function room(config: Config, cli: CliName, usage: UsageSummary[], spent: Set<string>, store?: Store) {
  const known = seats(config, cli, spent).map((account) => account
    ? headroom({ quota: Object.fromEntries((store?.limits(seatKey(cli, account)) ?? []).map((l) => [l.window, l])) })
    : headroom(usage.find((u) => u.cli === cli)));
  const reported = known.filter((v) => v !== undefined);
  return reported.length ? Math.max(...reported) : undefined;
}

/** Prefer the most reported headroom. Unknown quotas follow, least recent usage first. */
export function standIns(config: Config, ready: CliName[], usage: UsageSummary[], spent: Set<string>, store?: Store): CliName[] {
  const selected = enabled(config);
  const tokens = (cli: CliName) => usage.find((u) => u.cli === cli)?.rolling.tokens ?? 0;
  return ready.filter((cli) => selected.has(cli) && seats(config, cli, spent).length && room(config, cli, usage, spent, store) !== 0)
    .sort((a, b) => (room(config, b, usage, spent, store) ?? -1) - (room(config, a, usage, spent, store) ?? -1) || tokens(a) - tokens(b));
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

export const who = (role: { cli: CliName; account?: string; model?: string; effort?: string }) =>
  role.cli + (role.account ? " · " + role.account : "") + (role.model ? ` (${role.model}${role.effort ? ", " + role.effort : ""})` : "");

/** Whether there is a sign-in at all, then whether it has limit left. */
async function usable({ cli, account, env, model }: RoleConfig, store: Store | undefined, spent: Set<string>, probe: AccountProbe) {
  // The first account can also work from the role's own key, or a free opencode model, with no sign-in.
  const refs = Object.values(env ?? {});
  const keyed = !account && (refs.length > 0 && refs.every((ref) => !!process.env[ref.slice(4)]) || cli === "opencode" && !!model?.endsWith("-free"));
  if (!keyed && !await probe.signedIn(cli, account)) return false;
  const limits = await probe.limits(cli, account);
  if (limits) store?.setLimits(seatKey(cli, account), limits);
  if (!limits?.some((l) => l.utilization >= 1)) return true;
  spent.add(seatKey(cli, account));
  return false;
}

// Messages that mean the limit is used up, as opposed to a passing 429.
const EXHAUSTED = /usage limit|hit your [\w -]{0,30}limit|(session|weekly|spend) limit|limit rejected|quota/i;
const COOLDOWN = 30 * 60_000;

/** A sign-in refused work: remember until when, so the next task does not knock on it again. */
export async function noteLimit(store: Store | undefined, role: RoleConfig, error = "", spent: Set<string>, probe: AccountProbe) {
  const seat = seatKey(role.cli, role.account);
  spent.add(seat);
  if (!store) return;
  if (store.spentSeats().includes(seat)) return;
  const reset = role.cli === "claude" && EXHAUSTED.test(error) && error.match(/\bresets?\s+(.+)/i)?.[1];
  const at = reset && resetTime(reset);
  if (at) return store.quota(seat, { type: "quota", window: "limit", utilization: 1, resetsAt: at });
  const limits = await probe.limits(role.cli, role.account).catch(() => undefined);
  if (limits?.some((l) => l.utilization >= 1)) return store.setLimits(seat, limits);
  if (EXHAUSTED.test(error)) store.quota(seat, { type: "quota", window: "limit", utilization: 1, resetsAt: Date.now() + COOLDOWN });
}

/** Another sign-in of the same agent, which keeps its model and effort. */
export async function nextAccount(config: Config, current: RoleConfig, store: Store | undefined, spent: Set<string>, probe: AccountProbe) {
  if (!config.switchAccounts || !listAccounts(current.cli).length) return;
  const left = (account?: string) => headroom({ quota: Object.fromEntries((store?.limits(seatKey(current.cli, account)) ?? []).map((l) => [l.window, l])) }) ?? -1;
  for (const account of seats(config, current.cli, spent).sort((a, b) => left(b) - left(a)))
    if (await usable({ ...current, account }, store, spent, probe)) return { ...current, account };
}

/**
 * The next sign-in to try, or undefined: first another account of the agent in hand, then the agent
 * with the most limit left. `spent` collects the sign-ins that ran out.
 */
export async function nextStandIn(config: Config, original: RoleConfig, store: Store | undefined, spent: Set<string>, ready: ReadyAgents,
  current: RoleConfig = original, probe: AccountProbe = noProbe): Promise<RoleConfig | undefined> {
  const account = await nextAccount(config, current, store, spent, probe);
  if (account) return account;
  if (!config.handover) return;
  const candidates = (await ready(config)).filter((cli) => cli !== current.cli);
  const cache = new Map<string, Limit[] | undefined>();
  if (store) await Promise.all(candidates.flatMap((cli) => seats(config, cli, spent).map(async (name) => {
    const key = seatKey(cli, name);
    const limits = await probe.limits(cli, name).catch(() => undefined);
    cache.set(key, limits);
    if (limits?.length) store.setLimits(key, limits);
  })));
  const checked = { signedIn: probe.signedIn.bind(probe), limits: (cli: CliName, name?: string) =>
    cache.has(seatKey(cli, name)) ? Promise.resolve(cache.get(seatKey(cli, name))) : probe.limits(cli, name) };
  for (const cli of standIns(config, candidates, store?.usage() ?? [], spent, store)) {
    if (cli === current.cli) continue;
    for (const name of seats(config, cli, spent)) {
      const role = { ...standInRole(config, cli, original), ...(name ? { account: name } : {}) };
      if (await usable(role, store, spent, checked)) return role;
    }
  }
}

/** Whether two sign-ins are one subscription, which would add no limit. */
export async function sameSubscription(cli: CliName, account: string) {
  const identity = async (name?: string) => cli === "claude" ? claudeIdentity(name) : (await readLimits(cli, name))?.identity;
  const [mine, other] = [await identity(), await identity(account)];
  return !!mine && mine === other;
}
