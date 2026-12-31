import { Plan, type Config, type TaskSpec } from "@nexus/protocol";

const normalize = (glob: string) => glob.replace(/^\.\//, "").replace(/\/$/, "/**").split("/");

/** Intersect two glob automata. Each pair of offsets is visited at most once. */
function intersects(a: string[], b: string[], star: string, literal: boolean, same: (x: string, y: string) => boolean) {
  const seen = new Set<number>();
  const visit = (i: number, j: number): boolean => {
    if (i === a.length && j === b.length) return true;
    const key = i * (b.length + 1) + j;
    if (seen.has(key)) return false;
    seen.add(key);
    const left = a[i] === star, right = !literal && b[j] === star;
    if ((left && visit(i + 1, j)) || (right && visit(i, j + 1))) return true;
    if (i === a.length || j === b.length) return false;
    if (left) return visit(i, j + 1);
    if (right) return visit(i + 1, j);
    return same(a[i], b[j]) && visit(i + 1, j + 1);
  };
  return visit(0, 0);
}

export function globsOverlap(a: string, b: string, literalB = false): boolean {
  return intersects(normalize(a), literalB ? b.split("/") : normalize(b), "**", literalB, (x, y) =>
    intersects([...x], [...y], "*", literalB, (p, q) => p === "?" || (!literalB && q === "?") || p === q));
}

export const matchesAny = (globs: string[], file: string) => globs.some((g) => globsOverlap(g, file, true));

export function tiers(plan: Plan) {
  const levels: TaskSpec[][] = [];
  const seen = new Set<string>();
  while (seen.size < plan.tasks.length) {
    const ready = plan.tasks.filter((t) => !seen.has(t.id) && t.dependsOn.every((d) => seen.has(d)));
    if (!ready.length) break;
    levels.push(ready);
    for (const task of ready) seen.add(task.id);
  }
  return levels;
}

export function ancestry(plan: Plan) {
  const ancestors = new Map<string, Set<string>>();
  for (const level of tiers(plan)) for (const t of level)
    ancestors.set(t.id, new Set(t.dependsOn.flatMap((d) => [d, ...ancestors.get(d)!])));
  return ancestors;
}

export interface PlanCheck { plan?: Plan; problems: string[]; warnings: string[] }

export function checkPlan(input: unknown, config?: Config): PlanCheck {
  const parsed = Plan.safeParse(input);
  const warnings: string[] = [], problems: string[] = [];
  if (!parsed.success) return { warnings, problems: parsed.error.issues.map((i) => `${i.path.join(".")}: ${i.message}`) };
  const { tasks } = parsed.data;
  const byId = new Map(tasks.map((t) => [t.id, t]));
  if (new Set(tasks.map((t) => t.id.toLowerCase())).size !== tasks.length) problems.push("duplicate task id");
  for (const t of tasks) {
    for (const d of t.dependsOn) if (!byId.has(d)) problems.push(`${t.id} depends on unknown task ${d}`);
    if (!config) continue;
    if (!Object.hasOwn(config.roles, t.role)) { problems.push(`${t.id}: unknown role ${t.role}`); continue; }
    const role = config.roles[t.role];
    if (config.enabledAgents && !config.enabledAgents.includes(role.cli)) problems.push(`${t.id}: ${role.cli} is disabled`);
    if (role.paths) for (const path of t.paths) {
      if (!role.paths.some((p) => globsOverlap(p, path))) problems.push(`${t.id}: ${path} outside ${t.role} paths`);
    }
  }
  if (problems.length) return { problems, warnings };
  const ancestors = ancestry(parsed.data);
  const missing = tasks.filter((t) => !ancestors.has(t.id));
  if (missing.length) return { warnings, problems: [`dependency cycle among: ${missing.map((t) => t.id).join(", ")}`] };
  for (const [i, a] of tasks.entries()) {
    for (const b of tasks.slice(i + 1)) {
      if (ancestors.get(a.id)!.has(b.id) || ancestors.get(b.id)!.has(a.id)) continue;
      if (a.paths.some((x) => b.paths.some((y) => globsOverlap(x, y)))) {
        problems.push(`parallel tasks ${a.id} and ${b.id} can touch the same files`);
      }
      if ([a.role, b.role].sort().join("/") === "backend/frontend" &&
        ![...ancestors.get(a.id)!].some((id) => {
          const t = byId.get(id)!;
          return ancestors.get(b.id)!.has(id) && /contract|schema|types|interface/i.test([id, t.title, ...t.paths].join(" "));
        })) warnings.push(`${a.id} and ${b.id} have no shared contract or types dependency`);
    }
  }
  return { plan: problems.length ? undefined : parsed.data, problems, warnings };
}
