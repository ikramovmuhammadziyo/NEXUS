import { toolState } from "./tools-view.ts";
import { spawn } from "node:child_process";
import {
  accountStatus, addAccount, discoverAgents, discoverHooks, dropAccount, hasOwnSignIn, interactive, labels, listAccounts, loginMethods,
  logoutArgs, readLimits, removeKeys, saveKey, seatKey, sendKey, type Account, type LoginMethod,
} from "@nexus/adapters";
import {
  archiveRun, checkChange, checkHealth, git, lastMerge, MEMORY_BLOCK, pastRuns, pickReviewer, previewDiff, reconcile, removeRun,
  renameRun, revertMerge, runName, sameSubscription, workingDiff, who, type CheckKind, type EngineAction,
} from "@nexus/core";
import { CliName, type Config, type Plan, type RunRecord } from "@nexus/protocol";
import type { Store } from "@nexus/storage";
import { bg, box, clean, fg, fit, pad, rule, spaces, strong, visibleWidth, wrap, wrapWords } from "./cells.ts";
import { openDialog } from "./edit.ts";
import { copyText } from "./selection.ts";
import { clamp, commands, defaultStatusline, statuslineItems, type Page, type Screen, type Workspace } from "./state.ts";
import type { Press } from "./terminal.ts";

// ---- drawing ----

const spinner = (ui: Workspace) => "⠋⠙⠹⠸⠼⠴⠦⠧⠇⠏"[Math.floor(ui.now / 120) % 10];
const windowed = (rows: string[], at: number, room: number) => rows.slice(Math.max(0, Math.min(at - room + 1, rows.length - room))).slice(0, room);
const tone = { "signed in": "green", configured: "teal", "not signed in": "amber", unknown: "muted", "not installed": "dim" } as const;
const accountName = (a: Account) => a.account ? `${a.cli} · ${a.account}` : a.cli;
const spans: Record<string, string> = { five_hour: "5h", seven_day: "week" };
const spentLimit = (a: Account) => a.limits?.some((l) => l.utilization >= 1);
const resets = (at: number) => {
  const [day, time] = new Date(at).toLocaleString("sv-SE").split(" ");
  return (day === new Date().toLocaleString("sv-SE").split(" ")[0] ? "" : day!.slice(5) + " ") + time!.slice(0, 5);
};
/** What an account has left, where its CLI says; otherwise how it is signed in. */
function meter(a: Account) {
  if (a.same) return "same subscription as the first: adds no limit";
  if (!a.limits?.length) return a.detail;
  const spent = a.limits.filter((l) => l.utilization >= 1);
  if (spent.length) return "limit reached · resets " + resets(Math.max(...spent.map((l) => l.resetsAt)));
  return "used " + a.limits.map((l) => `${spans[l.window] ?? l.window} ${Math.round(l.utilization * 100)}%`).join(" · ");
}

export function accountsPanel(ui: Workspace, width: number, h: number) {
  const w = Math.min(width, 106), narrow = w < 90, roomy = h >= 18;
  const panel = (lines: string[]) => {
    const rows = box(w, heading("Agents · sign-in"), lines, { centered: true });
    const left = spaces(Math.floor((width - w) / 2));
    return [...Array(Math.max(0, Math.floor((h - rows.length) / 2))).fill(""), ...rows.map((line) => left + line)];
  };
  if (!ui.accounts) return panel(["", fg("teal", spinner(ui) + " Checking agent accounts…"), ""]);
  const rows = ui.accounts.map((a, i) => {
    const active = ui.enabled.has(a.cli) && a.state !== "not installed";
    const mark = a.account ? "    " : fg(active ? "green" : "dim", active ? "[x] " : "[ ] ");
    const row = mark + pad(a.account ? "└ " + a.account : labels[a.cli], 19) +
      fg(tone[a.state], pad((a.state === "signed in" ? "● " : a.state === "configured" ? "◉ " : "○ ") + a.state, 18)) +
      (narrow ? "" : fg(spentLimit(a) || a.same ? "amber" : "muted", fit(clean(meter(a)), w - 47)));
    return (i === ui.selected ? fg("green", "→ ") : "  ") + (i === ui.selected ? bg("selection", pad(row, w - 6)) : row);
  });
  const chosen = ui.accounts[ui.selected];
  const out = ui.accounts.filter((a) => a.state === "not signed in").map(accountName);
  const uncertain = ui.accounts.filter((a) => a.state === "unknown").map(accountName);
  return panel([
    ...(roomy ? ["", fg("muted", "  [x] Enabled    ·    Keys are checked when the agent runs."), ""] : []),
    fg("muted", pad("      Agent", 25) + pad("Account", 18) + (narrow ? "" : "Details")), rule(w - 4),
    ...windowed(rows, ui.selected, Math.max(1, h - (narrow ? 8 : 7) - (roomy ? 4 : 0))), rule(w - 4),
    ...(chosen && narrow ? [fg("muted", clean(meter(chosen)))] : []),
    out.length ? fg("amber", "Not signed in: " + out.join(", ")) : uncertain.length ? fg("amber", "Unknown: " + uncertain.join(", ")) :
      fg("muted", "Choose an agent to manage its account."),
    fg("teal", "Enter sign in or add  ·  X sign out  ·  A auto-switch: " + (ui.config.switchAccounts ? "on" : "off")),
    ...(roomy ? [""] : []),
  ]);
}

