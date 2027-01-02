#!/usr/bin/env -S node --disable-warning=ExperimentalWarning
import { existsSync, readFileSync } from "node:fs";
import { homedir } from "node:os";
import { join, resolve } from "node:path";
import { createInterface } from "node:readline/promises";
import { parseArgs, stripVTControlCharacters } from "node:util";
import {
  approveTask, checkHealth, checkPlan, connectMemory, exportRun, inspectRepo, NexusEngine, openRepo, planGoal, pruneMissing, readLog,
  reconcile, reportOf, retryRun, reviewRun, runPlan, serialize, type PermissionPrompt,
} from "@nexus/core";
import { useAccountDir, useKeyFile, discoverAgents } from "@nexus/adapters";
import type { Config, Plan } from "@nexus/protocol";
import { isTrusted, readConfig, redact, Store, trustFolder, usageCsv, writeConfig } from "@nexus/storage";
import { desktopChat, desktopHistory } from "./chat.ts";
import { interactiveEngine, serve } from "./session.ts";

const USAGE = `NEXUS CLI v1.0  ·  Local Multi-Agent Orchestrator

  nexus                                  Open the terminal workspace
  nexus chat --json --list             List project conversations and planner settings
  nexus chat --json [--run id|latest]    Read a plan-mode prompt on stdin, or resume with empty stdin
  nexus interactive [--local] [--plan plan.json]
  nexus init [--yes]                     Discover and select agents
  nexus trust                            Allow agents to run in this folder (asked on first run)
  nexus doctor [--prune] [--json]         Check Git, CLIs, storage and llama.cpp
  nexus goal "<objective>" [--yes] [--no-merge] [--plan plan.json] [--json]
  nexus status [run-id] [--json]          Inspect this repository's latest run
  nexus logs <task-id> [--run id]         Read the worker's JSONL stream
  nexus memory [add "<note>"] [--json]    Shared repository ledger
  nexus memory add --as codex "<note>"    Attribute a note from a hand-started agent
  nexus memory connect                    Point every agent's instruction file at the ledger
  nexus usage [--json | --csv]            Rolling five hours and seven days
  nexus export [run-id] [--json]          Write an HTML and Markdown report of who did what
  nexus merge [run-id] [--yes] [--json]   Retest and merge a prepared run
  nexus retry [run-id] [--yes] [--json]   Run unfinished workers again
  nexus approve <task-id> [--run id]      Accept a quarantined out-of-bounds diff
  nexus serve                            Start the local JSON-RPC service
  nexus attach                           Reconnect to a running workspace

  In the workspace type / for commands, /help for keys, /detach to disconnect.`;

const dataDir = resolve(process.env.NEXUS_DATA ?? join(homedir(), ".local/share/nexus"));
const configPath = resolve(process.env.NEXUS_CONFIG ?? join(homedir(), ".config/nexus/config.json"));
const tty = !!process.stdin.isTTY && !!process.stdout.isTTY;
const printable = (s: string) => stripVTControlCharacters(s).replace(/[\x00-\x08\x0b-\x1f\x7f-\x9f]/g, "");
const json = (v: unknown) => console.log(JSON.stringify(v));

async function question(label: string, signal: AbortSignal) {
  const reader = createInterface({ input: process.stdin, output: process.stderr });
  try { return (await reader.question(label, { signal })).trim().toLowerCase(); }
  finally { reader.close(); }
}

function permissions(): PermissionPrompt | undefined {
  if (!process.stdin.isTTY) return;
  const ask = serialize();
  return (id, req, signal, cwd) => ask(async () => {
    signal.throwIfAborted();
    const answer = await question(printable(`\n[${id}] ${req.toolName} · ${cwd}\n${req.commandOrPath}\n[y] once [a] this swarm [n] deny [s] skip task > `), signal);
    return answer === "y" ? "ALLOW_ONCE" : answer === "a" ? "ALLOW_SWARM" : answer === "s" ? "SKIP" : "DENY";
  });
}

