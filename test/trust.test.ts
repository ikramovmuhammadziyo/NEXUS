import { execFileSync, spawnSync } from "node:child_process";
import { existsSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { PassThrough } from "node:stream";
import { fileURLToPath } from "node:url";
import { expect, test, vi } from "vitest";
import { isTrusted, trustFolder } from "@nexus/storage";
import { askTrust, trustFrame, visibleWidth } from "../packages/tui/src/index.ts";

const temp = (name: string) => mkdtempSync(join(tmpdir(), name));

test("nothing runs in a folder until it is trusted; memory needs no trust", () => {
  const root = temp("nexus-untrusted-"), data = temp("nexus-trust-data-");
  const git = (...args: string[]) => execFileSync("git", args, { cwd: root, encoding: "utf8" });
  git("init", "-q", "-b", "main");
  git("-c", "user.name=t", "-c", "user.email=t@example.com", "commit", "-q", "--allow-empty", "-m", "init");
  writeFileSync(join(data, "plan.json"), JSON.stringify({ tasks: [] }));
  const main = fileURLToPath(new URL("../packages/cli/src/main.ts", import.meta.url));
  const nexus = (...args: string[]) => spawnSync(process.execPath, [main, ...args], {
    cwd: root, encoding: "utf8", env: { ...process.env, NEXUS_DATA: data, NEXUS_CONFIG: join(data, "config.json") },
  });
  for (const args of [["goal", "x", "--yes", "--plan", join(data, "plan.json")], ["serve"], ["retry", "--yes"]]) {
    const run = nexus(...args);
    expect(run.status).toBe(1);
    expect(run.stderr).toContain("not trusted");
  }
  expect(existsSync(join(root, ".worktrees"))).toBe(false);
  expect(nexus("memory", "add", "note").status).toBe(0);
  expect(isTrusted(data, root)).toBe(false);
  expect(nexus("trust").status).toBe(0);
  expect(isTrusted(data, root)).toBe(true);
  expect(nexus("retry", "--yes").stderr).toContain("No matching run");
  rmSync(root, { recursive: true, force: true });
  rmSync(data, { recursive: true, force: true });
});

test("trust is kept per folder", () => {
  const data = temp("nexus-trust-"), one = temp("nexus-one-"), two = temp("nexus-two-");
  trustFolder(data, one);
  trustFolder(data, two);
  trustFolder(data, one);
  expect([isTrusted(data, one), isTrusted(data, two), isTrusted(data, data)]).toEqual([true, true, false]);
  for (const dir of [data, one, two]) rmSync(dir, { recursive: true, force: true });
});

test("the question fits and ignores keys typed before it appeared", async () => {
  for (const [width, height] of [[80, 24], [120, 36], [40, 20]]) {
    const { lines } = trustFrame("/home/dev/" + "very-long-project-name/".repeat(4), 0, width, height);
    expect(lines.every((line) => visibleWidth(line) <= width)).toBe(true);
    expect(lines.length).toBeLessThanOrEqual(height);
  }
  const answer = async (...keys: string[]) => {
    const input = Object.assign(new PassThrough(), { isTTY: true, isRaw: false, setRawMode: () => input });
    const output = Object.assign(new PassThrough(), { columns: 100, rows: 30 });
    output.resume();
    const stdin = vi.spyOn(process, "stdin", "get").mockReturnValue(input as any);
    const stdout = vi.spyOn(process, "stdout", "get").mockReturnValue(output as any);
    try {
      const result = askTrust("/tmp/project");
      input.write("\r"); // typed ahead: must not count
      await new Promise((resolve) => setTimeout(resolve, 350));
      for (const key of keys) { input.write(key); await new Promise((resolve) => setTimeout(resolve, 80)); }
      return await result;
    } finally { stdin.mockRestore(); stdout.mockRestore(); }
  };
  expect(await answer("\r")).toBe(true);
  expect(await answer("\x1b[B", "\r")).toBe(false);
  expect(await answer("\x1b")).toBe(false);
  expect(await answer("2")).toBe(false);
});