const when = (t: number) => new Date(t).toLocaleString("sv-SE").slice(0, 16);

export function runsPanel(ui: Workspace, w: number, h: number) {
  const runs = ui.runs ?? [];
  const title = heading("Past runs & chats" + (ui.archived ? " · archived shown" : ""));
  if (!runs.length) return box(w, title, ["No runs here yet. Type /goal followed by what you want.", "", fg("muted", "H show archived  ·  Esc back")]);
  const rows = runs.map((r, i) => {
    const colour = r.status === "MERGED" || r.status === "READY" ? "green" : r.status === "FAILED" ? "red" : r.status === "CANCELLED" ? "dim" : "amber";
    const head = pad(r.runId.slice(0, 8), 10) + pad(when(r.createdAt), 18) + fg(colour, pad(r.status, 11));
    const origin = r.status === "CHAT" && r.parent ? "↳ " + r.parent.slice(0, 8) + " #" + r.forkTurn + " " : "";
    const row = head + fit(origin + (r.archived ? "[archived] " : "") + clean(r.name ?? r.goal).replace(/\s+/g, " "), Math.max(8, w - 45));
    return (i === ui.selected ? fg("green", "→ ") : "  ") + (i === ui.selected ? bg("selection", pad(row, w - 6)) : row);
  });
  return box(w, title, [fg("muted", pad("  Run", 12) + pad("Started", 18) + pad("Status", 11) + "Name or goal"),
    ...windowed(rows, ui.selected, Math.max(3, h - 6)), "",
    fg("muted", "Enter open  ·  T tree  ·  R rename  ·  A archive  ·  D delete  ·  H archived  ·  Esc back")]);
}

/** Lines ready to draw; the key handler counts the same list to stop scrolling at the end. */
function pageLines(page: Page, inner: number) {
  return page.lines.flatMap((text) => text.split("\n")).flatMap((raw) => {
    const line = clean(raw);
    if (page.diff) {
      const colour = line.startsWith("diff ") ? "bright" : line.startsWith("@@") ? "teal" : line.startsWith("+") ? "green" : line.startsWith("-") ? "red" : "ink";
      return (visibleWidth(line) <= inner ? [line] : wrap(line, inner)).map((part) => fg(colour, part));
    }
    return visibleWidth(line) <= inner ? [line] : wrapWords(line, inner);
  });
}

export function pagePanel(ui: Workspace, w: number, h: number) {
  const page = ui.page;
  if (!page) return ["Nothing to show."];
  const inner = w - 4;
  const body = [...(page.busy ? [fg("teal", spinner(ui) + " " + page.busy), fg("muted", "Work in progress continues. Esc cancels.")] : []), ...pageLines(page, inner)];
  const room = Math.max(3, h - 4);
  const top = clamp(ui.scroll, Math.max(1, body.length - room + 1));
  if (ui.scroll > top) ui.scroll = top;
  return box(w, heading(page.title), [...body.slice(top, top + room),
    ...(body.length > room ? [fg("muted", `↑/↓ Scroll · ${top + 1}-${Math.min(body.length, top + room)} of ${body.length}`)] : [])]);
}

function heading(text: string) { return fg("teal", strong(text)); }

// ---- behaviour ----

export interface Context {
  ui: Workspace;
  root: string;
  store: Store;
  engine: { send: (action: EngineAction) => void };
  task: (job: Promise<unknown>) => void;
  open: (screen: Screen) => void;
  keep: (next: Config, notice: string) => void;
  setPlan: (plan: unknown, goal: string, routing?: Config) => void;
  lend: (run: () => Promise<void>) => Promise<void>;
  refresh: () => void;
  openRun: (runId: string) => void;
  forgetPlan: () => void;
  forkAt: (turns: Workspace["chat"], parent: string) => string;
}

const confirm = (ui: Workspace, title: string, yes: string, help: string, act: () => void) =>
  openDialog(ui, title, (choice) => { if (choice === yes) act(); }, ["Cancel", yes], "", false, help);

