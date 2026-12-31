import { spawn } from "node:child_process";
import { childEnv, killTree } from "@nexus/adapters";

/** Run the user's configured bootstrap or gate in its own process group. */
export function runCommand(command: string, cwd: string, timeoutMs: number, signal: AbortSignal) {
  return new Promise<string>((resolve, reject) => {
    signal.throwIfAborted();
    const child = spawn(command, {
      cwd, shell: true, env: childEnv(), detached: process.platform !== "win32", stdio: ["ignore", "pipe", "pipe"],
    });
    let output = "", reason = "";
    const collect = (chunk: Buffer) => { output = (output + chunk.toString()).slice(-16_000); };
    child.stdout.on("data", collect);
    child.stderr.on("data", collect);
    const stop = (message: string) => {
      if (!reason) { reason = message; killTree(child); }
    };
    const timeout = setTimeout(() => stop(`command timed out after ${timeoutMs} ms`), timeoutMs);
    const abort = () => stop("aborted");
    signal.addEventListener("abort", abort, { once: true });
    child.on("error", (err) => { reason = err.message; });
    child.once("close", (code) => {
      clearTimeout(timeout);
      signal.removeEventListener("abort", abort);
      if (reason) reject(new Error(reason));
      else if (code !== 0) reject(new Error(`command failed (exit ${code}): ${output.trim().slice(-2000)}`));
      else resolve(output.trim());
    });
  });
}
