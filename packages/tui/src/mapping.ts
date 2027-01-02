import { effortsFor } from "@nexus/adapters";
import { CliName, Config, RoleConfig } from "@nexus/protocol";
import { openDialog } from "./edit.ts";
import { columns, settings, settingsChoices, type SettingsAction } from "./settings.ts";
import { builtInRoles, roles, type Workspace } from "./state.ts";
import type { Press } from "./terminal.ts";
import { compactLabel, compactNotice, parseCompact } from "./tools.ts";

const split = (s: string) => s.split(",").map((v) => v.trim()).filter(Boolean);

export function routeRoles(config: Config, agents: CliName[]) {
  if (!agents.length) throw new Error("Select at least one available CLI agent");
  const defaults: Record<string, CliName> = {
    planner: "claude", backend: "codex", database: "codex", frontend: "agy", tester: "opencode",
    docs: "opencode", reviewer: "claude",
  };
  const first = !config.enabledAgents;
  for (const [name, role] of roles(config)) {
    const preferred = defaults[name];
    const cli = first && agents.includes(preferred) && !role.model ? preferred : agents.includes(role.cli) ? role.cli : agents[0];
    if (cli !== role.cli) switchAgent(role, cli);
  }
  if (config.fallback && !agents.includes(config.fallback.cli)) delete config.fallback;
  config.enabledAgents = agents;
  return config;
}

function switchAgent(role: RoleConfig, cli: CliName) {
  if (role.cli === cli) return;
  role.cli = cli;
  delete role.model;
  delete role.effort;
  delete role.transport;
  delete role.autoApprove;
  delete role.allowedTools;
  delete role.env;
}

/** Everything that can be picked for this role: the CLI's own list first, then local and already used IDs. */
export function modelChoices(ui: Workspace, config: Config, cli: CliName) {
  const details = ui.models[cli]?.details ?? {};
  // An alias such as "opus" is not repeated next to the exact versions.
  const used = roles(config).flatMap(([, r]) => r.cli === cli && r.model && !details[r.model]?.resolves ? [r.model] : []);
  const local = cli === "opencode" ? ui.llama?.models.map((id) => "nexus-local/" + id) ?? [] : [];
  return [...new Set(["default", ...ui.models[cli]?.models ?? [], ...used, ...local])];
}

export const effortOf = (ui: Workspace, role: RoleConfig) => effortsFor(role.cli, ui.models[role.cli], role.model);

/** Why there is nothing to choose, or undefined when there is. */
export function noEffort(ui: Workspace, role: RoleConfig) {
  const efforts = effortOf(ui, role);
  if (!efforts) return "Still reading the model list; try again in a moment";
  if (efforts.length) return;
  return role.cli === "opencode" && !role.model ? "Choose an opencode model first to set its effort"
    : (role.model ?? role.cli) + " has no effort setting";
}

export function selectEffort(ui: Workspace, role: RoleConfig, done?: () => void, title = role.cli + " · Effort") {
  const why = noEffort(ui, role);
  if (why) throw new Error(why);
  const fallback = ui.models[role.cli]?.details[role.model ?? "default"]?.defaultEffort;
  openDialog(ui, title, (choice) => {
    role.effort = choice === "default" ? undefined : choice;
    done?.();
  }, ["default", ...effortOf(ui, role)!], "", false,
    "How hard the model thinks. Higher is slower and uses more of your limit." + (fallback ? ` Default: ${fallback}.` : ""));
}

/** Model first, then effort when the model has that setting. `picked` runs even if the effort step is cancelled. */
export function selectModel(ui: Workspace, config: Config, role: RoleConfig, done?: () => void, picked?: () => void, step = role.cli + " ·") {
  const list = ui.models[role.cli];
  const help = !list ? "Reading the model list… type a model ID, or reopen in a moment."
    : list.note ?? `${list.models.length} models from ${role.cli}. Type to search, or enter any model ID.`;
  openDialog(ui, step + " Model", (s) => {
    role.model = s && s !== "default" ? s : undefined;
    const efforts = effortOf(ui, role);
    if (role.effort && !efforts?.includes(role.effort)) delete role.effort;
    picked?.();
    if (efforts?.length) selectEffort(ui, role, done, step + " Effort");
    else done?.();
  }, modelChoices(ui, config, role.cli), "", true, help);
}

