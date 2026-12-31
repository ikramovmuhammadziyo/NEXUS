import { createHash } from "node:crypto";
import { EventEmitter, once } from "node:events";
import { chmodSync, existsSync, lstatSync, mkdirSync, unlinkSync } from "node:fs";
import { createConnection, createServer, type Socket } from "node:net";
import { join, resolve } from "node:path";
import { createInterface } from "node:readline";
import type { EngineAction, EngineEvent, EnginePort, EngineSnapshot, NexusEngine } from "./engine.ts";

/** Short enough for macOS sockaddr_un, even with a long NEXUS_DATA path. */
export function socketPath(root: string, dataDir: string) {
  const key = createHash("sha256").update(JSON.stringify([root, resolve(dataDir)])).digest("hex").slice(0, 24);
  if (process.platform === "win32") return `\\\\.\\pipe\\nexus-${key}`;
  const standard = join(resolve(dataDir), "sockets");
  const dir = Buffer.byteLength(standard) < 70 ? standard : `/tmp/nexus-${process.getuid!()}-${key}`;
  mkdirSync(dir, { mode: 0o700, recursive: true });
  const stat = lstatSync(dir);
  if (!stat.isDirectory() || stat.uid !== process.getuid!() || (stat.mode & 0o077))
    throw new Error(`NEXUS needs a private socket directory at ${dir}`);
  return join(dir, key + ".sock");
}

const frame = (value: object) => JSON.stringify({ jsonrpc: "2.0", ...value }) + "\n";

export async function serveEngine(engine: NexusEngine, path: string, idleMs = 0) {
  if (process.platform !== "win32" && existsSync(path)) {
    const file = lstatSync(path);
    if (!file.isSocket() || file.uid !== process.getuid!()) throw new Error("Unexpected socket path");
    const test = createConnection(path);
    try {
      await once(test, "connect");
      throw new Error("NEXUS is already serving this workspace");
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code !== "ECONNREFUSED") throw e;
      if (lstatSync(path).ino === file.ino) unlinkSync(path);
    } finally { test.destroy(); }
  }
  const peers = new Set<Socket>();
  let closing = false;
  let timer: NodeJS.Timeout | undefined;
  const schedule = () => {
    clearTimeout(timer);
    if (!closing && idleMs && !peers.size && !engine.busy) timer = setTimeout(() => void close(), idleMs);
  };
  const unsubscribe = engine.subscribe((event) => {
    const line = frame({ method: "nexus/event", params: event });
    for (const peer of peers) {
      // A stalled terminal can reattach and read the durable log instead of exhausting memory.
      if (peer.writableLength > 8_000_000) peer.destroy();
      else peer.write(line);
    }
    if (event.type === "state") schedule();
  });

  const server = createServer((peer) => {
    peers.add(peer);
    schedule();
    peer.on("error", () => peer.destroy());
    peer.on("close", () => { peers.delete(peer); schedule(); });
    createInterface({ input: peer }).on("line", async (line) => {
      let id: number | null = null;
      try {
        if (line.length > 4_000_000) throw new Error("Request too large");
        const req = JSON.parse(line);
        if (req?.jsonrpc !== "2.0" || !Number.isSafeInteger(req.id)) throw new Error("Invalid request");
        id = req.id;
        if (req.method !== "nexus/command") throw new Error("Unknown method");
        const result = await engine.send(req.params);
        peer.write(frame({ id, result }));
      } catch (error) {
        peer.write(frame({ id, error: { code: id === null ? -32600 : -32000, message: (error as Error).message } }));
      }
    });
  });
  async function close() {
    if (closing) return;
    closing = true;
    clearTimeout(timer);
    unsubscribe();
    engine.close();
    for (const peer of peers) peer.destroy();
    server.close();
    await engine.settled();
  }
  server.listen(path);
  await once(server, "listening");
  if (process.platform !== "win32") chmodSync(path, 0o600);
  schedule();
  return { server, close };
}

export async function connectEngine(path: string): Promise<EnginePort> {
  const socket = createConnection(path);
  await once(socket, "connect");
  const events = new EventEmitter<{ event: [EngineEvent] }>();
  let next = 0;
  let closing = false;
  const calls = new Map<number, { done: (result: EngineSnapshot) => void; fail: (e: Error) => void }>();
  socket.on("error", () => socket.destroy());
  socket.on("close", () => {
    const message = "Lost the local NEXUS connection. Reconnect with nexus attach.";
    for (const call of calls.values()) call.fail(new Error(message));
    if (!closing) events.emit("event", { type: "disconnected", message });
  });
  createInterface({ input: socket }).on("line", (line) => {
    let rpc;
    try { rpc = JSON.parse(line); } catch { socket.destroy(); return; }
    if (rpc.method === "nexus/event") events.emit("event", rpc.params);
    else if (rpc.error) calls.get(rpc.id)?.fail(new Error(rpc.error.message));
    else calls.get(rpc.id)?.done(rpc.result);
  });
  return {
    persistent: true,
    subscribe(listener) {
      events.on("event", listener);
      return () => { events.off("event", listener); };
    },
    close() { closing = true; socket.destroy(); },
    send(action: EngineAction) {
      return new Promise<EngineSnapshot>((resolve, reject) => {
        if (socket.destroyed) return reject(new Error("NEXUS connection closed"));
        const id = ++next;
        const timer = setTimeout(() => fail(new Error("No response from the NEXUS service")), 10_000);
        const clear = () => { clearTimeout(timer); calls.delete(id); };
        const fail = (e: Error) => { clear(); reject(e); };
        calls.set(id, { done: (result) => { clear(); resolve(result); }, fail });
        socket.write(frame({ id, method: "nexus/command", params: action }));
      });
    },
  };
}
