import { spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { mkdtempSync, readFileSync, rmSync, statSync, writeFileSync, mkdirSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { killTree } from "@nexus/adapters";

/** `!command`: the operator's own shell, with their environment. Output streams as it arrives. */
export function runShell(command: string, cwd: string, signal: AbortSignal, output: (all: string) => void) {
  return new Promise<{ output: string; exitCode: number }>((resolve, reject) => {
    const child = spawn(command, {
      cwd, shell: process.env.SHELL || true, detached: process.platform !== "win32", stdio: ["ignore", "pipe", "pipe"],
    });
    let all = "";
    const collect = (chunk: Buffer) => { all = (all + chunk.toString()).slice(-100_000); output(all); };
    child.stdout.on("data", collect);
    child.stderr.on("data", collect);
    const abort = () => killTree(child);
    signal.addEventListener("abort", abort, { once: true });
    child.once("error", reject);
    child.once("close", (code) => {
      signal.removeEventListener("abort", abort);
      resolve({ output: all, exitCode: code ?? 130 });
    });
  });
}

/** Ctrl+G: edit text in $VISUAL or $EDITOR. The caller hands the terminal over first. */
export async function editExternally(content: string, name: string) {
  const directory = mkdtempSync(join(tmpdir(), "nexus-edit-"));
  const file = join(directory, name);
  writeFileSync(file, content, { mode: 0o600 });
  try {
    const editor = process.env.VISUAL || process.env.EDITOR || (process.platform === "win32" ? "notepad" : "vi");
    await new Promise<void>((resolve, reject) => {
      const child = spawn(editor + ' "' + file + '"', { stdio: "inherit", shell: true });
      child.once("error", reject);
      child.once("exit", (code) => code ? reject(new Error("Editor exited with code " + code)) : resolve());
    });
    return readFileSync(file, "utf8");
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
}

export const PASTE_DIR = ".nexus-paste";

/** `to` receives the command's output, for tools that print the image. */
const run = (command: string, args: string[], to?: string) => new Promise<boolean>((resolve) => {
  const child = spawn(command, args, { stdio: ["ignore", to ? "pipe" : "ignore", "ignore"] });
  const chunks: Buffer[] = [];
  child.stdout?.on("data", (chunk) => chunks.push(chunk));
  child.once("error", () => resolve(false));
  child.once("close", (code) => {
    if (code === 0 && to) writeFileSync(to, Buffer.concat(chunks), { mode: 0o600 });
    resolve(code === 0);
  });
});

/** Ctrl+V: saves the clipboard's image in the project, where an agent can read it. Returns the relative path. */
export async function pasteImage(root: string, platform = process.platform, save = run) {
  // Unique even within a millisecond: a failed paste removes its own file, never an earlier one.
  const name = PASTE_DIR + "/paste-" + Date.now() + "-" + randomUUID().slice(0, 4) + ".png";
  const file = join(root, name);
  mkdirSync(join(root, PASTE_DIR), { recursive: true });
  let done = false;
  if (platform === "darwin") {
    const script = ["on run argv", "set data_ to the clipboard as «class PNGf»",
      "set out to open for access POSIX file (item 1 of argv) with write permission",
      "write data_ to out", "close access out", "end run"];
    done = await save("osascript", [...script.flatMap((line) => ["-e", line]), file]);
  } else if (platform === "linux") {
    done = await save("wl-paste", ["--no-newline", "--type", "image/png"], file) ||
      await save("xclip", ["-selection", "clipboard", "-t", "image/png", "-o"], file);
  } else throw new Error("Image paste works on macOS and Linux. Type @path to attach a file.");
  try { if (done && statSync(file).size) return name; } catch { /* nothing was written */ }
  rmSync(file, { force: true });
  return undefined;
}