/** Name → agent → model → paths → purpose. The role exists only after the last step. */
export function addRole(ui: Workspace, config: Config, done: (name: string) => void) {
  openDialog(ui, "New role · 1/5 Name", (typed) => {
    const name = typed.replace(/\s+/g, "-");
    if (!/^[a-zA-Z0-9][a-zA-Z0-9._-]{0,63}$/.test(name) || name === "planner" || Object.hasOwn(config.roles, name))
      throw new Error("Use a new name with letters, numbers, dots, dashes or underscores");
    const role: RoleConfig = { cli: config.planner.cli };
    openDialog(ui, name + " · 2/5 Agent", (cli) => {
      role.cli = CliName.parse(cli);
      selectModel(ui, config, role, () => openDialog(ui, name + " · 4/5 Folders it may change", (paths) => {
        openDialog(ui, name + " · 5/5 What does it do?", (instructions) => {
          config.roles[name] = RoleConfig.parse({ ...role, paths: paths ? split(paths) : undefined, instructions: instructions || undefined });
          done(name);
        }, undefined, "", false, "One sentence for the planner and the agent, e.g. Writes CI pipelines. May be empty.");
      }, undefined, "", false, "Example: infra/**, .github/**   Leave empty to allow the whole project."), undefined, name + " · 3/5");
    }, config.enabledAgents ?? CliName.options, "", false, "Which CLI should do this role's work?");
  }, undefined, "", false, "For example: devops, mobile, i18n");
}

export function removeRole(ui: Workspace, config: Config, name: string, done: () => void) {
  if (builtInRoles.includes(name)) throw new Error("Built-in roles cannot be removed; change their agent or model instead");
  openDialog(ui, "Remove role " + name + "?", (choice) => {
    if (choice !== "Remove") return;
    delete config.roles[name];
    done();
  }, ["Keep", "Remove"]);
}

export function reassign(ui: Workspace) {
  const config = ui.routing!;
  const task = ui.plan!.tasks[ui.selected];
  const role = { ...config.roles[task.role] };
  openDialog(ui, "Reassign " + task.id, (s) => {
    switchAgent(role, CliName.parse(s));
    selectModel(ui, config, role, () => {
      // Per-plan routing must not change siblings using the same persistent role.
      let name = "worker-" + task.id;
      while (Object.hasOwn(config.roles, name)) name += "-";
      config.roles[name] = role;
      task.role = name;
      ui.notice = task.id + " → " + role.cli + " / " + (role.model ?? "default");
    });
  }, config.enabledAgents ?? CliName.options);
}

export function jumpBudgets(ui: Workspace) {
  ui.selected = settings(ui.draft!).findIndex((item) => item.group === 3);
}

export interface SettingsMenuActions {
  open: (screen: SettingsAction) => void;
  apply: (next: Config, notice: string) => void;
}

function cycleSetting(ui: Workspace, id: string, step: 1 | -1, apply: SettingsMenuActions["apply"]) {
  const config = structuredClone(ui.config);
  const next = (values: string[], current: string) => values[(values.indexOf(current) + values.length + step) % values.length];
  let notice = "";
  switch (id) {
    case "theme":
      config.theme = next(["dark", "light", "mono"], config.theme) as Config["theme"];
      notice = "Theme " + config.theme;
      break;
    case "tui":
      config.tui.fullscreen = !config.tui.fullscreen;
      notice = "TUI mode " + (config.tui.fullscreen ? "Fullscreen" : "Regular") + " · applies next launch";
      break;
    case "hideThinking":
    case "quietStartup":
      config.tui[id] = !config.tui[id];
      notice = (id === "hideThinking" ? "Hide thinking " : "Quiet startup ") + (config.tui[id] ? "On" : "Off");
      break;
    case "autocompleteRows":
    case "wheelRows": {
      const [min, max] = id === "wheelRows" ? [1, 10] : [3, 12];
      const value = config.tui[id] + step;
      config.tui[id] = value > max ? min : value < min ? max : value;
      notice = (id === "wheelRows" ? "Wheel scroll rows " : "Autocomplete max items ") + config.tui[id];
      break;
    }
    case "density":
      config.tui.toolDensity = next(["balanced", "compact", "detailed"], config.tui.toolDensity) as Config["tui"]["toolDensity"];
      notice = "Tool call density " + config.tui.toolDensity;
      break;
    case "click":
      config.tui.mouseClickExpand = !config.tui.mouseClickExpand;
      notice = "Click expands tools " + (config.tui.mouseClickExpand ? "On" : "Off");
      break;
    case "compact":
      config.autoCompact = parseCompact(next(["auto", "150k", "200k", "400k", "off"], compactLabel(config.autoCompact)));
      notice = compactNotice(config.autoCompact);
      break;
    default: return;
  }
  apply(config, notice);
}

