import { randomUUID } from "node:crypto";
import { join } from "node:path";
import { adapters, lendSkills, seatKey, localProvider, runAcpAgent, runAgent, sharedSkills, SKILLS_DIR, type AgentAdapter } from "@nexus/adapters";
import { Plan, type AgentEvent, type CliName, type Config, type RoleConfig } from "@nexus/protocol";
import type { Store } from "@nexus/storage";
import { z } from "zod";
import { exclude, git, gitNoHooks, openRepo } from "./git.ts";
import { liveProbe, nextStandIn, noProbe, noteLimit, readyAgents, spentAgents, who, type AccountProbe, type ReadyAgents } from "./handover.ts";
import { sharedMemory } from "./memory.ts";
import { checkPlan } from "./plan.ts";

/** Plan in an isolated checkout too. Some print-mode agents lack a read-only flag. */
export async function planGoal(goal: string, repo: string, config: Config, signal?: AbortSignal, store?: Store,
  adapter?: AgentAdapter, extra: {
    /** The plan the operator sent back, with everything they asked to change. */
    revise?: { plan: Plan; feedback: string[] };
    notify?: (message: string) => void;
    plannedBy?: (role: RoleConfig) => void;
    readyAgents?: ReadyAgents;
    probe?: AccountProbe;
  } = {}): Promise<Plan> {
  const original = { ...config.planner, readOnly: true, autoApprove: false };
  let planner = original;
  if (config.enabledAgents && !config.enabledAgents.includes(planner.cli)) throw new Error(`Planner ${planner.cli} is disabled`);
  const { root } = await openRepo(repo);
  const files = (await git(root, "ls-files")).split("\n").slice(0, 400).join("\n");
  const roles = Object.entries(config.roles).filter(([, r]) => !config.enabledAgents || config.enabledAgents.includes(r.cli))
    .map(([name, r]) => `- ${name} (${r.cli}/${r.model ?? "default"}, paths: ${r.paths?.join(", ") ?? "**"}${r.readOnly ? ", read-only" : ""})`
      // A custom role is only useful if the planner knows what it is for.
      + (r.instructions ? `: ${r.instructions.slice(0, 160)}` : "")).join("\n");
  // Claude Code 2.1.358 rejects a schema that names the 2020-12 dialect.
  const { $schema: _, ...schema } = z.toJSONSchema(Plan);
  const base = `Split the goal into the smallest set of coding tasks. Inspect files only. Do not write code.
${planner.instructions ?? ""}
Goal: ${goal}

Roles:
${roles}

Rules: tasks that are not linked by dependsOn must have non-overlapping relative "paths" globs. Put shared types or contracts in an earlier task that others depend on. Each prompt must be self-contained. Use only the listed roles. Use *, ?, or ** for patterns.

Repository files:
${files}

${store ? sharedMemory(store, root) : ""}
${extra.revise ? `\nYour previous plan:\n${JSON.stringify(extra.revise.plan)}\nThe user did not approve it and asked for these changes:\n- ${extra.revise.feedback.join("\n- ")}\n` : ""}
Reply with only JSON matching this schema:
${JSON.stringify(schema)}`;

  const id = "plan-" + randomUUID().slice(0, 8);
  const cwd = join(root, ".worktrees", id);
  const skills = sharedSkills(config, root);
  if (skills.length) await exclude(root, `/${SKILLS_DIR}/`);
  const spent = store ? spentAgents(store) : new Set<CliName>();
  const others = extra.readyAgents ?? (adapter ? async () => [] : readyAgents);
  const probe = extra.probe ?? (adapter ? noProbe : liveProbe);
  const switchTo = async () => {
    const next = await nextStandIn(config, original, store, spent, others, planner, probe);
    if (!next) return false;
    const message = `${who(planner)} hit its limit; ${who(next)} is planning instead.`;
    store?.addMemory(id, "planner", "nexus", message, root);
    extra.notify?.(message);
    planner = { ...next, readOnly: true, autoApprove: false };
    return true;
  };
  const onEvent = (event: AgentEvent) => {
    if (event.type === "usage") store?.addUsage(planner.cli, planner.model, id, "planner", event);
    if (event.type === "quota") store?.quota(seatKey(planner.cli, planner.account), event);
  };
  let prompt = base;
  let problems: string[] = [];
  await gitNoHooks(root, "worktree", "add", "--detach", cwd, "HEAD");
  try {
    if (spent.has(seatKey(planner.cli, planner.account))) await switchTo();
    for (let attempt = 0; attempt < 2; attempt++) {
      const local = localProvider(planner, config.llamaEndpoint);
      const lent = lendSkills(cwd, planner.cli, skills, !!local);
      const request = { cwd, prompt: lent ? lent + "\n\n" + prompt : prompt, role: planner, local, jsonSchema: schema, signal,
        timeoutMs: config.taskTimeoutMs, onEvent, dataDir: store?.directory, autoCompact: config.autoCompact };
      const result = planner.transport === "acp" ? await runAcpAgent(request) : await runAgent(adapter ?? adapters[planner.cli], request);
      if (!result.ok && result.rateLimited) {
        await noteLimit(store, planner, result.error, spent, probe);
        if (await switchTo()) { attempt--; continue; }
      }
      if (!result.ok) throw new Error(`planner failed: ${result.error}`);
      let json: unknown;
      try { json = JSON.parse(result.text.slice(result.text.indexOf("{"), result.text.lastIndexOf("}") + 1)); }
      catch { /* checkPlan generates repair instructions */ }
      const checked = checkPlan(json, config);
      if (checked.plan) {
        extra.plannedBy?.(planner);
        return checked.plan;
      }
      problems = checked.problems;
      prompt = `${base}\n\nYour previous plan was rejected:\n${problems.join("\n")}\nPrevious reply:\n${result.text.slice(0, 30000)}`;
    }
    throw new Error(`planner produced an invalid plan: ${problems.join("; ")}`);
  } finally {
    await gitNoHooks(root, "worktree", "remove", "--force", cwd);
  }
}
