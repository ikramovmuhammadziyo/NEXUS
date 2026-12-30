#!/usr/bin/env -S node --disable-warning=ExperimentalWarning
import { execFileSync } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { createInterface } from "node:readline/promises";
import { parseArgs } from "node:util";
import { checkPlan, openRepo, planGoal, runPlan } from "@nexus/core";
import { probeHealth } from "@nexus/adapters";
import { Config, type Plan } from "@nexus/protocol";
import { Store } from "@nexus/storage";

const USAGE = `nexus doctor
nexus goal "<objective>" [--yes] [--no-merge] [--plan plan.json] [--json]
nexus usage`;

const dataDir = process.env.NEXUS_DATA ?? join(homedir(), ".local/share/nexus");
const configPath = process.env.NEXUS_CONFIG ?? join(homedir(), ".config/nexus/config.json");

async function main() {
  const { values, positionals } = parseArgs({
    allowPositionals: true,
    options: {
      yes: { type: "boolean" }, "no-merge": { type: "boolean" }, json: { type: "boolean" },
      plan: { type: "string" }, help: { type: "boolean", short: "h" },
    },
  });
  const [command, goal = ""] = positionals;
  const config = Config.parse(existsSync(configPath) ? JSON.parse(readFileSync(configPath, "utf8")) : {});

  if (command === "doctor") {
    for (const tool of ["git", "claude", "opencode"]) {
      try {
        const version = execFileSync(tool, ["--version"], { encoding: "utf8", timeout: 10_000 }).trim().split("\n").at(-1);
        console.log(`[ok]      ${tool}  ${version}`);
      } catch {
        console.log(`[missing] ${tool}`);
        process.exitCode = 1;
      }
    }
    // Optional component: the local fallback endpoint. Reported, but not a failure.
    const llama = await probeHealth();
    console.log(llama.ok
      ? `[ok]      llama-server ${llama.status} (${llama.latencyMs} ms)`
      : `[warn]    llama-server ${llama.status}: local fallback unavailable${llama.error ? ` (${llama.error})` : ""}`);
    return;
  }

  const store = new Store(join(dataDir, "nexus.db"));
  if (command === "usage") {
    console.log("Local metered estimates (not provider quota):");
    console.log("5h:", store.usageSince(Date.now() - 5 * 3_600_000));
    console.log("7d:", store.usageSince(Date.now() - 7 * 86_400_000));
    return;
  }
  if (command !== "goal" || (!goal && !values.plan)) {
    console.log(USAGE);
    process.exitCode = values.help ? 0 : 2;
    return;
  }

  const abort = new AbortController();
  process.once("SIGINT", () => abort.abort());
  process.once("SIGTERM", () => abort.abort());
  // Diagnostics go to stderr so --json keeps stdout machine-readable.
  const log = values.json ? console.error : console.log;
  const { root } = await openRepo(process.cwd());

  let plan: Plan;
  if (values.plan) {
    const checked = checkPlan(JSON.parse(readFileSync(values.plan, "utf8")));
    if (!checked.plan) throw new Error(checked.problems.join("; "));
    plan = checked.plan;
  } else {
    log(`Planning with ${config.planner.cli}...`);
    plan = await planGoal(goal, root, config, abort.signal);
  }
  for (const t of plan.tasks) {
    log(`  ${t.id} [${t.role}/${config.roles[t.role]?.cli ?? "?"}] ${t.title}  (${t.paths.join(", ")})`
      + (t.dependsOn.length ? `  after ${t.dependsOn.join(", ")}` : ""));
  }
  if (!values.yes) {
    if (!process.stdin.isTTY) throw new Error("not a terminal: pass --yes to approve the plan");
    const prompt = createInterface({ input: process.stdin, output: process.stderr });
    const answer = await prompt.question("Run this plan? [y/N] ");
    prompt.close();
    if (!/^y/i.test(answer)) return;
  }

  const report = await runPlan({
    repo: root, goal: goal || "plan file", plan, config, store, logDir: join(dataDir, "logs"),
    merge: !values["no-merge"], signal: abort.signal,
    onStatus: (id, status, detail) => log(`${status.padEnd(9)} ${id}${detail ? `  ${detail}` : ""}`),
    onEvent: (id, e) => {
      if (e.type === "tool") log(`          ${id}: ${e.name}`);
      if (e.type === "quota") log(`          ${id}: ${e.window} quota ${Math.round(e.utilization * 100)}% used`);
    },
  });
  if (values.json) console.log(JSON.stringify(report));
  else console.log(report.error ? `Failed: ${report.error}\nKept in .worktrees/ on ${report.integrationBranch}`
    : report.merged ? "Merged." : `Ready on ${report.integrationBranch}`);
  if (report.error) process.exitCode = 1;
}

main().catch((error) => {
  console.error(`nexus: ${error.message}`);
  process.exitCode = 1;
});
