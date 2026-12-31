import { expect, test } from "vitest";
import { checkPlan, globsOverlap, matchesAny } from "@nexus/core";

const task = (id: string, paths: string[], dependsOn: string[] = []) => ({ id, title: id, role: "backend", prompt: id, paths, dependsOn });

test("glob overlap", () => {
  expect(globsOverlap("src/**", "src/api/*.ts")).toBe(true);
  expect(globsOverlap("src/*.ts", "src/*.md")).toBe(false);
  expect(globsOverlap("src/api/", "src/ui/**")).toBe(false);
  expect(globsOverlap("**/*.test.ts", "src/a.test.ts")).toBe(true);
  expect(matchesAny(["src/*"], "src/a/b.ts")).toBe(false);
});

test("rejects a cycle", () => {
  expect(checkPlan({ tasks: [task("a", ["a"], ["b"]), task("b", ["b"], ["a"])] }).problems[0]).toMatch(/cycle/);
});

test("rejects parallel tasks sharing files, allows ordered ones", () => {
  expect(checkPlan({ tasks: [task("a", ["src/**"]), task("b", ["src/x.ts"])] }).plan).toBeUndefined();
  expect(checkPlan({ tasks: [task("a", ["src/**"]), task("b", ["src/x.ts"], ["a"])] }).plan).toBeDefined();
});

test("warns about a missing shared contract and recognizes transitive contract dependencies", () => {
  const api = task("api", ["api/**"]), ui = { ...task("ui", ["ui/**"]), role: "frontend" };
  expect(checkPlan({ tasks: [api, ui] }).warnings).toHaveLength(1);
  expect(checkPlan({ tasks: [task("types", ["types/**"]), { ...api, dependsOn: ["types"] },
    { ...ui, dependsOn: ["types"] }] }).warnings).toEqual([]);
  expect(checkPlan({ tasks: [task("integration", ["safe/**"])] }).plan).toBeUndefined();
  expect(checkPlan({ tasks: [task("api", ["../outside"])] }).plan).toBeUndefined();
  expect(matchesAny(["safe/file"], "safe/**")).toBe(false);
});
