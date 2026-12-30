import { adapters, runAgent } from "@nexus/adapters";
import { Plan, type Config } from "@nexus/protocol";
import { z } from "zod";
import { git } from "./git.ts";
import { checkPlan } from "./plan.ts";

/** Asks the planner for a DAG; an invalid plan is sent back once for repair. */
export async function planGoal(goal: string, repo: string, config: Config, signal?: AbortSignal): Promise<Plan> {
  const files = (await git(repo, "ls-files")).split("\n").slice(0, 400).join("\n");
  const roles = Object.entries(config.roles)
    .map(([name, r]) => `- ${name} (${r.cli}${r.paths ? `, paths: ${r.paths.join(", ")}` : ""})`).join("\n");
  const schema = z.toJSONSchema(Plan, { io: "input" });
  const base = `Split the goal into the smallest set of coding tasks. Do not write code.
Goal: ${goal}

Roles:
${roles}

Rules: tasks that are not linked by dependsOn must have non-overlapping "paths" globs. Put shared types or contracts in an earlier task that others depend on. Each prompt must be self-contained.

Repository files:
${files}

Reply with only JSON matching this schema:
${JSON.stringify(schema)}`;

  let prompt = base;
  let problems: string[] = [];
  for (let attempt = 0; attempt < 2; attempt++) {
    const result = await runAgent(adapters[config.planner.cli], {
      cwd: repo, prompt, role: config.planner, jsonSchema: schema, signal, timeoutMs: config.taskTimeoutMs,
    });
    if (!result.ok) throw new Error(`planner failed: ${result.error}`);
    let json: unknown;
    try {
      json = JSON.parse(result.text.slice(result.text.indexOf("{"), result.text.lastIndexOf("}") + 1));
    } catch { /* reported by checkPlan */ }
    const checked = checkPlan(json);
    problems = checked.problems;
    for (const t of checked.plan?.tasks ?? []) if (!config.roles[t.role]) problems.push(`unknown role ${t.role}`);
    if (checked.plan && !problems.length) return checked.plan;
    prompt = `${base}\n\nYour previous plan was rejected:\n${problems.join("\n")}\nPrevious reply:\n${result.text}`;
  }
  throw new Error(`planner produced an invalid plan: ${problems.join("; ")}`);
}
