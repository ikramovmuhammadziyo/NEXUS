import { spawn } from "node:child_process";
import { once } from "node:events";
import { connectEngine, NexusEngine, serveEngine, socketPath, type EnginePort } from "@nexus/core";
import type { Store } from "@nexus/storage";

export async function serve(store: Store, root: string, dataDir: string, managed: boolean) {
  const engine = new NexusEngine(store, root, dataDir);
  const path = socketPath(root, dataDir);
  const { server, close } = await serveEngine(engine, path, managed ? 12_000 : 0);
  if (process.send) { process.send("ready"); process.disconnect(); }
  if (!managed) process.stderr.write("Serving NEXUS at " + path + "\n");
  const stop = () => { void close(); };
  process.once("SIGTERM", stop);
  process.once("SIGINT", stop);
  await once(server, "close");
  await engine.settled();
}

async function startService(root: string) {
  return new Promise<void>((resolve, reject) => {
    const child = spawn(process.execPath, ["--disable-warning=ExperimentalWarning", process.argv[1], "serve", "--managed"], {
      cwd: root, detached: true, stdio: ["ignore", "ignore", "ignore", "ipc"],
    });
    child.unref();
    const timer = setTimeout(() => reject(new Error("Service startup timed out")), 6000);
    const fail = () => { clearTimeout(timer); reject(new Error("Could not start the NEXUS service")); };
    child.once("error", fail);
    child.once("exit", fail);
    child.once("message", () => {
      child.off("exit", fail);
      clearTimeout(timer);
      resolve();
    });
  });
}

export async function interactiveEngine(store: Store, root: string, dataDir: string, foreground: boolean): Promise<EnginePort> {
  if (foreground) return new NexusEngine(store, root, dataDir);
  const path = socketPath(root, dataDir);
  try { return await connectEngine(path); }
  catch (e) {
    if (!["ENOENT", "ECONNREFUSED", "EPERM"].includes((e as NodeJS.ErrnoException).code ?? "")) throw e;
  }
  try {
    await startService(root).catch(() => {}); // another client may have started it concurrently
    return await connectEngine(path);
  } catch {
    return new NexusEngine(store, root, dataDir);
  }
}
