import { stripVTControlCharacters } from "node:util";
import { expect, test } from "vitest";
import { Config } from "@nexus/protocol";
import { differential, render, visibleWidth, workspace } from "@nexus/tui";
import { deliberate } from "../packages/tui/src/edit.ts";
import { mouseInput } from "../packages/tui/src/terminal.ts";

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

const screens = ["onboarding", "home", "models", "roles", "limits", "agents", "usage", "memory", "help", "status", "logs", "plan", "merge", "mcp", "skills", "plugins", "btw", "accounts", "page", "runs"] as const;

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
