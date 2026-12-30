// llama-server (llama.cpp) HTTP probe — spec §2.4/§/agents/doctor: GET /health, GET /v1/models, GET /props.
// All three are public (no API key), so readiness checks need no credentials.

/** Where the local fallback model lives. Override with NEXUS_LLAMA_ENDPOINT (the /settings field). */
export const LLAMA_ENDPOINT = (process.env.NEXUS_LLAMA_ENDPOINT ?? "http://127.0.0.1:8080").replace(/\/+$/, "");

export interface LlamaHealth {
  /** true only on HTTP 200: the model is loaded and can take a request right now. */
  ok: boolean;
  /** body.status — "ok", "loading model", or "unreachable" when the fetch itself failed. */
  status: string;
  latencyMs: number;
  error?: string;
}

export interface LlamaProps {
  status: string;
  model?: string;
  totalSlots: number;
  /** Slots with state > 0 — a busy slot means the server answered but is processing. */
  busySlots: number;
}

export interface LlamaStatus {
  endpoint: string;
  /** Fallback readiness: /health answered 200. */
  ready: boolean;
  health: LlamaHealth;
  models: string[];
  props?: LlamaProps;
}

/** GET /health — 200 ready, 503 "loading model" while warming up, network error = unreachable. */
export async function probeHealth(endpoint = LLAMA_ENDPOINT, timeoutMs = 2000): Promise<LlamaHealth> {
  const started = Date.now();
  try {
    const res = await fetch(`${endpoint}/health`, { signal: AbortSignal.timeout(timeoutMs) });
    const body = (await res.json().catch(() => ({}))) as Record<string, unknown>;
    // A 503 still proves the server answers; only 200 means it can serve a completion.
    return { ok: res.ok, status: String(body.status ?? res.status), latencyMs: Date.now() - started };
  } catch (error) {
    return { ok: false, status: "unreachable", latencyMs: Date.now() - started, error: (error as Error).message };
  }
}

/** GET /v1/models — the loaded model ids; [] when the endpoint is down or answers non-2xx. */
export async function probeModels(endpoint = LLAMA_ENDPOINT, timeoutMs = 2000): Promise<string[]> {
  try {
    const res = await fetch(`${endpoint}/v1/models`, { signal: AbortSignal.timeout(timeoutMs) });
    if (!res.ok) return [];
    const body = (await res.json()) as { data?: { id?: unknown }[] };
    return (body.data ?? []).map((m) => String(m.id ?? "")).filter(Boolean);
  } catch {
    return [];
  }
}

/** GET /props — loaded/sleeping status and slot occupancy (router mode reports per-slot state). */
export async function probeProps(endpoint = LLAMA_ENDPOINT, timeoutMs = 2000): Promise<LlamaProps | undefined> {
  try {
    const res = await fetch(`${endpoint}/props`, { signal: AbortSignal.timeout(timeoutMs) });
    if (!res.ok) return undefined;
    const body = (await res.json()) as any;
    const slots: { state?: number }[] = Array.isArray(body.slots) ? body.slots : [];
    const model = typeof body.model === "string" ? body.model
      : typeof body.default_generation_settings?.model === "string" ? body.default_generation_settings.model : undefined;
    return {
      status: String(body.status ?? "unknown"),
      model,
      totalSlots: typeof body.total_slots === "number" ? body.total_slots : slots.length,
      busySlots: slots.filter((slot) => (slot.state ?? 0) > 0).length,
    };
  } catch {
    return undefined;
  }
}

/** Everything the /agents panel and the fallback gate need, probed in parallel. */
export async function probeLlama(endpoint = LLAMA_ENDPOINT): Promise<LlamaStatus> {
  const [health, models, props] = await Promise.all([
    probeHealth(endpoint), probeModels(endpoint), probeProps(endpoint),
  ]);
  return { endpoint, ready: health.ok, health, models, props };
}

/** The scheduler's fallback gate: only swap to the local CLI when the local model can serve it. */
export async function llamaReady(endpoint = LLAMA_ENDPOINT): Promise<boolean> {
  return (await probeHealth(endpoint)).ok;
}
