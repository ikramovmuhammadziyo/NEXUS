import { stripVTControlCharacters } from "node:util";
import { expect, test } from "vitest";
import { Config } from "@nexus/protocol";
import { differential, render, visibleWidth, workspace } from "@nexus/tui";
import { Editor } from "../packages/tui/src/state.ts";
import { deliberate } from "../packages/tui/src/edit.ts";
import { settingsMenuKey } from "../packages/tui/src/mapping.ts";
import { settingsChoices, settingsPanel } from "../packages/tui/src/settings.ts";
import { enterScreen, leaveScreen, mouseInput } from "../packages/tui/src/terminal.ts";
import { highlight, selectionText } from "../packages/tui/src/selection.ts";
import { windowTitle } from "../packages/tui/src/screen.ts";

test("wheel reports stay separate from actual arrow keys, pasted data and Unicode", () => {
  const keys: Buffer[] = [], scroll: number[] = [];
  const mouse = mouseInput((chunk) => keys.push(chunk), (n) => scroll.push(n));
  const paste = "\x1b[200~\x1b[<64;5;7M\x1b[201~";
  const stream = Buffer.from("界\x1b[<64;12;3M\x1b[<65;12;3M\x1b[<0;1;2M\x1b[<0;1;2m\x1b[A" + paste + "\x1b[M`!!\x1b[Ma!!\x03");
  for (const byte of stream) mouse.feed(Buffer.from([byte]));
  expect(scroll).toEqual([-3, 3, -3, 3]);
  expect(Buffer.concat(keys).toString()).toBe("界\x1b[A" + paste + "\x03");
  mouse.reset();
});

const screens = ["onboarding", "home", "settings", "models", "roles", "limits", "agents", "usage", "memory", "help", "status", "logs", "plan", "merge", "mcp", "skills", "plugins", "btw", "accounts", "page", "runs"] as const;

test("every screen fits 80x24, 120x36 and 160x48 with wide glyphs", () => {
  const ui = workspace("/tmp/プロジェクト-🚀", "main", "/tmp/config.json", Config.parse({}));
  ui.goal = "認証システムを作る 🔐 ".repeat(8);
  ui.accounts = [{ cli: "qwen", state: "configured", detail: ui.goal, keys: [] }];
  ui.page = { title: "🔍 Code review", lines: [ui.goal, "🚀".repeat(120)] };
  ui.runs = [{ runId: "test-1", goal: ui.goal, status: "MERGED", createdAt: 0, archived: false }];
  ui.plan = { tasks: [{ id: "a", title: "型定義 🧩".repeat(10), role: "backend", prompt: "契約".repeat(60), paths: ["src/型/**"], dependsOn: [] }] };
  for (const screen of screens) {
    for (const [cols, rows] of [[80, 24], [120, 36], [160, 48]]) {
      ui.screen = screen;
      const frame = render(ui, cols, rows);
      expect(frame.lines.length, `${screen} ${cols}x${rows}`).toBeLessThanOrEqual(rows);
      for (const line of frame.lines) expect(visibleWidth(stripVTControlCharacters(line)), `${screen} ${cols}x${rows}`).toBeLessThanOrEqual(cols);
    }
  }
});

test("narrow diffs retain the last columns and mono routing shows the selected field", () => {
  const ui = workspace("/project", "main", "/config.json", Config.parse({}));
  const view = () => render(ui, 80, 24, false).lines.join("\n");
  ui.screen = "page";
  ui.page = { title: "/diff", diff: true, lines: ["+" + "界".repeat(123) + "last-token"] };
  expect(view()).toContain("last-token");
  ui.screen = "roles";
  ui.previous = "status";
  ui.engine.busy = true;
  ui.selected = 1;
  ui.field = 4;
  expect(view()).toContain("Backend & API › Transport");
  expect(view()).toContain("Applies to future runs");
});

