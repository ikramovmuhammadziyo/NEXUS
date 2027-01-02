import { toolKey, toolState } from "./tools-view.ts";
import { spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { discoverAgents, discoverMcp, discoverPlugins, discoverSkills, hostInfo, listModels, probeLlama } from "@nexus/adapters";
import {
  exportChat, importChat, chatTurn, askAside, checkPlan, exportRun, git, isQuarantined, planGoal, previewDiff, pruneMissing, readLog, reconcile,
  who, type EngineAction, type EngineEvent, type EnginePort, type EngineSnapshot,
} from "@nexus/core";
import { CliName, type Config, type Mode, type PermissionAnswer, type Plan } from "@nexus/protocol";
import { readConfig, redact, usageCsv, writeConfig, type Store } from "@nexus/storage";
import { clean } from "./cells.ts";
import { logText } from "./widgets.ts";
import { dialogKey, edit, openDialog, deliberate } from "./edit.ts";
import { effortOf, noEffort, selectEffort, jumpBudgets, modelsKey, reassign, routeRoles, settingsKey, settingsMenuKey } from "./mapping.ts";
import { agentIds, clamp, Ring, roles, selectedTask, slashMatches, workspace, type Screen, type Workspace } from "./state.ts";
import { terminal, type Press } from "./terminal.ts";
import { render } from "./screen.ts";
import { everyday } from "./everyday.ts";
import { copyText } from "./selection.ts";
import { editExternally, PASTE_DIR, pasteImage, runShell } from "./local.ts";
import { DOWNLOAD_MB, installVoice, recorderProblem, voiceInput, voiceInstalled } from "./voice.ts";
import { exclude, runChatSessionTurn } from "@nexus/core";
import { compactLabel, compactNotice, mcpKey, modeHelp, modes, parseCompact, pluginsKey, skillsKey } from "./tools.ts";

export { routeRoles };
export { askTrust, trustFrame } from "./trust.ts";

export interface TuiOptions {
  root: string;
  branch: string;
  store: Store;
  config: Config;
  configPath: string;
  dataDir: string;
  engine: EnginePort;
  initial?: "onboarding" | "attach";
  plan?: Plan;
  goal?: string;
  warnings?: string[];
}

export async function runTui(options: TuiOptions) {
  const { root, branch, configPath, dataDir, store, config, engine } = options;
  const ui = workspace(root, branch, configPath, config);
  // A plain message must be able to do work, so a session starts in accept edits; Shift+Tab changes it.
  ui.mode = config.mode === "auto" ? "auto" : "accept";
  ui.persistent = engine.persistent;
  ui.warnings = options.warnings ?? [];
  ui.remote = redact(await git(root, "remote", "get-url", "origin").catch(() => ""));
  ui.engine = await engine.send({ type: "snapshot" });
  const folder = join(dataDir, "logs");
  let planner: AbortController | undefined;
  let asking: AbortController | undefined;
  let chatting: AbortController | undefined;
  let closed = false, failure: Error | undefined, lastInterrupt = 0, diffBusy = false;
  let scan = 0, preview = 0;
  // A modal that opens mid-sentence must not read the sentence as approval.
  let quietSince = Date.now();
  const history: string[] = [];
  let historyIndex = 0;
  const files = await git(root, "ls-files", "-z").then((s) => s.split("\0").filter((file) => file && clean(file) === file).slice(0, 5000), () => []);
  let finish!: () => void;
  const done = new Promise<void>((resolve) => { finish = resolve; });
  const pending = new Set<Promise<void>>();
  const { fullscreen, mouseClickExpand } = ui.config.tui;
  const term = terminal((w, h) => render(ui, w, h), handle, close, fullscreen || mouseClickExpand, fullscreen);
  function task(job: Promise<unknown>) {
    const wrapped = job.then(() => {}, showError).finally(() => { pending.delete(wrapped); term.request(); });
    pending.add(wrapped);
  }
  function showError(e: unknown) { ui.error = (e as Error)?.message ?? String(e); }
  function close(err?: Error) {
    if (closed) return;
    closed = true;
    failure = err;
    planner?.abort();
    asking?.abort();
    downloading?.abort();
    voice.dispose();
    if (gitTimer) clearTimeout(gitTimer);
    extra.close();
    term.dispose();
    finish();
  }

  function refreshUsage() {
    const agents = new Set(agentIds(ui));
    if (!agents.size) Object.values(ui.config.roles).forEach((r) => agents.add(r.cli));
    ui.usage = store.usage([...agents]);
    ui.savings = store.savings();
    ui.worktrees = store.trees(root).filter((tree) => tree.state !== "MISSING" && tree.taskId !== "*").length;
  }

  let gitCheck = false, gitTimer: ReturnType<typeof setTimeout> | undefined;
  function refreshGit() {
    if (gitCheck || closed) return;
    gitCheck = true;
    task(git(root, "status", "--porcelain").then((out) => { ui.dirty = !!out.trim(); }, () => {}).finally(() => { gitCheck = false; }));
  }
  function refreshGitSoon() {
    if (gitTimer || closed) return;
    gitTimer = setTimeout(() => { gitTimer = undefined; refreshGit(); }, 250);
  }

  async function probe() {
    const endpoint = (ui.draft ?? ui.config).llamaEndpoint;
    const response = await probeLlama(endpoint);
    if ((ui.draft ?? ui.config).llamaEndpoint === endpoint) ui.llama = response;
  }

  async function discover() {
    const number = ++scan;
    ui.scanning = true;
    term.request();
    const agents = await discoverAgents();
    if (closed || scan !== number) return;
    ui.agents = agents;
    ui.scanning = false;
    if (ui.screen === "onboarding") ui.enabled = new Set(agents.filter((a) => a.status === "Ready" &&
      (!ui.config.enabledAgents || ui.config.enabledAgents.includes(a.cli))).map((a) => a.cli));
    refreshUsage();
  }

  /** Asks each agent in use for its models, once; `again` re-asks. */
  function loadModels(again = false) {
    const clis = new Set([...(ui.config.enabledAgents ?? []), ...roles(ui.config).map(([, role]) => role.cli)]);
    const models = ui.models;
    for (const cli of clis) {
      if (ui.models[cli] && !again) continue;
      task(listModels(cli).then((list) => { models[cli] = list; }));
    }
    if (again || !ui.llama) task(probe());
  }

  const loadServers = () => task(discoverMcp(ui.config.mcp.servers).then((servers) => { ui.servers = servers; }));
  /** Settings changed from a list screen are kept at once, without leaving it. */
  function keep(next: Config, notice: string) {
    ui.config = writeConfig(configPath, next);
    ui.notice = notice + " · saved";
  }

  function setMode(mode: Mode) {
    ui.mode = mode;
    ui.notice = modeHelp[mode] + (ui.config.autoMerge ? " · auto-merge is enabled" : "");
  }

  function aside(question: string) {
    if (!question) {
      if (ui.aside) return void (ui.screen !== "btw" && open("btw"));
      ui.prompt.set("/btw ");
      return;
    }
    asking?.abort();
    const controller = asking = new AbortController();
    const entry: NonNullable<typeof ui.aside> = { question, by: who(ui.config.planner) };
    ui.aside = entry;
    if (ui.screen !== "btw") open("btw");
    ui.scroll = 0;
    task(askAside(question, root, structuredClone(ui.config), store, controller.signal, ui.engine.run)
      .then((reply) => { entry.answer = reply.text; entry.by = reply.by; }, (error) => { entry.error = (error as Error).message; })
      .then(() => { if (ui.aside === entry && ui.screen !== "btw" && !controller.signal.aborted) ui.notice = "Side question answered · type /btw to read it"; }));
  }

  function savedReport(title: string, html: string, hint = "") {
    openDialog(ui, title, (choice) => {
      if (choice !== "Open it") return;
      const [cmd, ...args] = process.platform === "darwin" ? ["open"] : process.platform === "win32" ? ["cmd", "/c", "start", ""] : ["xdg-open"];
      spawn(cmd, [...args, html], { detached: true, stdio: "ignore" }).on("error", showError).unref();
    }, ["Close", "Open it"], "", false, html + hint);
  }

  function exportReport(id: string) {
    if (!id && ui.chat.length) {
      idleChat();
      if (!ui.chatId) throw new Error("Wait for the chat to be saved");
      const dir = join(dataDir, "exports");
      mkdirSync(dir, { recursive: true, mode: 0o700 });
      const file = join(dir, "chat-" + randomUUID() + ".html");
      exportChat(file, store.transcript(root, ui.chatId));
      savedReport("Chat saved", file);
      return;
    }
    const run = id ? store.run(id) : ui.engine.run ?? store.latest(root);
    if (!run || run.root !== root) throw new Error(id ? "This workspace has no run " + id : "Nothing to export yet · send a message or open a chat with /resume");
    const paths = exportRun(store, run, dataDir);
    savedReport("Report saved · " + run.runId, paths.html, "  ·  Markdown: same name, .md");
  }

  function updateFiles() {
    const match = ui.prompt.value.slice(0, ui.prompt.cursor).match(/(?:^|\s)@([^\s]*)$/);
    ui.completion = match ? files.filter((file) => file.toLowerCase().includes(match[1].toLowerCase())).slice(0, 100) : [];
    ui.palette = 0;
  }
  function clearInput() { ui.prompt.set(""); updateFiles(); }

  function open(screen: Screen) {
    const previous = ui.screen;
    ui.previous = previous;
    ui.screen = screen;
    ui.error = ui.notice = "";
    ui.selected = ui.field = ui.scroll = 0;
    ui.diffOnly = false;
    ui.search = "";
    ui.dialog = undefined;
    clearInput();
    if (screen === "roles" || screen === "limits") ui.draft = structuredClone(ui.config);
    else ui.draft = undefined;
    if (screen === "settings") ui.selected = ui.settingsFocus;
    if (screen === "usage" || screen === "agents") refreshUsage();
    if (screen === "agents" || screen === "limits") task(probe());
    if (screen === "models" || screen === "roles") loadModels();
    if (screen === "models") ui.field = 1;
    if (screen === "mcp") loadServers();
    if (screen === "skills") task(Promise.resolve().then(() => { ui.skills = discoverSkills(root); }));
    if (screen === "plugins") task(Promise.resolve().then(() => { ui.plugins = discoverPlugins(); }));
    if (screen === "memory") ui.memory = store.recentMemory(200, root);
    if (screen === "logs") task(updateDiff());
    term.request();
  }

  function reloadLogs() {
    ui.logs.clear();
    const run = ui.engine.run;
    if (!run) return;
    for (const t of run.tasks) {
      const ring = new Ring<import("@nexus/protocol").LogEntry>();
      for (const entry of readLog(folder, run.runId, t.id)) ring.add(entry);
      ui.logs.set(t.id, ring);
    }
  }
  async function updateDiff() {
    const run = ui.engine.run;
    const task = selectedTask(ui);
    if (!run || (ui.screen === "logs" && !task)) return;
    const n = ++preview;
    diffBusy = true;
    try {
      const text = await previewDiff(run, ui.screen === "merge" ? undefined : task?.id);
      if (n === preview) ui.diff = text;
    } catch (e) {
      if (n === preview) ui.diff = "Diff unavailable: " + (e as Error).message;
    } finally {
      if (n === preview) diffBusy = false;
    }
  }

  function apply(state: EngineSnapshot) {
    const old = ui.engine;
    ui.engine = state;
    for (const t of state.run?.tasks ?? []) {
      const before = old.run?.runId === state.run!.runId ? old.run.tasks.find((o) => o.id === t.id) : undefined;
      if (t.replaced && before && (before.cli !== t.cli || before.account !== t.account))
        ui.notice = `${before.cli}${before.account ? " · " + before.account : ""} hit its limit — ${who(t)} took over ${t.id}`;
    }
    if (state.run && old.run?.runId !== state.run.runId) {
      ui.worker = 0;
      ui.folded.clear();
      reloadLogs();
    }
    if (old.pending[0]?.reqId !== state.pending[0]?.reqId) { ui.permScroll = 0; quietSince = Date.now(); }
    // Never pull the screen from under someone who is typing: the Enter that ends their command
    // would land on the merge screen.
    if (old.busy && !state.busy && state.run && ui.screen === "status" && !ui.prompt.value && !ui.dialog) {
      open("merge");
      quietSince = Date.now();
    }
    if (state.run?.status !== old.run?.status || old.busy !== state.busy) refreshUsage();
    if (state.run?.status !== old.run?.status) refreshGitSoon();
    if (ui.screen === "memory") ui.memory = store.recentMemory(200, root);
    term.request();
  }

  function receive(event: EngineEvent) {
    if (closed) return;
    if (event.type === "state") return apply(event.state);
    if (event.type === "disconnected") { ui.error = event.message; ui.engine.pending = []; }
    else {
      let ring = ui.logs.get(event.taskId);
      if (!ring) ui.logs.set(event.taskId, ring = new Ring());
      ring.add(event.entry);
      if (ui.screen === "logs" && !ui.diffOnly && ui.scroll && selectedTask(ui)?.id === event.taskId &&
        (!ui.search || (ui.raw ? event.entry.raw : logText(event.entry.event)).toLowerCase().includes(ui.search.toLowerCase()))) ui.scroll++;
      if (event.entry.event.type === "usage" || event.entry.event.type === "quota") refreshUsage();
    }
    term.request();
  }
  function send(action: EngineAction) { task(engine.send(action).then(apply)); }

  const voiceDir = join(dataDir, "voice");
  let downloading: AbortController | undefined, voiceTick: ReturnType<typeof setInterval> | undefined;
  const voice = voiceInput({
    dir: voiceDir,
    status(now) {
      ui.voice = now;
      clearInterval(voiceTick);
      // Keeps the spinner turning while there is nothing else to redraw.
      if (now) voiceTick = setInterval(() => { ui.now = Date.now(); term.request(); }, 120);
      term.request();
    },
    insert(text) {
      const before = ui.prompt.value.slice(0, ui.prompt.cursor);
      ui.prompt.insert((before && !/\s$/.test(before) ? " " : "") + text);
      updateFiles();
      term.request();
    },
    erase(spaces) {
      const editor = ui.prompt;
      let from = editor.cursor;
      while (spaces-- > 0 && editor.value[from - 1] === " ") from--;
      editor.value = editor.value.slice(0, from) + editor.value.slice(editor.cursor);
      editor.cursor = from;
    },
    fail(error) { showError(error); term.request(); },
  });

  function setVoice(on: boolean) {
    ui.config = writeConfig(configPath, { ...ui.config, voice: on });
    ui.notice = on ? "Voice on · hold Space to speak" : "Voice off";
  }

  async function downloadVoice() {
    const controller = downloading = new AbortController();
    try {
      await installVoice(voiceDir, (percent) => { ui.voiceDownload = percent; term.request(); }, controller.signal);
      setVoice(true);
    } catch (error) {
      if (!controller.signal.aborted) throw error;
    } finally {
      downloading = undefined;
      ui.voiceDownload = undefined;
    }
  }

  function voiceCommand(arg: string) {
    const want = arg.toLowerCase() || (ui.config.voice ? "off" : "on");
    if (want === "off") {
      downloading?.abort();
      voice.cancel();
      voice.unload();
      return setVoice(false);
    }
    if (want !== "on") throw new Error("Use /voice on or /voice off");
    const missing = recorderProblem();
    if (missing) throw new Error(missing);
    if (voiceInstalled(voiceDir)) return setVoice(true);
    if (downloading) { ui.notice = "The speech model is still downloading"; return; }
    const yes = `Download ${DOWNLOAD_MB} MB`;
    openDialog(ui, "Voice input · speech model", (choice) => { if (choice === yes) task(downloadVoice()); },
      [yes, "Not now"], "", false, "Kept in " + voiceDir + ". It runs on this computer; your audio never leaves it.");
  }

  function save(draft: Config) {
    ui.config = writeConfig(configPath, draft);
    ui.enabled = new Set(ui.config.enabledAgents ?? CliName.options);
    refreshUsage();
    if (ui.screen !== "agents" && ui.screen !== "accounts") open(ui.engine.busy ? "status" : "home");
    ui.notice = "Saved " + configPath;
  }
  function start(mode: Mode) {
    const { goal, plan, routing } = ui;
    const checked = checkPlan(plan, routing!);
    if (!checked.plan) throw new Error(checked.problems.join("; "));
    open("status");
    send({ type: "start", goal, plan: plan!, config: { ...routing!, mode } });
  }
  function setPlan(plan: unknown, goal: string, routing = structuredClone(ui.config)) {
    const checked = checkPlan(plan, routing);
    if (!checked.plan) throw new Error(checked.problems.join("; "));
    ui.goal = goal;
    ui.plan = checked.plan;
    ui.planWarnings = checked.warnings;
    ui.routing = routing;
    open("plan");
    ui.choice = 0;
  }
  async function plan(text: string, revise?: { plan: Plan; feedback: string[] }) {
    if (chatting || ui.engine.busy || ui.planning) throw new Error("Wait for the current work or interrupt it with Ctrl+C");
    if (!text) { ui.prompt.set("/goal "); return; }
    open("home");
    ui.feedback = revise?.feedback ?? [];
    const controller = new AbortController();
    planner = controller;
    ui.planning = true;
    const routing = structuredClone(ui.config);
    try {
      let handover = "";
      const result = await planGoal(text, root, routing, controller.signal, store, undefined,
        { revise, notify: (message) => { handover = ui.notice = message; term.request(); },
          plannedBy: (role) => { routing.planner = role; } });
      if (controller.signal.aborted) return;
      setPlan(result, text, routing);
      // Outside plan mode the plan runs as it is, unless the check found something to look at.
      if (ui.mode !== "plan" && !ui.planWarnings.length) start(ui.mode);
      if (handover) ui.notice = handover;
    } catch (e) {
      if (!controller.signal.aborted) {
        // A failed revision keeps the plan it was revising, with the request still typed.
        if (revise) { setPlan(revise.plan, text, routing); ui.choice = 2; ui.prompt.set(revise.feedback.at(-1)!); }
        else ui.prompt.set("/goal " + text);
        throw e;
      }
    } finally { ui.planning = false; planner = undefined; }
  }

  async function external(content: string, name: string) {
    term.suspend();
    try { return await editExternally(content, name); }
    finally { term.resume(); }
  }

  async function editPlan() {
    setPlan(JSON.parse(await external(JSON.stringify(ui.plan, null, 2) + "\n", "plan.json")), ui.goal, ui.routing);
  }

  async function editPrompt() {
    const text = await external(ui.prompt.value, "message.md");
    ui.prompt.set("");
    edit(ui.prompt, { paste: true, text: text.replace(/\s+$/, "") } as Press);
    updateFiles();
  }

  async function paste() {
    const name = await pasteImage(root);
    if (!name) { ui.notice = "No image on the clipboard"; return; }
    await exclude(root, PASTE_DIR + "/");
    ui.prompt.insert((ui.prompt.value && !ui.prompt.value.endsWith(" ") ? " " : "") + "@" + name + " ");
    ui.notice = "Image attached";
    updateFiles();
  }

  /** `!command` runs here, not in an agent. `!!command` keeps its output out of the conversation. */
  async function shell(text: string) {
    const command = text.replace(/^!{1,2}/, "").trim();
    if (!command) return;
    if (chatting) { ui.prompt.set(text); throw new Error("Wait for the reply or press Esc, then run the command"); }
    const controller = new AbortController();
    const turn: Workspace["chat"][number] = { question: text, agent: "shell", reply: "", pending: true, startedAt: Date.now() };
    const call = { id: "shell", kind: "Bash" as const, title: command, command, status: "running" as "running" | "completed" | "failed",
      output: "", exitCode: 0, startedAt: Date.now(), durationMs: undefined as number | undefined };
    turn.parts = [call];
    const id = ui.chatId ??= randomUUID();
    const seq = store.saveTurn(root, id, turn);
    chatting = controller;
    ui.chat.push(turn);
    open("home");
    // The operator asked for this output, so it starts opened.
    ui.expandedIds.add(ui.chat.length - 1 + ":" + call.id);
    try {
      const result = await runShell(command, root, controller.signal, (all) => { turn.parts![0] = Object.assign(call, { output: all }); term.request(); });
      Object.assign(call, { output: result.output, exitCode: result.exitCode, status: result.exitCode ? "failed" : "completed" });
      turn.reply = redact((result.exitCode ? "exit " + result.exitCode + "\n" : "") + result.output.slice(-4000));
    } catch (error) {
      Object.assign(call, { status: "failed", output: (error as Error).message });
      turn.reply = redact((error as Error).message);
    } finally {
      call.durationMs = turn.durationMs = Date.now() - call.startedAt;
      turn.pending = false;
      chatting = undefined;
      store.saveTurn(root, id, turn, seq);
      refreshGitSoon();
      if (!closed && ui.queued.length) task(chat(ui.queued.shift()!));
    }
  }

  /** Ctrl+S: headless agents cannot take a message mid-turn, so stop this turn and send it next. */
  function steer() {
    const text = ui.prompt.value.trim();
    if (!text || text.startsWith("/") || text.startsWith("!")) { ui.notice = "Type the message to redirect with, then Ctrl+S"; return; }
    if (!chatting) return command(text);
    history.push(text);
    historyIndex = history.length;
    clearInput();
    ui.queued.unshift(text);
    chatting.abort("steer");
  }

  /** Continue in a copy of this conversation; the one it came from stays in /resume. */
  function branchChat(turns: Workspace["chat"]) {
    const id = turns.length ? randomUUID() : undefined;
    if (id) store.copyChat(root, id, turns, ui.chatId);
    ui.chat = turns;
    ui.chatId = id;
    ui.scroll = 0;
    ui.toolFocus = ui.toolAnchor = undefined;
    ui.expandedIds.clear();
  }

  function idleChat() {
    if (chatting) throw new Error("Wait for the current reply or press Esc first");
    if (!ui.chat.length) throw new Error("There is no conversation yet");
  }

  async function compactChat(focus: string) {
    idleChat();
    const controller = new AbortController();
    const before = ui.chat;
    const history = before.filter((m) => !m.question.startsWith("!!")).map((m) => "User: " + m.question + "\nAssistant: " + m.reply).join("\n").slice(-60_000);
    const turn: Workspace["chat"][number] = { question: "/compact", agent: who(ui.config.planner), reply: "", pending: true, startedAt: Date.now() };
    chatting = controller;
    ui.chat = [...before, turn];
    open("home");
    try {
      const summary = await chatTurn("Summarize the earlier conversation so work can continue from the summary alone: the goal, decisions, files changed, " +
        "what is done and what is left. Do not use tools. Reply with the summary only, in the conversation's language." + (focus ? " Focus on: " + focus : ""),
        history, root, { ...structuredClone(ui.config), mode: "plan" }, store, controller.signal, () => {}, { quiet: true });
      if (!summary) throw new Error("The agent returned no summary");
      turn.reply = summary;
      turn.pending = false;
      turn.durationMs = Date.now() - turn.startedAt!;
      branchChat([turn]);
      ui.notice = "Compacted · the full conversation is in /resume";
    } catch (error) {
      ui.chat = before;
      if (!controller.signal.aborted) throw error;
    } finally {
      chatting = undefined;
      refreshUsage();
      if (!closed && ui.queued.length) task(chat(ui.queued.shift()!));
    }
  }

  function note(content: string) {
    if (!content.trim()) throw new Error("Enter a note");
    store.addMemory(ui.engine.run?.runId ?? "manual", "*", "user", content, root);
    open("memory");
    ui.notice = "Shared with this workspace";
  }

  /** Shows a past run in the status or merge screen. */
  function openRun(runId: string) {
    if (ui.engine.busy) throw new Error("Finish the current swarm before switching runs");
    task(engine.send({ type: "open", runId }).then((state) => {
      apply(state);
      ui.worker = 0;
      reloadLogs();
      open("merge");
    }));
  }
  const extra = everyday({
    ui, root, store, task, open, keep, setPlan, openRun,
    forkAt: (turns, parent) => {
      if (chatting) throw new Error("Wait for the current reply");
      const id = randomUUID();
      store.copyChat(root, id, turns, parent);
      return id;
    },
    engine: { send }, lend: (run) => term.lend(run), refresh: refreshUsage,
    forgetPlan: () => {
      chatting?.abort();
      ui.chat = [];
      Object.assign(ui, toolState(), { toolFocus: undefined, toolAnchor: undefined });
      ui.queued.length = 0;
      ui.chatId = undefined;
      history.length = historyIndex = 0;
      planner?.abort();
      asking?.abort();
      ui.plan = ui.routing = ui.aside = undefined;
      ui.goal = "";
      ui.feedback = ui.planWarnings = [];
    },
  });

  async function chat(text: string) {
    if (chatting) {
      if (ui.queued.length >= 10) { ui.prompt.set(text); throw new Error("Message queue is full"); }
      ui.queued.push(text);
      ui.notice = "Queued · " + ui.queued.length + " · Esc to edit";
      return;
    }
    if (ui.engine.busy || ui.planning) { ui.prompt.set(text); throw new Error("Wait for the current work or use /btw for a side question"); }
    const controller = new AbortController();
    const id = ui.chatId ??= randomUUID();
    let proceed = false;
    try {
      const { turn, planned } = await runChatSessionTurn(text, {
        root, id, history: ui.chat, config: { ...structuredClone(ui.config), mode: ui.mode },
        store, signal: controller.signal,
        started(message) {
          chatting = controller;
          ui.chat.push(message);
          open("home");
          ui.toolFocus = ui.toolAnchor = undefined;
        },
        changed: () => term.request(),
        toolChanged: refreshGitSoon,
        switched(from, to) { ui.notice = "Limit · " + from + " → " + to; },
      });
      proceed = planned && !turn.failed && ui.mode === "plan";
    } finally {
      chatting = undefined;
      refreshUsage();
      refreshGitSoon();
      if (!closed && (!controller.signal.aborted || controller.signal.reason === "steer") && ui.queued.length) task(chat(ui.queued.shift()!));
      else if (!closed && proceed) offerToProceed();
    }
  }

  /** As in Claude Code: proceed with the plan, or say what should change. */
  function offerToProceed() {
    if (ui.prompt.value || ui.dialog) { ui.notice = "Plan ready · Shift+Tab to leave plan mode, then say go"; return; }
    const options = ["Yes, proceed (accept edits)", "Yes, proceed in auto mode", "No, keep planning"];
    openDialog(ui, "Plan ready — proceed?", (choice) => {
      if (choice === options[2] || !choice) return;
      // Anything typed instead of an option is feedback on the plan, still in plan mode.
      if (!options.includes(choice)) return task(chat(choice));
      setMode(choice === options[0] ? "accept" : "auto");
      task(chat("Proceed with the plan above. Reply in the same language as before."));
    }, options, "", true, "Or type what should change and press Enter.");
    ui.dialog!.placeholder = "Change the plan…";
  }

  function command(text: string) {
    text = text.trim();
    if (!text) return;
    // Even mistyped credentials after an account command must stay out of recall.
    if (!/^\/(?:login|logout)(?:\s|$)/i.test(text)) history.push(text);
    historyIndex = history.length;
    clearInput();
    if (text.startsWith("!")) return task(shell(text));
    if (!text.startsWith("/")) return task(chat(text));
    const [verb] = text.split(/\s+/);
    const arg = text.slice(verb.length).trim();
    switch (verb.toLowerCase()) {
      case "/goal": task(plan(arg)); break;
      case "/chat": open("home"); if (arg) task(chat(arg)); break;
      case "/reload": {
        if (chatting || ui.engine.busy || ui.planning) throw new Error("Wait for the current work to finish");
        const next = readConfig(configPath);
        const skills = discoverSkills(root);
        const restart = next.tui.fullscreen !== fullscreen || next.tui.mouseClickExpand !== mouseClickExpand;
        ui.config = next;
        ui.enabled = new Set(next.enabledAgents ?? CliName.options);
        ui.skills = skills;
        ui.mode = next.mode === "auto" ? "auto" : "accept";
        ui.models = {};
        loadModels(true);
        loadServers();
        task(discover());
        ui.notice = "Reloaded settings and skills · refreshing agents and models" + (restart ? " · restart for terminal mode" : "");
        break;
      }
      case "/thinking": {
        const next = structuredClone(ui.config);
        const role = next.planner;
        const save = () => keep(next, "Thinking · " + (role.effort ?? "default"));
        if (arg === "default") { delete role.effort; save(); break; }
        const why = noEffort(ui, role);
        if (why) { loadModels(true); throw new Error(why); }
        if (!arg) selectEffort(ui, role, save);
        else {
          const efforts = effortOf(ui, role)!;
          if (!efforts.includes(arg)) throw new Error("Choose default or " + efforts.join(", "));
          role.effort = arg;
          save();
        }
        break;
      }
      case "/tree":
      case "/resume":
        if (chatting) throw new Error("Wait for the current reply or press Ctrl+C first");
        extra.command(verb.toLowerCase(), arg);
        break;
      case "/plan": setMode("plan"); if (arg) task(plan(arg)); break;
      case "/compact": task(compactChat(arg)); break;
      case "/clone":
      case "/fork": {
        idleChat();
        const count = arg ? Number(arg) : ui.chat.length;
        if (!Number.isInteger(count) || count < 1 || count > ui.chat.length) throw new Error("Choose a turn in /tree");
        branchChat(ui.chat.slice(0, count)); open("home"); ui.notice = "Forked · the original is in /resume"; break;
      }
      case "/undo": {
        idleChat();
        const last = ui.chat.at(-1)!;
        branchChat(ui.chat.slice(0, -1));
        open("home");
        ui.prompt.set(last.question);
        ui.notice = "Removed the last exchange · files it changed stay as they are";
        break;
      }
      case "/settings": {
        const what = arg.toLowerCase();
        if (!what) { ui.settingsFocus = 0; open("settings"); }
        else if (what === "roles") open("roles");
        else if (what === "limits") open("limits");
        else if (what === "budgets") { open("limits"); jumpBudgets(ui); }
        else throw new Error("Usage: /settings [roles|limits|budgets]");
        break;
      }
      case "/agents": open("agents"); break;
      case "/model":
      case "/models": open("models"); break;
      case "/status": open("status"); break;
      case "/logs": {
        if (arg) {
          const idx = ui.engine.run?.tasks.findIndex((t) => t.id === arg) ?? -1;
          const id = idx < 0 ? Number(arg.replace(/^worker-?/, "")) - 1 : idx;
          if (!Number.isInteger(id) || !ui.engine.run?.tasks[id]) throw new Error("Unknown worker " + arg);
          ui.worker = id;
        }
        open("logs"); break;
      }
      case "/usage":
        open("usage");
        ui.selected = Math.max(0, ui.usage.findIndex((row) => row.cli === arg));
        break;
      case "/merge":
        if (!arg) { open("merge"); break; }
        if (store.run(arg)?.root !== root) throw new Error("This workspace has no run " + arg);
        openRun(arg);
        break;
      case "/btw": aside(arg); break;
      case "/export": {
        if (!/^chat(?:\s|$)/.test(arg)) { exportReport(arg); break; }
        idleChat();
        const file = arg.slice(4).trim() || join(root, "chat-" + randomUUID() + ".jsonl");
        exportChat(file, store.transcript(root, ui.chatId!));
        ui.notice = "Transcript saved · " + clean(file);
        break;
      }
      case "/import": {
        if (chatting) throw new Error("Wait for the current reply");
        if (!arg) throw new Error("Usage: /import <file.jsonl>");
        const turns = importChat(arg);
        openDialog(ui, "Import " + turns.length + " turns as a new chat?", (choice) => {
          if (choice !== "Import") return;
          const id = randomUUID();
          store.copyChat(root, id, turns);
          extra.command("/resume", id);
          ui.notice = "Imported · " + turns.length + " turns";
        }, ["Cancel", "Import"], "", false, "The next agent will receive this history. Only import conversations you trust.");
        break;
      }
      case "/mcp": open("mcp"); break;
      case "/skills": open("skills"); ui.search = arg; break;
      case "/plugins": open("plugins"); ui.search = arg; break;
      case "/autocompact": {
        const apply = (value: string) => {
          const next = structuredClone(ui.config);
          next.autoCompact = parseCompact(value);
          keep(next, compactNotice(next.autoCompact));
        };
        if (arg) apply(arg);
        else openDialog(ui, "Auto-compact · now " + compactLabel(ui.config.autoCompact), apply,
          ["auto", "150k", "200k", "400k", "off"], "", true,
          "Context size at which agents summarize. Followed by claude (100k-2m), codex, and opencode for off.");
        break;
      }
      case "/voice": return voiceCommand(arg);
      case "/mode":
        if (arg && !modes.includes(arg as Mode)) throw new Error("Modes: plan, accept, auto");
        setMode(arg ? arg as Mode : modes[(modes.indexOf(ui.mode) + 1) % modes.length]);
        break;
      case "/memory": if (arg.startsWith("add ")) note(arg.slice(4)); else open("memory"); break;
      case "/help": open("help"); break;
      case "/detach":
        if (!engine.persistent) throw new Error("This foreground session cannot detach");
        close(); break;
      case "/exit":
      case "/quit": close(); break;
      default: if (!extra.command(verb.toLowerCase(), arg)) throw new Error("Unknown command. Type /help to see available commands.");
    }
  }

  function promptKey(key: Press) {
    if (key.ctrl && key.name === "r") {
      const entries = [...history].reverse().filter((line, index, all) => !!line && all.indexOf(line) === index);
      if (!entries.length) throw new Error("No prompt history yet");
      openDialog(ui, "History search · Ctrl+R", (choice) => {
        ui.prompt.set(choice);
        updateFiles();
      }, entries, "", false, "Type to filter, ↑/↓ choose, Enter uses the prompt.");
      return;
    }
    const matches = slashMatches(ui);
    const files = ui.completion;
    const count = files.length || matches.length;
    if (count && (key.name === "up" || key.name === "down")) {
      ui.palette = (ui.palette + count + (key.name === "up" ? -1 : 1)) % count;
      return;
    }
    if ((key.name === "tab" || key.name === "return") && count && !key.meta && !key.shift) {
      if (files.length) {
        const editor = ui.prompt;
        const start = editor.value.lastIndexOf("@", editor.cursor);
        const ref = files[ui.palette];
        editor.value = editor.value.slice(0, start + 1) + ref + " " + editor.value.slice(editor.cursor);
        editor.cursor = start + ref.length + 2;
        updateFiles();
        return;
      }
      const name = matches[ui.palette][0];
      if (key.name === "tab" || name === "goal") { ui.prompt.set("/" + name + " "); updateFiles(); }
      else command("/" + name);
    } else if (key.name === "return" && !key.shift && !key.meta) command(ui.prompt.value);
    else if (key.name === "up" || key.name === "down") {
      if (edit(ui.prompt, key)) updateFiles();
      else {
        historyIndex = clamp(historyIndex + (key.name === "up" ? -1 : 1), history.length + 1);
        ui.prompt.set(history[historyIndex] ?? "");
        updateFiles();
      }
    } else if (edit(ui.prompt, key)) updateFiles();
  }

  function agentKey(key: Press) {
    if (key.name === "r") { task(discover()); task(probe()); }
    if (key.name === "m") task(probe());
    if (key.name === "d") task((async () => {
      await Promise.all([discover(), probe()]);
      ui.warnings = await reconcile(store, root);
      const gitVersion = await git(root, "--version");
      ui.notice = [gitVersion, "SQLite ready", ui.agents.filter((a) => a.status === "Ready").length + " CLIs ready",
        ui.warnings[0] ?? "No stale worktrees"].join("  ·  ");
    })());
    if (key.name === "p") task(pruneMissing(store, root).then((removed) => {
      ui.notice = "Pruned " + removed.length + " missing worktree records"; refreshUsage();
    }));
    if (key.name === "space") {
      const cli = CliName.options[ui.selected];
      const setup = ui.screen === "accounts" && ui.previous === "onboarding";
      const list = new Set(setup ? ui.enabled : ui.config.enabledAgents ?? agentIds(ui));
      if (list.has(cli)) list.delete(cli);
      else if (ui.agents[ui.selected]?.status === "Ready") list.add(cli);
      else throw new Error(cli + " is unavailable");
      if (setup) ui.enabled = list;
      else save(routeRoles(structuredClone(ui.config), [...list]));
    }
  }

  function workerKey(key: Press, delta: number, armed: boolean) {
    const run = ui.engine.run;
    if (!run) return;
    if (ui.diffOnly) {
      if (key.name === "d" || key.name === "v") { ui.diffOnly = false; ui.scroll = 0; }
      else ui.scroll = Math.max(0, ui.scroll + delta);
      return;
    }
    if (ui.screen === "logs") {
      if (key.name === "tab") {
        ui.worker = (ui.worker + (key.shift ? -1 : 1) + run.tasks.length) % run.tasks.length;
        ui.scroll = 0; ui.diff = "";
        task(updateDiff());
      } else if (key.name === "l") ui.raw = !ui.raw;
      else if (key.name === "d") { ui.diffOnly = true; ui.scroll = 0; task(updateDiff()); }
      else if (key.name === "end") ui.scroll = 0;
      else if (delta) ui.scroll = clamp(ui.scroll - delta, ui.logs.get(selectedTask(ui)!.id)?.values().length ?? 0);
      return;
    }
    if (ui.screen === "merge" && (key.name === "pageup" || key.name === "pagedown")) {
      const lines = run.tasks.reduce((n, t) => n + t.files.length + 7, 0);
      ui.scroll = clamp(ui.scroll + delta, lines);
    } else if (delta) {
      ui.worker = clamp(ui.worker + Math.sign(delta), run.tasks.length);
      ui.scroll = 0;
    }
    const worker = selectedTask(ui);
    if (!worker) return;
    if (key.name === "l") { open("logs"); return; }
    if (ui.screen === "status") {
      if (key.name === "k") send({ type: "cancel", taskId: worker.id });
      if (key.name === "space") {
        if (ui.folded.has(worker.id)) ui.folded.delete(worker.id);
        else ui.folded.add(worker.id);
      }
      if (key.name === "s") open("roles");
      if (key.name === "return" && !ui.engine.busy) open("merge");
    } else if (key.name === "a" && isQuarantined(worker) && !ui.engine.busy) {
      openDialog(ui, "Out-of-bounds diff · " + worker.id, (choice) => {
        if (choice === "Approve and integrate") send({ type: "approve", runId: run.runId, taskId: worker.id });
      }, ["Keep quarantined", "Approve and integrate"], "", false,
      clean(worker.detail!) + ". Approving adds this commit to the integration branch, not to " + run.base + ".");
    } else if (key.name === "v") { ui.diffOnly = true; ui.scroll = 0; ui.diff = ""; task(updateDiff()); }
    else if (key.name === "return" && run.status === "READY") {
      // Merging writes to the operator's branch, so a stray or doubled Enter does not count.
      if (armed) send({ type: "review", runId: run.runId, merge: true });
      else ui.notice = "Pause a moment, then press Enter to merge";
    }
    else if (key.name === "t" && run.config.testCommand) send({ type: "review", runId: run.runId, merge: false });
    else if (key.name === "r" && run.tasks.some((t) => t.status !== "DONE")) {
      open("status"); send({ type: "retry", runId: run.runId });
    }
  }

  function keypress(key: Press) {
    if (key.copy !== undefined) {
      const text = key.copy;
      task(copyText(text).then(() => { ui.notice = `Copied ${text.split("\n").length} line(s)`; }));
      return;
    }
    if (key.clickRow !== undefined) {
      if ((ui.config.tui.fullscreen || ui.config.tui.mouseClickExpand) && ui.screen === "home" && !ui.dialog && !ui.engine.pending.length)
        toolKey(ui, key);
      return;
    }
    if (key.wheel) {
      const delta = Math.sign(key.wheel) * ui.config.tui.wheelRows;
      if (ui.dialog) return;
      if (ui.engine.pending.length) ui.permScroll = Math.max(0, ui.permScroll + delta);
      else if (ui.screen === "home" && ui.chat.length) ui.scroll = Math.max(0, ui.scroll - delta);
      else if (ui.screen === "logs" && !ui.diffOnly) ui.scroll = Math.max(0, ui.scroll - delta);
      else if (["page", "help", "agents", "merge"].includes(ui.screen) || ui.diffOnly)
        ui.scroll = Math.max(0, ui.scroll + delta);
      return;
    }
    ui.error = ui.notice = "";
    if (key.ctrl && key.name === "c") {
      if (Date.now() - lastInterrupt < 1500) return close();
      lastInterrupt = Date.now();
      if (ui.voice) voice.cancel();
      else if (chatting) { chatting.abort(); ui.queued.length = 0; }
      else if (planner) planner.abort();
      else if (ui.engine.busy) send({ type: "cancel" });
      else { clearInput(); ui.dialog = undefined; }
      ui.notice = "Press Ctrl+C again to exit";
      return;
    }

    if (key.ctrl && key.name === "d" && !ui.prompt.value) return close();
    const delta = key.name === "up" ? -1 : key.name === "down" ? 1 : key.name === "pageup" ? -8 : key.name === "pagedown" ? 8 : 0;
    const armed = deliberate(quietSince, Date.now());
    quietSince = Date.now();
    const request = ui.engine.pending[0];
    if (request) {
      const answer: Record<string, PermissionAnswer> = { y: "ALLOW_ONCE", n: "DENY", s: "SKIP", a: "ALLOW_SWARM", escape: "DENY", return: "DENY" };
      if (key.name && Object.hasOwn(answer, key.name) && (armed || key.name === "escape")) send({ type: "answer", reqId: request.reqId, decision: answer[key.name] });
      else if (key.name && Object.hasOwn(answer, key.name)) ui.notice = "Pause a moment, then answer the request";
      if (delta) ui.permScroll = Math.max(0, ui.permScroll + delta);
      return;
    }
    if (ui.dialog) return dialogKey(ui, key);
    if (ui.voice) {
      if (key.name === "escape") return voice.cancel();
      // Enter ends the recording; the words are read over before they are sent.
      if (key.name === "return" && !key.shift && !key.meta) return void voice.stop();
    }
    const talking = key.name === "space" && !key.ctrl && !key.meta && !key.shift && !key.paste;
    if (talking && ui.config.voice && (ui.screen === "home" || ui.screen === "plan") && !ui.toolFocus && voiceInstalled(voiceDir)) {
      if (voice.space()) return;
    } else voice.other();
    if (ui.screen === "home" && ui.chat.length && key.ctrl && key.name === "o" && !ui.config.keys["ctrl+o"] && !key.paste)
      return void toolKey(ui, key);
    if (ui.screen === "home" && ui.chat.length && !ui.prompt.value && !key.paste) {
      // Shift+Tab always switches the mode; Tab alone walks the tool rows.
      if (!key.ctrl && !(key.name === "tab" && key.shift) && toolKey(ui, key)) return;
      if (key.name === "escape" && ui.queued.length) { ui.prompt.set(ui.queued.pop()!); return; }
      if (key.name === "escape" && chatting) { chatting.abort(); return; }
    }
    const bound = key.ctrl ? ui.config.keys["ctrl+" + key.name] : undefined;
    if (bound && ui.screen !== "onboarding") return command(bound);
    if (key.ctrl && (ui.screen === "home" || ui.screen === "plan")) {
      if (key.name === "s" && ui.screen === "home") return steer();
      if (key.name === "g") return task(editPrompt());
      if (key.name === "v" && ui.screen === "home") return task(paste());
    }
    if (key.name === "tab" && key.shift && ui.screen !== "onboarding" && !(ui.screen === "logs" && !ui.prompt.value))
      return setMode(modes[(modes.indexOf(ui.mode) + 1) % modes.length]);
    if (ui.screen === "onboarding") {
      if (ui.prompt.value || key.text === "/") {
        if (key.name === "escape") return clearInput();
        if (key.name === "return") {
          const cmd = ui.prompt.value.trim();
          if (!/^\/(?:login|logout)(?:\s+\w+)?$/i.test(cmd)) throw new Error("Use /login or /logout during setup");
          return command(cmd);
        }
        edit(ui.prompt, key);
        return;
      }
      if (delta) ui.selected = clamp(ui.selected + delta, CliName.options.length);
      if (key.name === "escape") return close();
      if (ui.scanning) return;
      if (key.name === "l") return command("/login");
      if (key.name === "space") {
        const item = ui.agents[ui.selected];
        if (item.status === "Auth missing") return command("/login " + item.cli);
        if (item.status !== "Ready") throw new Error(item.cli + " · " + item.status);
        if (ui.enabled.has(item.cli)) ui.enabled.delete(item.cli); else ui.enabled.add(item.cli);
      }
      if (key.name === "return") {
        if (!ui.enabled.size && ui.agents.some((a) => a.status === "Auth missing")) return command("/login");
        save(routeRoles(structuredClone(ui.config), [...ui.enabled]));
        open("roles");
      }
      return;
    }

    if (key.name === "escape") {
      if (ui.prompt.value) { clearInput(); return; }
      if (ui.diffOnly) { ui.diffOnly = false; ui.scroll = 0; return; }
      if (ui.screen === "logs" && ui.search) { ui.search = ""; ui.scroll = 0; return; }
      if (ui.screen === "logs") return open(ui.previous === "merge" ? "merge" : "status");
      if (ui.screen === "plan") { ui.plan = undefined; ui.routing = undefined; }
      extra.escape();
      if (ui.screen === "accounts" && ui.previous === "onboarding") {
        const selected = ui.selected;
        open("onboarding");
        ui.selected = selected;
        for (const a of ui.agents) if (a.status !== "Ready") ui.enabled.delete(a.cli);
        return;
      }
      if (ui.screen === "btw") {
        if (ui.aside && ui.aside.answer === undefined && !ui.aside.error) { asking?.abort(); ui.aside = undefined; }
        return open(ui.engine.busy ? "status" : ui.plan ? "plan" : "home");
      }
      if (ui.previous === "settings" && ["roles", "limits", "models", "usage", "agents"].includes(ui.screen)) return open("settings");
      return open(ui.previous === "status" && ui.screen !== "status" ? "status" : "home");
    }
    if (key.text === "/" && !ui.prompt.value && ui.screen === "logs" && !ui.diffOnly)
      return openDialog(ui, "Search worker logs", (s) => { ui.search = s; ui.scroll = 0; }, undefined, ui.search);
    // The third answer under a plan is a text field: what is typed there goes back to the planner.
    if (ui.screen === "plan" && ui.choice === 2 && ui.plan && key.text !== "/" && !ui.prompt.value.startsWith("/")) {
      if (key.name === "up" || key.name === "down") ui.choice = clamp(ui.choice + delta, 3);
      else if (key.name === "return" && !key.shift && !key.meta) {
        const change = ui.prompt.value.trim();
        if (!change) throw new Error("Type what the planner should change, then press Enter");
        const revise = { plan: ui.plan, feedback: [...ui.feedback, change] };
        const goal = ui.goal;
        clearInput();
        task(plan(goal, revise));
      } else edit(ui.prompt, key);
      return;
    }
    if (ui.screen === "home" && ui.chat.length && ["pageup", "pagedown"].includes(key.name ?? "")) {
      ui.scroll = Math.max(0, ui.scroll - delta);
      return;
    }
    if (ui.prompt.value || ui.screen === "home" || key.text === "/" || key.paste) return promptKey(key);
    switch (ui.screen) {
      case "models":
        return modelsKey(ui, key, (next, notice) => {
          ui.config = writeConfig(configPath, next);
          ui.notice = notice + " · saved";
          loadModels();
        }, () => loadModels(true));
      case "settings":
        return settingsMenuKey(ui, key, {
          open: (target) => {
            if (target === "budgets") { open("limits"); jumpBudgets(ui); }
            else open(target);
          },
          apply: (next, notice) => keep(next, notice),
        });
      case "roles":
      case "limits":
        return settingsKey(ui, key, () => save(ui.draft!), () => task(probe()));
      case "mcp":
        return mcpKey(ui, key, keep, loadServers);
      case "skills":
        return skillsKey(ui, key, keep);
      case "plugins":
        return pluginsKey(ui, key, keep);
      case "btw":
        if (delta) ui.scroll = Math.max(0, ui.scroll + delta);
        break;
      case "plan":
        if (!ui.plan || !ui.routing) break;
        if (delta) ui.choice = clamp(ui.choice + Math.sign(delta), 3);
        if (key.name === "left" || key.name === "right") ui.selected = clamp(ui.selected + (key.name === "left" ? -1 : 1), ui.plan.tasks.length);
        if (key.text === "1" || key.text === "2") return start(key.text === "1" ? "accept" : "auto");
        if (key.text === "3") ui.choice = 2;
        if (key.name === "e") task(editPlan());
        if (key.name === "m") reassign(ui);
        if (key.name === "return") start(ui.choice === 1 ? "auto" : "accept");
        break;
      case "status":
      case "logs":
      case "merge":
        workerKey(key, delta, armed);
        break;
      case "agents":
        if (delta) ui.selected = clamp(ui.selected + delta, CliName.options.length);
        agentKey(key);
        break;
      case "memory":
        if (delta) ui.selected = clamp(ui.selected + delta, ui.memory.length);
        if (key.name === "r") ui.memory = store.recentMemory(200, root);
        if (key.name === "a") openDialog(ui, "Add a note for all agents", note);
        break;
      case "usage":
        if (delta) ui.selected = clamp(ui.selected + delta, ui.usage.length);
        if (key.name === "tab") ui.dollars = !ui.dollars;
        if (key.name === "r") refreshUsage();
        if (key.name === "b") { open("limits"); jumpBudgets(ui); }
        if (key.name === "e") openDialog(ui, "Export usage", (ext) => {
          const path = join(dataDir, `usage-${Date.now()}.${ext}`);
          writeFileSync(path, ext === "csv" ? usageCsv(ui.usage) : JSON.stringify(ui.usage, null, 2), { mode: 0o600 });
          ui.notice = "Exported " + path;
        }, ["csv", "json"]);
        break;
      case "accounts":
        if (key.name === "space" && ui.accounts) return agentKey(key);
        return extra.key(key, delta);
      case "runs":
      case "page":
        extra.key(key, delta);
        break;
      case "help":
        if (delta) ui.scroll = clamp(ui.scroll + delta, 60);
        break;
    }
  }

  function handle(key: Press) {
    if (closed) return;
    try { keypress(key); }
    catch (error) { showError(error); }
    term.request();
  }

  const off = engine.subscribe(receive);
  let last = Date.now(), usage = process.cpuUsage(), lastDiff = 0;
  const interval = setInterval(() => {
    const animating = chatting || ui.engine.busy || ui.planning || extra.working()
      || ui.screen === "btw" && ui.aside && ui.aside.answer === undefined && !ui.aside.error;
    if (!animating && (!(ui.screen === "usage" || ui.screen === "memory") || Date.now() - last < 1000)) return;
    ui.now = Date.now();
    if (ui.now - last >= 1000) {
      const cpu = process.cpuUsage(usage);
      ui.cpu = (cpu.user + cpu.system) / ((ui.now - last) * 10);
      ui.rss = process.memoryUsage().rss;
      last = ui.now;
      usage = process.cpuUsage();
      refreshUsage();
      if (ui.screen === "memory") ui.memory = store.recentMemory(200, root);
    }
    if (ui.screen === "logs" && ui.now - lastDiff > 1400 && !diffBusy) { lastDiff = ui.now; task(updateDiff()); }
    term.request();
  }, 120);

  try {
    if (options.plan) setPlan(options.plan, options.goal || "Plan file");
    else if (options.initial === "attach" || ui.engine.busy) open(ui.engine.busy ? "status" : "merge");
    else if (options.initial === "onboarding") open("onboarding");
    reloadLogs();
    refreshUsage();
    refreshGit();
    task(discover());
    task(probe());
    task(hostInfo().then((host) => { ui.host = host; }));
    term.resume();
    await done;
    if (failure) throw failure;
  } finally {
    clearInterval(interval);
    term.dispose();
    chatting?.abort();
    off();
    planner?.abort();
    asking?.abort();
    extra.close();
    await Promise.allSettled([...pending]);
    engine.close();
  }
}

export { render } from "./screen.ts";
export { Ring, workspace } from "./state.ts";
export { differential } from "./terminal.ts";
export { visibleWidth, sliceByColumn, wrap, fit } from "./cells.ts";
