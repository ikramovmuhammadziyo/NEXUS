import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { afterAll, beforeAll, expect, test } from "vitest";
import { probeHealth, probeLlama, probeModels, probeProps, llamaReady } from "@nexus/adapters";

// A stand-in llama-server: /health 200|503|hang, /v1/models, /props with slot states.
let server: Server;
let endpoint = "";
let mode: "ok" | "loading" | "hang" = "ok";

beforeAll(async () => {
  server = createServer((req, res) => {
    const json = (code: number, body: unknown) => {
      res.writeHead(code, { "content-type": "application/json" });
      res.end(JSON.stringify(body));
    };
    if (req.url === "/health") {
      if (mode === "hang") return; // never answers: exercises the probe timeout
      if (mode === "loading") return json(503, { status: "loading model" });
      return json(200, { status: "ok" });
    }
    // Shapes recorded from llama-server b13843.
    if (req.url === "/v1/models") return json(200, { object: "list", data: [{ id: "local-model", meta: { n_ctx: 512, size: 1171200 } }] });
    if (req.url === "/props")
      return json(200, { total_slots: 4, is_sleeping: false, model_alias: "local-model", default_generation_settings: { n_ctx: 512 } });
    if (req.url === "/slots") return json(200, [0, 1, 2, 3].map((id) => ({ id, n_ctx: 512, is_processing: id === 1 })));
    json(404, { error: "not found" });
  });
  await new Promise<void>((next) => server.listen(0, "127.0.0.1", next));
  endpoint = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});

afterAll(() => {
  server.closeAllConnections?.();
  server.close();
});

const down = "http://127.0.0.1:1"; // nothing listens on port 1

test("llama-server /health 200 means ready, with a latency reading", async () => {
  const health = await probeHealth(endpoint);
  expect(health).toMatchObject({ ok: true, status: "ok" });
  expect(health.latencyMs).toBeGreaterThanOrEqual(0);
  expect(health.error).toBeUndefined();
  expect(await llamaReady(endpoint)).toBe(true);
});

test("llama-server /health 503 'loading model' answered but is not ready", async () => {
  mode = "loading";
  try {
    const health = await probeHealth(endpoint);
    expect(health).toMatchObject({ ok: false, status: "loading model" });
    expect(health.error).toBeUndefined(); // the server answered — this is not a network failure
    expect(await llamaReady(endpoint)).toBe(false);
  } finally {
    mode = "ok";
  }
});

test("an unreachable endpoint reports unreachable instead of throwing", async () => {
  const health = await probeHealth(down);
  expect(health.ok).toBe(false);
  expect(health.status).toBe("unreachable");
  expect(health.error).toBeTruthy();
  expect(await llamaReady(down)).toBe(false);
});

test("a hung server fails the probe on the timeout, it does not hang the caller", async () => {
  mode = "hang";
  try {
    const started = Date.now();
    const health = await probeHealth(endpoint, 100);
    expect(health.ok).toBe(false);
    expect(health.error).toMatch(/timeout/i);
    expect(Date.now() - started).toBeLessThan(2000);
  } finally {
    mode = "ok";
  }
});

test("GET /v1/models lists the loaded models; down endpoint yields []", async () => {
  expect(await probeModels(endpoint)).toEqual(["local-model"]);
  expect(await probeModels(down)).toEqual([]);
});

test("GET /props exposes loaded/sleeping status and slot occupancy", async () => {
  expect(await probeProps(endpoint)).toEqual({
    status: "loaded", model: "local-model", context: 512, totalSlots: 4, busySlots: 1,
  });
  expect(await probeProps(down)).toBeUndefined();
});

test("probeLlama combines health, models and props for the /agents panel", async () => {
  const status = await probeLlama(endpoint);
  expect(status.endpoint).toBe(endpoint);
  expect(status.ready).toBe(true);
  expect(status.health.ok).toBe(true);
  expect(status.models).toEqual(["local-model"]);
  expect(status.info["local-model"]).toEqual({ sizeBytes: 1171200, context: 512 });
  expect(status.props).toMatchObject({ totalSlots: 4, busySlots: 1 });
});