/** Keyboard handling for the top-level `/settings` picker. */
export function settingsMenuKey(ui: Workspace, key: Press, actions: SettingsMenuActions) {
  const choices = settingsChoices(ui);
  const n = choices.length;
  if (!n) return;
  if (key.name === "up" || key.name === "down" || key.name === "tab") {
    ui.selected = (ui.selected + n + (key.name === "up" || key.shift ? -1 : 1)) % n;
    ui.settingsFocus = ui.selected;
    return;
  }
  const choice = choices[Math.max(0, Math.min(ui.selected, n - 1))];
  if (key.name === "left" || key.name === "right") {
    if (choice.values) cycleSetting(ui, choice.id, key.name === "left" ? -1 : 1, actions.apply);
    return;
  }
  if (key.name !== "return" && key.name !== "space") return;
  if (choice.action) return actions.open(choice.action);
  if (choice.values) cycleSetting(ui, choice.id, 1, actions.apply);
}

export function settingsKey(ui: Workspace, key: Press, save: () => void, probe: () => void) {
  const config = ui.draft!;
  const list = roles(config);
  const fields = settings(config);
  const mapping = ui.screen === "roles";
  const n = mapping ? list.length + 1 : fields.length; // the extra row is "[+] Add Custom Role"
  if (key.ctrl && key.name === "s") return save();
  if (key.name === "down" || key.name === "up" || (!mapping && key.name === "tab")) {
    ui.selected = (ui.selected + n + (key.name === "up" || key.shift ? -1 : 1)) % n;
    return;
  }
  if (key.name === "l") {
    ui.screen = mapping ? "limits" : "roles"; ui.field = ui.selected = 0;
    return;
  }
  if (key.name === "b") { ui.screen = "limits"; jumpBudgets(ui); return; }
  if (mapping) {
    const adding = ui.selected === list.length;
    if (key.name === "a" || (adding && (key.name === "return" || key.name === "space"))) {
      return addRole(ui, config, (title) => {
        ui.selected = roles(config).findIndex(([role]) => role === title);
        ui.field = 0;
        ui.notice = "Added role " + title + " · Ctrl+S saves it";
      });
    }
    if (adding) return;
    const [name, role] = list[ui.selected];
    if (key.name === "x" || key.name === "delete") {
      return removeRole(ui, config, name, () => { ui.selected = 0; ui.notice = "Removed " + name + " · Ctrl+S saves"; });
    }

    if (["tab", "left", "right"].includes(key.name ?? "")) {
      ui.field = (ui.field + columns.length + (key.shift || key.name === "left" ? -1 : 1)) % columns.length;
      return;
    }
    if (key.name !== "return" && key.name !== "space") return;
    switch (ui.field) {
      case 0: return openDialog(ui, name + " · Agent", (cli) => switchAgent(role, CliName.parse(cli)), config.enabledAgents ?? CliName.options);
      case 1: return selectModel(ui, config, role);
      case 2: return openDialog(ui, name + " · Allowed paths", (v) => {
        role.paths = RoleConfig.parse({ ...role, paths: v ? split(v) : undefined }).paths;
      }, undefined, role.paths?.join(", "), false, "Separate repository globs with commas. Empty allows all paths.");
      case 3: return openDialog(ui, name + " · Instructions", (v) => { role.instructions = v || undefined; }, undefined, role.instructions);
      case 4: return openDialog(ui, name + " · Transport", (v) => {
        role.transport = RoleConfig.parse({ ...role, transport: v }).transport;
      }, ["agy", "opencode", "qwen", "kimi"].includes(role.cli) ? ["headless", "acp"] : ["headless"]);
      case 5:
        if (name === "planner" || role.readOnly) throw new Error("This role is read-only");
        if (role.autoApprove) { role.autoApprove = false; return; }
        return openDialog(ui, "Automatic tool approval", (s) => { role.autoApprove = s === "Enable"; },
          ["Keep off", "Enable"], "", false, "This role may run commands without asking. Use only in trusted workspaces.");
      case 6: if (name !== "planner") { role.readOnly = !role.readOnly; if (role.readOnly) role.autoApprove = false; } return;
    }
    return;
  }
  const row = fields[ui.selected];
  if (typeof row.value === "boolean" && ["return", "space", "left", "right"].includes(key.name ?? ""))
    return row.set(String(!row.value));
  if (typeof row.value === "number" && ["left", "right"].includes(key.name ?? ""))
    return row.set(String(Math.min(row.max!, Math.max(row.min!, row.value + (key.name === "left" ? -1 : 1)))));
  if (key.name !== "return") return;
  openDialog(ui, row.title, (v) => {
    if (typeof row.value === "number" && (!Number.isInteger(Number(v)) || !v || Number(v) < row.min! || Number(v) > row.max!))
      throw new Error(`Enter an integer between ${row.min} and ${row.max}`);
    const before = structuredClone(config);
    row.set(v);
    if (!Config.safeParse(config).success) {
      Object.assign(config, before);
      if (!before.llamaEndpoint) delete config.llamaEndpoint;
      throw new Error("Invalid value for " + row.title);
    }
    if (row.title === "Local endpoint URL") probe();
  }, row.title === "Local fallback model" ? ui.llama?.models : undefined, String(row.value), true);
}