export function everyday(ctx: Context) {
  const { ui, root, store, task, open, keep } = ctx;
  let checking: AbortController | undefined;
  let checks = 0;
  let scan = 0;

  function show(page: Page) {
    if (ui.screen !== "page") open("page");
    ui.page = page;
    ui.scroll = 0;
  }

  function findRun(id: string) {
    const run = id ? store.run(id) ?? findPrefix(id) : ui.engine.run ?? store.latest(root);
    if (!run || run.root !== root) throw new Error(id ? "This workspace has no run " + id : "No run yet: start with /goal");
    return run;
  }
  function findPrefix(id: string) {
    const match = store.runs(root, 1000).filter((r) => r.runId.startsWith(id));
    return match.length === 1 ? store.run(match[0].runId) : undefined;
  }
  const idle = () => { if (ui.engine.busy || ui.planning) throw new Error("Wait for the running swarm, or /stop it first"); };

  // ---- sign-in ----

  async function accounts() {
    const id = ++scan;
    ui.accounts = undefined;
    const agents = await discoverAgents();
    const list = (await Promise.all(agents.map((a) => Promise.all([
      accountStatus(a), ...(a.path ? listAccounts(a.cli).map((name) => accountStatus(a, undefined, name)) : []),
    ])))).flat();
    if (id !== scan) return;
    ui.agents = agents;
    ui.accounts = list;
    ctx.refresh();
    task(measure(list, id));
    return list;
  }

  /** Filled in once the list is up: asking a CLI for its limits takes a few seconds. */
  async function measure(list: Account[], id: number) {
    await Promise.all(list.filter((a) => a.state === "signed in" && (a.cli === "claude" || a.cli === "codex")).map(async (a) => {
      const report = await readLimits(a.cli, a.account);
      if (report) { a.limits = report.limits; store.setLimits(seatKey(a.cli, a.account), report.limits); }
      if (a.account && await sameSubscription(a.cli, a.account)) a.same = true;
      if (id === scan) ctx.refresh();
    }));
  }

  async function handOver(cli: CliName, args: string[], instruction?: string, account?: string) {
    const program = interactive(cli, args, account);
    await ctx.lend(() => new Promise<void>((resolve, reject) => {
      process.stdout.write(`\nNEXUS: running "${[cli, ...args].join(" ")}"${account ? " for the account " + account : ""}. ${instruction ?? "You come back here when it ends."}\n\n`);
      const child = spawn(program.cmd, program.args, { stdio: "inherit", env: program.env, cwd: root });
      child.once("error", reject);
      child.once("exit", (code) => code === 0 ? resolve() : reject(new Error(`${cli} account setup was cancelled or failed`)));
    }));
  }

  async function recheck(cli: CliName, account?: string) {
    delete ui.models[cli];
    const list = await accounts();
    if (!list || ui.screen !== "accounts") return;
    const at = list.findIndex((a) => a.cli === cli && a.account === account);
    const now = list[at]!;
    ui.selected = at;
    if (!account && ui.previous === "onboarding") {
      if (ui.agents.some((a) => a.cli === cli && a.status === "Ready")) ui.enabled.add(cli);
      else ui.enabled.delete(cli);
    }
    ui.notice = `${accountName(now)}: ${now.state} · ${now.detail}`;
  }

  // The browser decides which account signs in, not NEXUS.
  const another = "The browser signs in the account it already has open: sign out there first, or open the link in a private window.";

  function use(row: Account, method: LoginMethod) {
    const { cli, account } = row;
    const instruction = [method.instruction, account && method.args?.length ? another : ""].filter(Boolean).join(" ") || undefined;
    if (method.args) return task(handOver(cli, method.args, instruction, account).then(() => recheck(cli, account)));
    openDialog(ui, `${labels[cli]} · API key`, (key) => {
      if (method.stdin) return task(sendKey(cli, method.stdin, key, account).then(() => recheck(cli, account)));
      saveKey(cli, method.key!, key, account);
      task(recheck(cli, account));
    }, undefined, "", false, `${method.key} · ${method.note ?? "stored by " + cli} · shown as dots, never logged`);
    ui.dialog!.secret = true;
  }

  function nameAccount(cli: CliName) {
    openDialog(ui, `New ${cli} account · name`, (value) => {
      const name = value.trim().toLowerCase();
      addAccount(cli, name);
      task(accounts().then((list) => {
        if (!list || ui.screen !== "accounts" || ui.dialog) return;
        ui.selected = list.findIndex((a) => a.cli === cli && a.account === name);
        signIn(list[ui.selected]!);
      }));
    }, undefined, "", false, "A short name such as work or second. Its sign-in is kept apart from the first one.");
  }

  function signIn(row: Account) {
    const { cli, account } = row;
    if (row.state === "not installed") throw new Error(`${cli} is not installed on this computer`);
    // A Console sign-in is kept outside the account's folder, so it would replace the first one.
    const methods = loginMethods[cli].filter((m) => !account || (hasOwnSignIn(cli) ? !m.args?.includes("--console") : !!m.key));
    const more = "Add another account…";
    const canAdd = !account && (hasOwnSignIn(cli) || methods.some((m) => m.key && !m.stdin));
    openDialog(ui, "Sign in · " + labels[cli] + (account ? " · " + account : ""), (label) => {
      if (label === more) return nameAccount(cli);
      use(row, methods.find((m) => m.label === label)!);
    }, [...methods.map((m) => m.label), ...(canAdd ? [more] : [])], "", false, `Now: ${row.state} · ${meter(row)}`);
  }

  function removeAccount(row: Account) {
    const cli = row.cli, account = row.account!;
    confirm(ui, "Remove " + accountName(row), "Remove account",
      "Signs this account out and deletes what NEXUS keeps for it. The first account is not touched.", () => task((async () => {
        const args = logoutArgs[cli];
        if (args && row.state === "signed in") await handOver(cli, args, undefined, account);
        removeKeys(cli, account);
        dropAccount(cli, account);
        store.setLimits(seatKey(cli, account), []);
        await accounts();
        ui.selected = clamp(ui.selected, ui.accounts?.length ?? 0);
        ui.notice = "Removed " + accountName(row);
      })()));
  }

  function signOut(row: Account) {
    if (row.account) return removeAccount(row);
    const cli = row.cli;
    if (row.state === "not installed") throw new Error(`${cli} is not installed on this computer`);
    const hasKey = !!row.keys.length;
    const args = logoutArgs[cli];
    const native = cli === "kimi" ? "/logout" : cli === "qwen" ? "/auth" : undefined;
    const localOnly = "Remove only the NEXUS key";
    const full = native ? "Open " + cli + " for " + native : "Sign out";
    openDialog(ui, "Sign out · " + labels[cli], (answer) => {
      if (answer === "Cancel") return;
      if (answer === localOnly) { removeKeys(cli); task(recheck(cli)); return; }
      task((async () => {
        await handOver(cli, args ?? [], native ? `Type ${native} inside ${cli}, then exit to come back.` : undefined);
        if (hasKey && args) removeKeys(cli);
        await recheck(cli);
      })());
    }, ["Cancel", ...(hasKey ? [localOnly] : []), full], "", false,
    native ? `Type ${native} in ${cli} to manage the account for the whole computer. NEXUS keys are separate.` :
      "Sign out affects this agent for the whole computer." + (hasKey ? " It also removes its NEXUS key." : ""));
  }

  function auth(arg: string, out: boolean) {
    const cli = arg ? CliName.options.find((c) => c === arg.toLowerCase()) : undefined;
    if (arg && !cli) throw new Error("Agents: " + CliName.options.join(", "));
    if (ui.screen !== "accounts") open("accounts");
    task(accounts().then((list) => {
      if (ui.screen !== "accounts" || !list || ui.dialog) return;
      // By default the cursor rests on the first agent that needs signing in.
      const at = list.findIndex((a) => cli ? a.cli === cli : out ? ["signed in", "configured"].includes(a.state) : a.state === "not signed in");
      ui.selected = Math.max(0, at);
      if (cli) return out ? signOut(list[ui.selected]!) : signIn(list[ui.selected]!);
      if (out) ui.notice = "Choose an agent and press X to sign it out";
    }));
  }

  // ---- reviewing and tidying runs ----

  async function check(kind: CheckKind, arg: string) {
    const current = ui.page;
    // A check in progress, or one that finished unseen, is shown rather than started again.
    if (!arg && (current?.busy && checking || current?.unread === kind)) { current.unread = undefined; open("page"); ui.page = current; return; }
    let run = arg ? findRun(arg) : ui.engine.run && ui.engine.run.status !== "MERGED" ? ui.engine.run : undefined;
    // With nothing uncommitted, the change meant is the last run's, merged or not.
    if (!arg && !run && !(await workingDiff(root))) run = ui.engine.run ?? store.latest(root);
    const ready = ui.agents.filter((a) => a.status === "Ready").map((a) => a.cli);
    const role = pickReviewer(ui.config, run, ready);
    const title = `/${kind === "security" ? "security-review" : kind} — ${run ? "run " + run.runId.slice(0, 8) : "uncommitted changes"}`;
    const start = () => {
      checking?.abort();
      const controller = checking = new AbortController();
      const page: Page = { title, lines: [], busy: `${who(role)} is ${kind === "verify" ? "building and testing" : "reading the change"}…` };
      show(page);
      checks++;
      task(checkChange(kind, role, root, structuredClone(ui.config), store, run, controller.signal)
        .then((result) => { page.lines = [result.text || "(no findings text)"]; page.title += " · " + result.by; },
          (error) => { page.lines = [fg("red", (error as Error).message)]; })
        .finally(() => {
          checks--;
          page.busy = undefined;
          if (ui.page !== page || ui.screen !== "page") {
            if (controller.signal.aborted) return;
            page.unread = kind;
            ui.page = page;
            ui.notice = `Finished · /${kind === "security" ? "security-review" : kind} shows the result`;
          }
        }));
    };
    if (kind !== "verify") return start();
    confirm(ui, "Verify with " + who(role), "Run it",
      "The agent builds and runs the code in a throwaway checkout, with commands approved automatically. File changes are discarded.", start);
  }

  /** A one-task plan for something NEXUS should write itself; the operator approves it like any plan. */
  function writingPlan(goal: string, title: string, paths: string[], prompt: string) {
    idle();
    const routing = structuredClone(ui.config);
    const base = [routing.roles.backend, routing.roles.docs, ...Object.values(routing.roles), routing.planner].find((r) => r && !r.readOnly) ?? routing.planner;
    routing.roles.maintainer = { ...base, readOnly: false, paths: undefined };
    const plan: Plan = { tasks: [{ id: title, title: goal.slice(0, 80), role: "maintainer", prompt, paths, dependsOn: [] }] };
    ctx.setPlan(plan, goal, routing);
  }

  function diff(arg: string) {
    const past = arg && arg !== "working" ? findRun(arg) : undefined;
    const current = !arg && ui.engine.run && ui.engine.run.status !== "MERGED" ? ui.engine.run : undefined;
    const run: RunRecord | undefined = past ?? current;
    const page: Page = { title: run ? `/diff — run ${run.runId.slice(0, 8)} (${run.status})` : "/diff — uncommitted changes", lines: ["Reading…"], diff: true };
    show(page);
    task((run ? previewDiff(run) : workingDiff(root)).then(async (text) => {
      // Nothing uncommitted and no run named: show what the last run changed.
      const last = !arg && !run && !text ? ui.engine.run ?? store.latest(root) : undefined;
      if (last) {
        page.title = `/diff — run ${last.runId.slice(0, 8)} (${last.status})`;
        text = await previewDiff(last);
      }
      page.lines = text ? text.split("\n").slice(0, 5000) : [run ? "This run has no changes yet." : "Nothing is uncommitted."];
    }));
  }

  function sessions() {
    return [...store.chats(root, ui.archived), ...pastRuns(store, root, ui.archived)].sort((a,b) => b.createdAt - a.createdAt);
  }

  function restoreChat(id: string) {
    const chat = store.transcript(root, id);
    if (!chat.length) throw new Error("Chat no longer available");
    ctx.forgetPlan();
    ui.chatId = id;
    Object.assign(ui, toolState(), { toolFocus: undefined, toolAnchor: undefined });
    ui.chat = chat;
    open("home");
  }

  function tree(prefix: string) {
    const chats = store.chats(root, true);
    const matches = chats.filter(chat => prefix ? chat.runId.startsWith(prefix) : chat.runId === ui.chatId);
    if (matches.length !== 1) throw new Error(matches.length ? "Use a longer chat ID" : "Choose a chat in /resume and press T");
    const current = matches[0];
    const turns = store.transcript(root, current.runId);
    const labels = turns.map((turn, i) => "#" + (i + 1) + "  " + clean(turn.question).trim().slice(0, 100));
    const children = chats.filter(chat => chat.parent === current.runId);
    const options = children.map(chat => "↳ #" + chat.forkTurn + "  " + chat.runId.slice(0, 8) + "  " + clean(chat.name ?? chat.goal).trim());
    openDialog(ui, "Conversation tree · " + current.runId.slice(0, 8), (choice) => {
      const index = labels.findIndex(label => label.trim() === choice);
      if (index >= 0) restoreChat(ctx.forkAt(turns.slice(0, index + 1), current.runId));
      else {
        const child = children[options.findIndex(label => label.trim() === choice)];
        if (child) restoreChat(child.runId);
      }
    }, [...labels, ...options], "", false, "Enter forks after a turn or opens an existing branch · Esc cancels");
  }

  function resume(arg: string) {
    if (arg) {
      const matches = store.chats(root, true).filter((c) => c.runId.startsWith(arg));
      if (matches.length > 1) throw new Error("Use a longer chat ID");
      if (matches.length) return restoreChat(matches[0].runId);
    }
    if (arg) return ctx.openRun(findRun(arg).runId);
    open("runs");
    ui.runs = sessions();
  }

  function remove(run: RunRecord) {
    confirm(ui, "Delete run " + run.runId.slice(0, 8), "Delete",
      `Removes "${clean(runName(store, run.runId) ?? run.goal).slice(0, 60)}" with its kept worktrees and branches. Unmerged work in them is lost.`,
      () => {
        idle();
        task(removeRun(store, run).then(() => {
          if (ui.engine.run?.runId === run.runId) { ui.engine.run = undefined; ctx.engine.send({ type: "open" }); }
          if (ui.screen === "runs") { ui.runs = sessions(); ui.selected = clamp(ui.selected, ui.runs.length); }
          ctx.refresh();
          ui.notice = "Deleted run " + run.runId.slice(0, 8);
        }));
      });
  }

  function rename(run: RunRecord, name: string) {
    const apply = (value: string) => {
      renameRun(store, run.runId, value);
      if (ui.screen === "runs") ui.runs = sessions();
      ui.notice = value.trim() ? "Named " + value.trim() : "Name removed";
    };
    if (name) return apply(name);
    openDialog(ui, "Name run " + run.runId.slice(0, 8), apply, undefined, runName(store, run.runId) ?? "");
  }

  function archive(run: RunRecord) {
    const on = !store.events(run.runId, "archived").at(-1)?.data.on;
    archiveRun(store, run.runId, on);
    if (ui.screen === "runs") { ui.runs = sessions(); ui.selected = clamp(ui.selected, ui.runs.length); }
    ui.notice = on ? "Archived · /resume then H shows it" : "Restored from the archive";
  }

  async function rewind() {
    idle();
    const found = await lastMerge(store, root);
    if (!found) throw new Error("No NEXUS merge on this branch left to revert");
    confirm(ui, "Rewind · " + clean(found.run.goal).slice(0, 40), "Revert it",
      `Adds a commit that undoes merge ${found.commit.slice(0, 8)} (run ${found.run.runId.slice(0, 8)}). History is kept.`,
      () => task(revertMerge(store, found.run, found.commit).then(() => { ui.notice = "Reverted merge " + found.commit.slice(0, 8) + " with a new commit"; })));
  }

  function stop(arg: string) {
    if (!ui.engine.busy) throw new Error("Nothing is running");
    if (arg) return ctx.engine.send({ type: "cancel", taskId: arg });
    const running = (ui.engine.run?.tasks ?? []).filter((t) => t.status === "RUNNING" || t.status === "WAIT_PERM");
    openDialog(ui, "Stop agents", (choice) => {
      if (choice === "Keep running") return;
      const one = running.find((t) => choice.startsWith(t.id + " · "));
      ctx.engine.send(one ? { type: "cancel", taskId: one.id } : { type: "cancel" });
    }, ["Keep running", "Stop all", ...running.map((t) => `${t.id} · ${t.cli} · ${t.title}`)]);
  }

  function fresh() {
    checking?.abort();
    ctx.forgetPlan();
    ui.page = undefined;
    open("home");
    if (!ui.engine.busy) { ui.engine.run = undefined; ui.engine.error = undefined; ctx.engine.send({ type: "open" }); }
    ui.notice = "Started fresh · the shared memory is kept";
  }

  // ---- what is on screen, and what is configured ----

  function screenText() {
    const run = ui.engine.run;
    if (ui.diffOnly) return ui.diff;
    if (ui.screen === "page") return ui.page?.lines.join("\n");
    if (ui.screen === "btw") return ui.aside?.answer;
    if (ui.screen === "plan") return ui.plan && JSON.stringify(ui.plan, null, 2);
    if (ui.screen === "logs") return run?.tasks[ui.worker] && ui.logs.get(run.tasks[ui.worker].id)?.values().map((e) => e.raw).join("\n");
    if (run && (ui.screen === "status" || ui.screen === "merge"))
      return [`${run.goal} — ${run.status}`, ...run.tasks.map((t) => `${t.id} [${t.status}] ${t.cli}: ${t.title}` + t.files.map((f) => `\n  ${f.path} +${f.added} -${f.removed}`).join(""))].join("\n");
    return ui.aside?.answer ?? ui.page?.lines.join("\n");
  }

  async function copy() {
    const text = screenText();
    if (!text) throw new Error("There is nothing on screen to copy");
    await copyText(text);
    ui.notice = `Copied ${text.split("\n").length} line(s)`;
  }

  function permissions() {
    const allowed = ui.config.permissions?.autoAllowTools ?? [];
    const change = (next: string[], notice: string) => {
      const config = structuredClone(ui.config);
      config.permissions = { autoAllowTools: next };
      keep(config, notice);
      permissions();
    };
    const recent = store.runs(root, 10).flatMap((r) => store.permissionRequests(r.runId)).slice(0, 30);
    show({
      title: "/permissions", hint: "A Allow a tool · X Remove · ↑↓ Scroll · Esc Back",
      keys: {
        a: () => openDialog(ui, "Allow without asking", (tool) => { if (tool) change([...new Set([...allowed, tool])], tool + " is allowed"); },
          ["read", "search", "Read", "Glob", "Grep"], "", true, "A tool name or ACP tool kind, approved without a prompt in every run."),
        x: () => allowed.length ? openDialog(ui, "Ask again for", (tool) => change(allowed.filter((t) => t !== tool), tool + " asks again"), allowed) : (ui.error = "Nothing is auto-allowed"),
      },
      lines: [
        "ACP read, search and think requests are allowed by default.",
        "Additional tools allowed without asking: " + (allowed.join(", ") || "none"), "", "What each role may do:",
        ...[["planner", ui.config.planner] as const, ...Object.entries(ui.config.roles)].map(([name, r]) => "  " + pad(name, 11) + pad(r.cli, 10) +
          (name === "planner" || r.readOnly ? "read-only" : "may edit its paths") + (r.allowedTools ? " · tools: " + r.allowedTools.join(", ") : "") + (r.autoApprove ? " · approves itself" : "")),
        "", "Recent decisions in this workspace:",
        ...(recent.length ? recent.map((p) => `  ${pad(p.decision, 12)} ${p.toolName}  ${p.commandOrPath.replaceAll("\n", " ").slice(0, 80)}`) : ["  none recorded"]),
        "", '"Allow in this swarm" lasts for one run only.',
      ],
    });
  }

  async function hooks() {
    const gitHooks = await git(root, "rev-parse", "--git-path", "hooks");
    const found = discoverHooks(root, gitHooks);
    show({ title: "/hooks", lines: [
      "Hooks that will run here. Names only; NEXUS does not change them.", "",
      ...(found.length ? found.flatMap((h) => [`${h.source}  ·  ${h.where}`, "    " + h.names.join(", ")]) : ["No hooks found."]),
    ] });
  }

  async function doctor() {
    const page: Page = { title: "/doctor", lines: [], busy: "Checking agents, git and storage…" };
    show(page);
    try {
      const [health, warnings] = await Promise.all([checkHealth(store, root, ui.config), reconcile(store, root)]);
      ui.agents = health.tools;
      ui.llama = health.llama;
      page.lines = [health.ok ? "Everything the configured roles need is ready." : "Something needs attention:", "", ...health.lines,
        ...warnings.map((w) => "[warn] " + w), "", "/login signs agents in."];
    } finally { page.busy = undefined; }
  }

  function theme(arg: string) {
    const apply = (value: string) => {
      if (value !== "dark" && value !== "light" && value !== "mono") throw new Error("Themes: dark, light, mono");
      keep({ ...structuredClone(ui.config), theme: value }, "Theme " + value);
    };
    if (arg) return apply(arg);
    openDialog(ui, "Theme · now " + ui.config.theme, apply, ["dark", "light", "mono"], "", false, "mono draws without colour.");
  }

  function statusline() {
    const shown = ui.config.statusline ?? defaultStatusline;
    openDialog(ui, "Status line", (choice) => {
      const item = statuslineItems.find((name) => choice.endsWith(" " + name));
      if (!item) return;
      keep({ ...structuredClone(ui.config), statusline: statuslineItems.filter((name) => (name === item) !== shown.includes(name)) }, "Status line");
      statusline();
    }, [...statuslineItems.map((name) => (shown.includes(name) ? "✓ " : "✗ ") + name), "Done"], "", false, "Enter switches an item on or off.");
  }

  function keymap() {
    const bound = Object.entries(ui.config.keys);
    const change = (keys: Config["keys"], notice: string) => { keep({ ...structuredClone(ui.config), keys }, notice); keymap(); };
    show({
      title: "/keymap", hint: "A Add a shortcut · X Remove · ↑↓ Scroll · Esc Back",
      keys: {
        a: () => openDialog(ui, "New shortcut", (key) => openDialog(ui, key + " runs", (text) => {
          if (!commands.some(([name]) => text.split(" ")[0] === "/" + name)) throw new Error("Choose a / command");
          change({ ...ui.config.keys, [key]: text }, `${key} runs ${text}`);
        }, commands.map(([name]) => "/" + name), "", true, "Press Tab to add arguments after the name."),
          [..."bfgklnopqrtvxyz"].map((k) => "ctrl+" + k)),
        x: () => bound.length ? openDialog(ui, "Remove shortcut", (key) => change(Object.fromEntries(bound.filter(([k]) => k !== key)), key + " removed"), bound.map(([k]) => k))
          : (ui.error = "You have no shortcuts of your own"),
      },
      lines: [
        "Built in:", "  Shift+Tab        switch accept edits / plan / auto",
        "  Ctrl+S           stop the reply and send what you typed", "  Ctrl+G           edit the message in your editor",
        "  Ctrl+V           attach the image on the clipboard", "  hold Space       dictate (after /voice)", "  !command         run it in your shell (!! keeps it private)", "  Tab              complete a command or @path",
        "  Shift+Enter      new line (also Ctrl+J)", "  ↑ / ↓            move between prompt lines; history at the edges",
        "  Ctrl+R           search prompt history", "  Ctrl+C           interrupt; twice to exit", "  Ctrl+D           exit from an empty prompt",
        "  Ctrl+A / Ctrl+E  start / end of line", "  Ctrl+U / Ctrl+W  clear line / delete word", "  Ctrl+S           save settings", "",
        "Yours:", ...(bound.length ? bound.map(([k, v]) => "  " + pad(k, 17) + v) : ["  none — press A to add one"]),
      ],
    });
  }

  /** Returns false for a command this module does not own. */
  function command(verb: string, arg: string) {
    switch (verb) {
      case "/login": auth(arg, false); break;
      case "/logout": auth(arg, true); break;
      case "/review":
      case "/code-review": task(check("review", arg)); break;
      case "/security-review": task(check("security", arg)); break;
      case "/verify": task(check("verify", arg)); break;
      case "/simplify": {
        const run = findRun(arg);
        if (run.status !== "MERGED") throw new Error("Merge the run first (/merge), then /simplify it");
        const files = [...new Set(run.tasks.flatMap((t) => t.files.map((f) => f.path)))].slice(0, 100);
        if (!files.length) throw new Error("That run changed no files");
        writingPlan("Simplify: " + run.goal, "simplify", files, "Simplify the recently changed code in these files without changing behaviour: remove duplication, " +
          "dead code and needless abstraction, and reuse what the repository already has. Run the existing tests if there are any.\n\n" + files.join("\n"));
        break;
      }
      case "/init":
        writingPlan("Write AGENTS.md and CLAUDE.md for this repository", "init", ["AGENTS.md", "CLAUDE.md"],
          "Study this repository and write AGENTS.md: how to install, build and test (including one test), and the architecture a newcomer " +
          "cannot guess from file names. Keep it short and factual. CLAUDE.md should point to the same guidance. If either file exists, improve " +
          "it and keep what is there. Both files must contain this block verbatim:\n\n" + MEMORY_BLOCK);
        break;
      case "/diff": diff(arg); break;
      case "/tree": tree(arg); break;
      case "/resume": resume(arg); break;
      case "/session": {
        const usage = ui.chat.flatMap((turn) => turn.usage ? [turn.usage] : []);
        const agents = [...new Set(ui.chat.map((turn) => turn.agent))];
        show({ title: "/session", lines: [
          "Chat ID: " + (ui.chatId ?? "New conversation"),
          "Turns: " + ui.chat.length + " · Failed: " + ui.chat.filter((turn) => turn.failed).length,
          "Agents: " + (agents.join(", ") || "—"),
          "Usage reported for " + usage.length + " of " + ui.chat.length + " turns",
          ...(usage.length ? [
            "Input tokens: " + usage.reduce((sum, item) => sum + item.inputTokens, 0),
            "Output tokens: " + usage.reduce((sum, item) => sum + item.outputTokens, 0),
          ] : []),
        ] });
        break;
      }
      case "/name": {
        if (!ui.chatId) throw new Error("Send a message before naming this chat");
        if (!arg) throw new Error("Usage: /name <chat title>");
        store.editChat(root, ui.chatId, "rename", arg);
        ui.notice = "Chat named " + clean(arg);
        break;
      }
      case "/rename": rename(findRun(""), arg); break;
      case "/archive": archive(findRun(arg)); break;
      case "/delete": idle(); remove(findRun(arg)); break;
      case "/rewind": task(rewind()); break;
      case "/stop": stop(arg); break;
      case "/clear":
      case "/new": fresh(); break;
      case "/copy": task(copy()); break;
      case "/permissions": permissions(); break;
      case "/hooks": task(hooks()); break;
      case "/doctor": task(doctor()); break;
      case "/theme": theme(arg); break;
      case "/statusline": statusline(); break;
      case "/keymap":
      case "/hotkeys":
      case "/keybindings": keymap(); break;
      default: return false;
    }
    return true;
  }

  function key(press: Press, delta: number) {
    if (ui.screen === "accounts") {
      const list = ui.accounts;
      if (press.name === "r") task(accounts());
      if (press.name === "a") {
        const next = structuredClone(ui.config);
        next.switchAccounts = !next.switchAccounts;
        keep(next, "Auto-switch " + (next.switchAccounts ? "on: a limit moves the work to your next account" : "off"));
      }
      if (!list) return;
      if (delta) ui.selected = clamp(ui.selected + Math.sign(delta), list.length);
      if (press.name === "return") signIn(list[ui.selected]!);
      if (press.name === "x") signOut(list[ui.selected]!);
    } else if (ui.screen === "runs") {
      if (press.name === "h") { ui.archived = !ui.archived; ui.runs = sessions(); ui.selected = 0; return; }
      const list = ui.runs ?? [];
      if (delta) ui.selected = clamp(ui.selected + Math.sign(delta), list.length);
      const past = list[ui.selected];
      if (!past) return;
      if (past.status === "CHAT") {
        const edit = (action: "rename" | "archive" | "delete", name?: string) => {
          store.editChat(root, past.runId, action, name);
          if (action === "delete" && ui.chatId === past.runId) { ui.chat = []; ui.chatId = undefined; }
          ui.runs = sessions();
          ui.selected = clamp(ui.selected, ui.runs.length);
        };
        if (press.name === "t") tree(past.runId);
        else if (press.name === "return") restoreChat(past.runId);
        if (press.name === "r") openDialog(ui, "Name chat", (value) => edit("rename", value), undefined, past.name ?? "");
        if (press.name === "a") edit("archive");
        if (press.name === "d") confirm(ui, "Delete chat", "Delete", "Remove the entire conversation? Shared memory stays.", () => edit("delete"));
        return;
      }
      if (press.name === "return") ctx.openRun(past.runId);
      if (press.name === "r") rename(findRun(past.runId), "");
      if (press.name === "a") archive(findRun(past.runId));
      if (press.name === "d") { idle(); remove(findRun(past.runId)); }
    } else if (ui.screen === "page") {
      if (delta) ui.scroll = Math.max(0, ui.scroll + delta);
      ui.page?.keys?.[press.name ?? ""]?.();
    }
  }

  /** Leaving a page whose agent is still working stops that agent. */
  function escape() {
    if (ui.screen === "accounts") scan++;
    if (ui.screen === "page" && ui.page?.busy && checking) { checking.abort(); ui.page = undefined; }
  }

  return { command, key, escape, working: () => checks > 0 || ui.screen === "accounts" && !ui.accounts || !!ui.page?.busy, close: () => checking?.abort() };
}