test("settings picker opens sub-screens and cycles simple options at once", () => {
  const ui = workspace("/project", "main", "/config.json", Config.parse({}));
  const opened: string[] = [], notices: string[] = [];
  const actions = {
    open: (screen: string) => { opened.push(screen); },
    apply: (next: Config, notice: string) => { ui.config = next; notices.push(notice); },
  };
  const press = (name: string) => settingsMenuKey(ui, { name }, actions);
  const pick = (id: string) => { ui.selected = settingsChoices(ui).findIndex((item) => item.id === id); };
  expect(settingsPanel(ui, 120, 30).join("\n")).toContain("Roles & Agents");
  expect(settingsPanel(ui, 80, 19).every((line) => visibleWidth(stripVTControlCharacters(line)) <= 80)).toBe(true);
  press("return");
  expect(opened).toEqual(["roles"]);
  pick("limits");
  press("space");
  pick("budgets");
  press("return");
  expect(opened).toEqual(["roles", "limits", "budgets"]);

  pick("theme");
  press("right");
  expect(ui.config.theme).toBe("light");
  expect(notices.at(-1)).toBe("Theme light");

  pick("hideThinking");
  press("return");
  expect(ui.config.tui.hideThinking).toBe(true);
  pick("quietStartup");
  press("space");
  expect(ui.config.tui.quietStartup).toBe(true);
  pick("autocompleteRows");
  press("left");
  expect(ui.config.tui.autocompleteRows).toBe(6);
  expect(settingsChoices(ui).some((item) => item.id === "wheelRows")).toBe(false);

  pick("density");
  press("right");
  expect(ui.config.tui.toolDensity).toBe("compact");
  expect(notices.at(-1)).toBe("Tool call density compact");

  expect(ui.config.tui.fullscreen).toBe(false);
  expect(ui.config.tui.mouseClickExpand).toBe(false);
  pick("tui");
  press("return");
  expect(ui.config.tui.fullscreen).toBe(true);
  expect(settingsChoices(ui).some((item) => item.id === "click")).toBe(false);
  pick("tui");
  press("return");
  expect(ui.config.tui.fullscreen).toBe(false);
  expect(settingsChoices(ui).some((item) => item.id === "click")).toBe(true);
  pick("click");
  press("return");
  expect(ui.config.tui.mouseClickExpand).toBe(true);
  pick("wheelRows");
  press("right");
  expect(ui.config.tui.wheelRows).toBe(4);

  pick("compact");
  press("return");
  expect(ui.config.autoCompact).toBe(150_000);
  pick("compact");
  press("left");
  expect(ui.config.autoCompact).toBeUndefined();
});

test("frames are differential and atomic", () => {
  const first = { lines: ["one", "two"] };
  expect(differential(first, first)).toBe("");
  const next = differential({ lines: ["one", "three"] }, first);
  expect(next.startsWith("\x1b[?2026h")).toBe(true);
  expect(next.endsWith("\x1b[?2026l")).toBe(true);
  expect(next).toContain("three");
  expect(next).not.toContain("one");
});

test("approval keys need a pause, so typing cannot approve", () => {
  expect(deliberate(1000, 1100)).toBe(false);
  expect(deliberate(1000, 1600)).toBe(true);
});

test("SGR clicks require matching press/release, ignore drags and survive split reads", () => {
  const clicks: number[] = [], scrolls: number[] = [], bytes: Buffer[] = [];
  const mouse = mouseInput((s) => bytes.push(s), (n) => scrolls.push(n), (r) => clicks.push(r));
  for (const b of Buffer.from("\x1b[<0;2;9M\x1b[<0;2;9m\x1b[<0;2;3M\x1b[<0;9;3m\x1b[<0;5;6M\x1b[<32;5;7M\x1b[<0;5;6m\x1b[<64;1;4M\x1b[<65;1;1M")) mouse.feed(Buffer.from([b]));
  expect(clicks).toEqual([9]);
  expect(scrolls).toEqual([-3,3]);
  expect(bytes).toEqual([]);
});