/** `/model`: pick an agent or model per role. Every choice is saved at once. */
export function modelsKey(ui: Workspace, key: Press, save: (next: Config, notice: string) => void, reload: () => void) {
  const config = structuredClone(ui.config);
  const list = roles(config);
  const n = list.length + 1;
  if (key.name === "up" || key.name === "down") { ui.selected = (ui.selected + n + (key.name === "up" ? -1 : 1)) % n; return; }
  if (key.name === "r") return reload();
  const adding = ui.selected === list.length;
  if (key.name === "a" || (adding && key.name === "return")) {
    return addRole(ui, config, (title) => {
      save(config, "Added role " + title);
      ui.selected = roles(config).findIndex(([role]) => role === title);
    });
  }
  if (adding) return;
  const [name, role] = list[ui.selected];
  const told = () => `${name} → ${role.cli} / ${role.model ?? "default"}${role.effort ? " / " + role.effort : ""}`;
  if (["tab", "left", "right"].includes(key.name ?? "")) ui.field = (ui.field + (key.shift || key.name === "left" ? 2 : 1)) % 3;
  else if (key.name === "return" || key.name === "space") {
    if (ui.field === 1) return selectModel(ui, config, role, () => save(config, told()), () => save(config, told()));
    if (ui.field === 2) return selectEffort(ui, role, () => save(config, told()));
    openDialog(ui, name + " · Agent", (cli) => {
      switchAgent(role, CliName.parse(cli));
      save(config, told());
      ui.field = 1;
    }, config.enabledAgents ?? CliName.options);
  } else if (key.name === "s") {
    let count = 0;
    for (const [, other] of list) if (other.cli === role.cli) { other.model = role.model; other.effort = role.effort; count++; }
    save(config, `${count} ${role.cli} roles now use ${role.model ?? "the default model"}${role.effort ? " / " + role.effort : ""}`);
  } else if (key.name === "x" || key.name === "delete") {
    removeRole(ui, config, name, () => { save(config, "Removed " + name); ui.selected = 0; });
  }
}