async function memory(store: Store, args: string[], asJson: boolean, as?: string) {
  const here = await inspectRepo(process.cwd());
  const worker = store.workerAt(here.root);
  const root = worker?.root ?? here.root;
  if (args[0] === "connect") {
    if (worker) throw new Error("Connect memory from the parent project before starting a run");
    const written = connectMemory(here.root);
    if (asJson) return json({ root, written });
    return console.log(written.length ? `Connected ${written.join(", ")} in ${root}. Commit them so worktrees see them.` : "Already connected.");
  }
  if (as && !/^[a-z0-9_-]{1,30}$/i.test(as)) throw new Error("--as takes a short agent name such as claude or codex");
  if (args[0] === "add") {
    const text = args.slice(1).join(" ").trim();
    if (!text) throw new Error('Use nexus memory add "<note>"');
    const live = worker && ["RUNNING", "WAIT_PERM", "RETRYING"].includes(worker.status) ? worker : undefined;
    store.addMemory(live?.runId ?? "manual", live?.taskId ?? "*", live?.author ?? as ?? "user", text, root);
    if (!asJson) console.log("Shared note saved.");
  } else if (args.length) throw new Error("Use nexus memory, nexus memory add or nexus memory connect");
  const rows = store.recentMemory(40, root);
  if (asJson) json(rows);
  else if (!args.length) {
    console.log("SHARED MEMORY · " + root);
    for (const m of rows) console.log(printable(`[${m.author}/${m.taskId}] ${m.content}`));
    if (!rows.length) console.log("No shared notes yet.");
  }
}

async function doctor(store: Store, root: string, config: Config, asJson: boolean, prune: boolean) {
  const { ok, version, gitCapable, repo, sqlite, tools, llama, lines } = await checkHealth(store, root, config);
  const trusted = !!repo && isTrusted(dataDir, repo.root);
  const warnings = trusted ? await reconcile(store, repo!.root)
    : repo ? ["This folder is not trusted yet; run nexus here once, or nexus trust"] : [];
  const removed = prune && trusted ? await pruneMissing(store, repo!.root) : [];
  if (asJson) json({ ok, version, gitCapable, repo, sqlite, tools, llama, warnings, removed });
  else {
    for (const line of lines) console.log(line);
    for (const w of warnings) console.log("[warn] " + printable(w));
    for (const path of removed) console.log("[pruned] " + path);
  }
  if (!ok) process.exitCode = 1;
}

