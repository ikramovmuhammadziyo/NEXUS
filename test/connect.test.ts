import { execFileSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { expect, test } from "vitest";
import { connectMemory } from "@nexus/core";

test("connecting checks all target files before changing anything", () => {
  const root = mkdtempSync(join(tmpdir(), "nexus-connect-"));
  try {
    const original = join(root, "AGENTS.md");
    writeFileSync(original, "untouched");
    symlinkSync(original, join(root, "CLAUDE.md"));
    expect(() => connectMemory(root)).toThrow(/Refusing to modify/);
    expect(readFileSync(original, "utf8")).toBe("untouched");
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test("connect adds one block per agent file, keeps user text and is repeatable", () => {
  const root = mkdtempSync(join(tmpdir(), "nexus-connect-"));
  writeFileSync(join(root, "AGENTS.md"), "# Mine\n");
  expect(connectMemory(root)).toEqual(["AGENTS.md", "CLAUDE.md"]);
  expect(connectMemory(root)).toEqual([]);
  const text = readFileSync(join(root, "AGENTS.md"), "utf8");
  expect(text.startsWith("# Mine\n")).toBe(true);
  expect(text.match(/nexus:memory:start/g)).toHaveLength(1);
  rmSync(root, { recursive: true, force: true });
});

test("two hand-started agents read each other's notes", () => {
  const root = mkdtempSync(join(tmpdir(), "nexus-shared-"));
  const data = mkdtempSync(join(tmpdir(), "nexus-data-"));
  execFileSync("git", ["init", "-q"], { cwd: root });
  const main = fileURLToPath(new URL("../packages/cli/src/main.ts", import.meta.url));
  const nexus = (...args: string[]) => execFileSync(process.execPath, [main, ...args], {
    cwd: root, encoding: "utf8", env: { ...process.env, NEXUS_DATA: data },
  });
  nexus("memory", "add", "--as", "codex", "api is done");
  nexus("memory", "add", "--as", "claude", "ui is next");
  const shared = nexus("memory");
  expect(shared).toContain("[codex/*] api is done");
  expect(shared).toContain("[claude/*] ui is next");
  rmSync(root, { recursive: true, force: true });
  rmSync(data, { recursive: true, force: true });
});