test("native screen cleanup restores raw mode, mouse and cursor even on error", async () => {
  const { enterScreen, leaveScreen, restoreTerminal } = await import("../packages/tui/src/terminal.ts");
  const restored: boolean[] = [], bytes: string[] = [];
  expect(enterScreen()).not.toMatch(/1049|1000|1006/);
  expect(leaveScreen()).not.toMatch(/1049|1000|1006/);
  expect(enterScreen(true)).toContain("\x1b[?1000h\x1b[?1006h");
  restoreTerminal({ isTTY:true, setRawMode(value) { restored.push(value); return this; } } as NodeJS.ReadStream, false, (s) => bytes.push(s), true);
  expect(restored).toEqual([false]);
  expect(bytes[0]).toContain("\x1b[?1006l\x1b[?1000l");
  expect(bytes[0]).toContain("\x1b[?25h");
  expect(bytes[0]).toContain("\x1b[?2026l");
  expect(() => restoreTerminal({ isTTY:true, setRawMode() { throw Error("closed"); } } as unknown as NodeJS.ReadStream,
    false, (s) => bytes.push(s), true)).toThrow("closed");
  expect(bytes).toEqual([leaveScreen(true),leaveScreen(true)]);
});

test("native scrollback appends new rows and preserves untouched wide rows", () => {
  const lines = ["O‘zbekcha 界 👩‍💻", "x", "y"];
  const first = differential({ lines });
  expect(first).not.toMatch(/1049|\x1b\[2J/);
  const diff = differential({lines:[...lines,"z"]}, {lines}, true, 3);
  expect(diff).toContain("\n");
  expect(diff).not.toContain("O‘zbekcha");
  const ui = workspace("/demo","main","config",Config.parse({ tui: { fullscreen: false } }));
  ui.chat.push({agent:"claude",question:"🌍",pending:false,reply:("**Salom** 界 o‘zbekcha 👩‍💻 \x1b[31mOK\x1b[0m\n").repeat(50)});
  const frame = render(ui, 80, 24, true);
  expect(frame.lines.length).toBeGreaterThan(24);
  expect(frame.lines.every((s) => visibleWidth(s) <= 80)).toBe(true);
  expect(frame.lines.join("\n")).not.toContain("\x1b[31m");
  ui.config.tui.fullscreen = true;
  expect(render(ui, 80, 24, true).lines).toHaveLength(24);
});

test("dragging selects and copies screen text, and full screen uses the alternate screen", () => {
  const drags: [number, number, boolean][] = [], clicks: number[] = [];
  const mouse = mouseInput(() => {}, () => {}, (r) => clicks.push(r), (_from, to, done) => drags.push([to.row, to.col, done]));
  mouse.feed(Buffer.from("\x1b[<0;3;1M\x1b[<32;6;2M\x1b[<0;6;2m\x1b[<0;4;4M\x1b[<0;4;4m"));
  expect(drags).toEqual([[1, 5, false], [1, 5, true]]);
  expect(clicks).toEqual([4]);

  const lines = ["  \x1b[31msalom\x1b[0m dunyo   ", "  界 code        "];
  expect(selectionText(lines, { row: 0, col: 2 }, { row: 0, col: 6 })).toBe("salom");
  // Dragging upwards selects the same text, and the shared indentation is dropped.
  expect(selectionText(lines, { row: 1, col: 8 }, { row: 0, col: 0 })).toBe("salom dunyo\n界 code");
  const marked = highlight(lines, { row: 0, col: 2 }, { row: 0, col: 6 });
  expect(marked[0]).toContain("\x1b[7msalom");
  expect(marked[0]).toContain("\x1b[27m");
  expect(stripVTControlCharacters(marked[0])).toBe(stripVTControlCharacters(lines[0]));
  expect(marked[1]).toBe(lines[1]);

  expect(enterScreen(true, true).startsWith("\x1b[?1049h")).toBe(true);
  for (const code of ["\x1b[?1002l", "\x1b[?1006l", "\x1b[?1049l"]) expect(leaveScreen(true, true)).toContain(code);
  expect(enterScreen(false, false)).not.toContain("1049");
});


test("chat turns show folded thinking, usage metadata, context and shell chips", () => {
  const ui = workspace("/project", "main", "/config.json", Config.parse({}));
  ui.branch = "main";
  ui.dirty = true;
  ui.chat.push({
    question: "Salom", agent: "claude (claude-opus-5-6, high)", reply: "Javob", pending: false,
    startedAt: 1000, durationMs: 2500, cli: "claude", model: "claude-opus-5-6", effort: "high",
    parts: [{ type: "thinking", text: "", startedAt: 1000, endedAt: 1800 }, "Javob"],
    usage: { inputTokens: 12000, outputTokens: 500, cacheReadTokens: 0, cacheWriteTokens: 0, costUsd: 0.02 },
  });
  const text = render(ui, 120, 36, false).lines.join("\n");
  expect(text).toContain("Thinking");
  expect(text).toContain("reasoning hidden");
  expect(text).toContain("Javob");
  expect(text).toContain("2.5s");
  expect(text).toContain("↓ 12.0k ↑ 500");
  expect(text).toContain("$0.0200");
  expect(text).toContain("ctx 12.5k/200k 6%");
  expect(text).toContain("branch main*");

  ui.config.planner = { cli: "claude", model: "claude-opus-5-6", effort: "high" };
  ui.config.statusline = ["model", "cost"];
  const custom = render(ui, 120, 36, false).lines.join("\n");
  expect(custom).toContain("model claude-opus-5-6 · high");
  expect(custom).toContain("cost $0.0200");
  expect(custom).not.toContain("ctx 12.5k/200k");

  ui.config.statusline = undefined;
  ui.prompt.set("check @src/app.ts please");
  ui.queued.push("follow up message");
  const shell = render(ui, 120, 36, false).lines.join("\n");
  expect(shell).toContain("@src/app.ts");
  expect(shell).toContain("context");
  expect(shell).toContain("queued 1. follow up message");
  expect(shell).toContain("Esc edits last queued message");
});

test("a multi-line editor moves vertically and returns false at the edges", () => {
  const editor = new Editor();
  editor.set("abc\ndefgh\nij");
  expect(editor.moveVertical(-1)).toBe(true);
  expect(editor.cursor).toBe(6); // after "de" in "defgh"
  expect(editor.moveVertical(-1)).toBe(true);
  expect(editor.cursor).toBe(2); // after "ab" in "abc"
  expect(editor.moveVertical(-1)).toBe(false);
  expect(editor.moveVertical(1)).toBe(true);
  expect(editor.cursor).toBe(6);
  expect(editor.moveVertical(1)).toBe(true);
  expect(editor.cursor).toBe(12);
  expect(editor.moveVertical(1)).toBe(false);
});

test("the terminal tab is named after the session and the project", () => {
  const ui = workspace("/Users/me/Nexus Cli", "main", "config", Config.parse({}));
  expect(windowTitle(ui)).toBe("NEXUS | Nexus Cli");
  ui.chat.push({ agent: "shell", question: "!ls", reply: "", pending: false });
  ui.chat.push({ agent: "claude", question: "Loginni\ntuzat \x1b]0;hack\x07 " + "x".repeat(80), reply: "", pending: true });
  const title = windowTitle(ui);
  expect(title.startsWith("✳ Loginni tuzat")).toBe(true);
  expect(title.endsWith("… | Nexus Cli")).toBe(true);
  // What the operator typed cannot close the title and run other escape sequences.
  expect(title).not.toMatch(/[\x00-\x1f\x7f]/);
  expect(render(ui, 80, 24, false).title).toBe(title);
  ui.engine = { ...ui.engine, run: { goal: "Ship the API" } as any };
  ui.screen = "merge";
  expect(windowTitle(ui)).toContain("Ship the API | Nexus Cli");
  ui.screen = "home";
  expect(windowTitle(ui)).toBe(title);
  expect(leaveScreen()).toContain("\x1b]0;\x07");
});
