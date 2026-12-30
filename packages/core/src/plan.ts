import { Plan, type TaskSpec } from "@nexus/protocol";

const normalize = (glob: string) => glob.replace(/^\.\//, "").replace(/\/$/, "/**").split("/");

/** Wildcard intersection over sequences; `star` matches any run of items. */
function intersects<T>(a: T[], b: T[], star: (x: T) => boolean, same: (x: T, y: T) => boolean): boolean {
  if (a.length && star(a[0]!)) return intersects(a.slice(1), b, star, same) || (b.length > 0 && intersects(a, b.slice(1), star, same));
  if (b.length && star(b[0]!)) return intersects(b, a, star, same);
  if (!a.length || !b.length) return a.length === b.length;
  return same(a[0]!, b[0]!) && intersects(a.slice(1), b.slice(1), star, same);
}

/** Can the two globs match a common path? With `literalB`, b is a real file path. */
export function globsOverlap(a: string, b: string, literalB = false): boolean {
  return intersects(normalize(a), literalB ? b.split("/") : normalize(b), (s) => s === "**", (x, y) =>
    intersects([...x], [...y].map((c) => (literalB && (c === "*" || c === "?") ? `\\${c}` : c)),
      (c) => c === "*", (p, q) => p === "?" || q === "?" || p === q.replace("\\", "")));
}

export const matchesAny = (globs: string[], file: string) => globs.some((g) => globsOverlap(g, file, true));

/** Returns the problems that make a plan unsafe to run; empty means valid. */
export function checkPlan(input: unknown): { plan?: Plan; problems: string[] } {
  const parsed = Plan.safeParse(input);
  if (!parsed.success) return { problems: parsed.error.issues.map((i) => `${i.path.join(".")}: ${i.message}`) };
  const { tasks } = parsed.data;
  const byId = new Map(tasks.map((t) => [t.id, t]));
  const problems: string[] = [];
  if (byId.size !== tasks.length) problems.push("duplicate task id");
  for (const t of tasks) for (const d of t.dependsOn) if (!byId.has(d)) problems.push(`${t.id} depends on unknown task ${d}`);
  if (problems.length) return { problems };

  const ancestors = new Map<string, Set<string>>();
  const pending = new Set<TaskSpec>(tasks);
  while (pending.size) {
    const ready = [...pending].filter((t) => t.dependsOn.every((d) => ancestors.has(d)));
    if (!ready.length) return { problems: [`dependency cycle among: ${[...pending].map((t) => t.id).join(", ")}`] };
    for (const t of ready) {
      ancestors.set(t.id, new Set(t.dependsOn.flatMap((d) => [d, ...ancestors.get(d)!])));
      pending.delete(t);
    }
  }
  for (const [i, a] of tasks.entries()) {
    for (const b of tasks.slice(i + 1)) {
      if (ancestors.get(a.id)!.has(b.id) || ancestors.get(b.id)!.has(a.id)) continue;
      if (a.paths.some((x) => b.paths.some((y) => globsOverlap(x, y)))) {
        problems.push(`parallel tasks ${a.id} and ${b.id} can touch the same files`);
      }
    }
  }
  return problems.length ? { problems } : { plan: parsed.data, problems };
}