async function main() {
  const { values, positionals } = parseArgs({
    allowPositionals: true,
    options: {
      yes: { type: "boolean", short: "y" }, "no-merge": { type: "boolean" }, json: { type: "boolean" },
      plan: { type: "string" }, help: { type: "boolean", short: "h" }, local: { type: "boolean" },
      list: { type: "boolean" }, managed: { type: "boolean" }, run: { type: "string" }, version: { type: "boolean", short: "v" },
      csv: { type: "boolean" }, prune: { type: "boolean" }, as: { type: "string" },
    },
  });
  const [command = "interactive", ...args] = positionals;
  const goal = args.join(" ");
  if (values.list && command !== "chat") throw new Error("Use --list with chat --json");
  if (values.version) { console.log("NEXUS CLI v1.0.0"); return; }
  if (values.help || command === "help" || (!tty && !positionals.length)) { console.log(USAGE); return; }
  if (!["chat", "interactive", "init", "trust", "doctor", "usage", "memory", "goal", "serve", "attach", "merge", "retry", "approve", "status", "logs", "export"].includes(command)) {
    console.error(USAGE);
    process.exitCode = 2;
    return;
  }

  const store = new Store(join(dataDir, "nexus.db"));
  // The service changes directory to the repository root. Preserve paths supplied from a subfolder.
  process.env.NEXUS_DATA = dataDir;
  process.env.NEXUS_CONFIG = configPath;
  useKeyFile(join(dataDir, "keys.json"));
  useAccountDir(join(dataDir, "accounts"));
  const asJson = !!values.json;
  const log = (message: string) => (asJson ? console.error : console.log)(printable(message));
  try {
    if (command === "memory") return await memory(store, args, asJson, values.as);
    const config = readConfig(configPath);
    const current = await inspectRepo(process.cwd()).catch(() => ({ root: process.cwd(), branch: "" }));
    const { root, branch } = current;
    if (command === "trust") { trustFolder(dataDir, root); return log("Trusted " + root); }
    if (command === "doctor") return await doctor(store, root, config, asJson, !!values.prune);
    if (command === "usage") {
      const rows = store.usage(config.enabledAgents ?? []);
      if (asJson) json(rows);
      else if (values.csv) process.stdout.write(usageCsv(rows));
      else {
        console.log("Local metered estimates · 5h rolling / 7 calendar days");
        if (!rows.length) console.log("No usage recorded.");
        for (const u of rows) {
          const usd = (v: typeof u.rolling) => v.cost == null ? "—" : "$" + v.cost.toFixed(4) + (v.partial ? " (partial)" : "");
          console.log(`${u.cli} · 5h ${u.rolling.tokens} tokens ${usd(u.rolling)} · 7d ${u.week.tokens} tokens ${usd(u.week)}`);
          console.log("  " + u.days.map((d) => d.date.slice(5) + " " + d.tokens).join(" · "));
        }
      }
      return;
    }
    // Only reads the database, so like status it needs no trust.
    if (command === "export") {
      const run = args[0] ? store.run(args[0]) : store.latest(root);
      if (!run || run.root !== root) throw new Error("No matching run for this repository");
      const paths = exportRun(store, run, dataDir);
      if (asJson) json(paths); else log(paths.html + "\n" + paths.markdown);
      return;
    }
    // Nothing from the folder may run (agents, worktrees, hooks) before the operator trusts it.
    const runsCode = ["chat", "interactive", "attach", "goal", "serve", "merge", "retry", "approve"].includes(command)
      || (command === "init" && tty && !values.yes);
    if (runsCode && !isTrusted(dataDir, root)) {
      if (!tty || asJson) throw new Error(`this folder is not trusted yet: ${root}\nRun nexus here once, or nexus trust.`);
      const { askTrust } = await import("@nexus/tui");
      if (!await askTrust(root)) {
        process.exitCode = 1;
        return console.error("nexus: folder not trusted; nothing was run.");
      }
      trustFolder(dataDir, root);
    }
    if (command === "chat") {
      if (values.list) {
        if (!asJson || values.run !== undefined || args.length) throw new Error("Use nexus chat --json --list");
        return json(desktopHistory(store, root, config));
      }
      if (!asJson || tty || args.length) throw new Error("Use nexus chat --json [--run id|latest] with piped input");
      return json(await desktopChat(store, root, config, values.run, process.stdin));
    }
    const warnings = branch && isTrusted(dataDir, root) ? await reconcile(store, root) : [];
    if (command === "serve") return await serve(store, root, dataDir, !!values.managed);
    const planFile: Plan | undefined = values.plan ? JSON.parse(readFileSync(values.plan, "utf8")) : undefined;
    if (command === "init" && (!tty || values.yes)) {
      const agents = await discoverAgents();
      if (!values.yes) {
        if (asJson) json(agents);
        else for (const t of agents) log(t.cli + " · " + t.status);
        return;
      }
      const enabledAgents = agents.filter((a) => a.status === "Ready").map((a) => a.cli);
      const { routeRoles } = await import("@nexus/tui");
      writeConfig(configPath, routeRoles(config, enabledAgents));
      if (asJson) json({ configPath, enabledAgents }); else log("Saved " + configPath);
      return;
    }

    if (command === "interactive" || command === "attach" || command === "init") {
      if (!tty || asJson) throw new Error("Interactive mode requires a terminal. Use nexus status --json or nexus goal --yes --json.");
      const { runTui } = await import("@nexus/tui");
      const engine = await interactiveEngine(store, root, dataDir, !!values.local);
      const initial = command === "attach" ? "attach" : command === "init" || !existsSync(configPath) ? "onboarding" : undefined;
      try { await runTui({ ...current, store, config, configPath, dataDir, engine, initial, warnings, plan: planFile, goal }); }
      finally {
        engine.close();
        if (engine instanceof NexusEngine) await engine.settled();
      }
      return;
    }
    const abort = new AbortController();
    process.once("SIGINT", () => abort.abort());
    process.once("SIGTERM", () => abort.abort());
    const approve = async (prompt: string) => {
      if (values.yes) return true;
      if (!process.stdin.isTTY) throw new Error("not a terminal: pass --yes to approve the plan");
      return /^y(es)?$/.test(await question(prompt + " [y/N] ", abort.signal));
    };
    const logDir = join(dataDir, "logs");
    if (command !== "goal") {
      const id = values.run ?? (command !== "logs" && command !== "approve" ? args[0] : undefined);
      const run = id ? store.run(id) : store.latest(root);
      if (!run || run.root !== root) throw new Error("No matching run for this repository");
      if (command === "status") {
        if (asJson) json(run);
        else {
          log(`${run.runId}  ${run.status} · ${run.goal}`);
          for (const t of run.tasks) log(`${t.status.padEnd(10)} ${t.id} [${t.cli}]  ${t.detail ?? t.title}`);
          if (run.error) log(run.error);
        }
        return;
      }
      if (command === "logs") {
        const id = args[0] ?? run.tasks[0].id;
        if (!run.tasks.some((t) => t.id === id)) throw new Error("Unknown worker " + id);
        const entries = readLog(logDir, run.runId, id);
        if (asJson) json(entries); else for (const entry of entries) log(entry.raw);
        return;
      }
      if (command === "approve") {
        const task = run.tasks.find((t) => t.id === args[0]);
        if (!task) throw new Error("Unknown worker " + (args[0] ?? ""));
        if (!await approve(`${task.id}: ${task.detail ?? task.status}\nAdd this diff to ${run.integrationBranch}?`)) return;
        const next = await approveTask(store, run.runId, task.id, abort.signal);
        if (asJson) json(reportOf(next));
        else log(next.status === "READY" ? "Approved. Ready to merge: nexus merge " + run.runId : next.error ?? next.status);
        return;
      }
      if (!await approve(`${command} run ${run.runId} on ${run.base}?`)) return;
      const report = command === "retry" ?
        await retryRun(run.runId, { store, logDir, merge: false, signal: abort.signal, onPermission: permissions() }) :
        reportOf(await reviewRun(store, run.runId, true, abort.signal));
      if (asJson) json(report);
      else log(report.error ?? (report.merged ? "Merged." : "Ready on " + report.integrationBranch));
      if (report.error) process.exitCode = 1;
      return;
    }
    if (!goal && !planFile) throw new Error("Provide an objective or --plan plan.json");
    await openRepo(root);
    if (!planFile) log(`Planning with ${config.planner.cli}…`);
    const checked = checkPlan(planFile ?? await planGoal(goal, root, config, abort.signal, store, undefined,
      { notify: log, plannedBy: (role) => { config.planner = role; } }), config);
    if (!checked.plan) throw new Error(checked.problems.join("; "));
    for (const w of checked.warnings) log("Warning: " + w);
    for (const t of checked.plan.tasks) {
      log(`  ${t.id} [${t.role}/${config.roles[t.role].cli}] ${t.title}  (${t.paths.join(", ")})`
        + (t.dependsOn.length ? `  after ${t.dependsOn.join(", ")}` : ""));
    }
    if (!await approve("Run this plan?")) return;
    const report = await runPlan({
      repo: root, goal: goal || "plan file", plan: checked.plan, config, store, logDir, onPermission: permissions(),
      merge: !values["no-merge"] && (config.autoMerge ?? true), signal: abort.signal,
      onStatus: (id, status, detail) => log(`${status.padEnd(9)} ${id}${detail ? "  " + detail : ""}`),
      onEvent: (id, e) => {
        if (e.type === "tool") log(`          ${id}: ${e.name}`);
        if (e.type === "quota") log(`          ${id}: ${e.window} quota ${Math.round(e.utilization * 100)}% used`);
      },
    });
    if (asJson) json(report);
    else log(report.error ? `Failed: ${report.error}\nKept in .worktrees/ on ${report.integrationBranch}`
      : report.merged ? "Merged." : `Ready on ${report.integrationBranch}`);
    if (report.error) process.exitCode = 1;
  } finally { store.close(); }
}

main().catch((error) => {
  console.error("nexus: " + printable(redact(error.message ?? String(error))));
  process.exitCode = 1;
});
