// llama-server (llama.cpp) HTTP probe — spec §2.4/§/agents/doctor: GET /health, GET /v1/models, GET /props.
// All three are public (no API key), so readiness checks need no credentials.

/** Where the local fallback model lives. Override with NEXUS_LLAMA_ENDPOINT (the /settings field). */
export const llamaRoot = (url: string) => url.replace(/\/+$/, "").replace(/\/v1$/, "");
export const LLAMA_ENDPOINT = llamaRoot(process.env.NEXUS_LLAMA_ENDPOINT ?? "http://127.0.0.1:8080");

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
  /** Context window of a slot. */
  context?: number;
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
  info: Record<string, { sizeBytes?: number; context?: number }>;
  props?: LlamaProps;
}

/** GET /health — 200 ready, 503 "loading model" while warming up, network error = unreachable. */
export async function probeHealth(endpoint = LLAMA_ENDPOINT, timeoutMs = 2000): Promise<LlamaHealth> {
  const started = Date.now();
  try {
    const res = await fetch(`${llamaRoot(endpoint)}/health`, { signal: AbortSignal.timeout(timeoutMs) });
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
    const res = await fetch(`${llamaRoot(endpoint)}/v1/models`, { signal: AbortSignal.timeout(timeoutMs) });
    if (!res.ok) return [];
    const body = (await res.json()) as { data?: { id?: unknown }[] };
    return (body.data ?? []).map((m) => String(m.id ?? "")).filter(Boolean);
  } catch {
    return [];
  }
}

async function getJson(url: string, timeoutMs: number): Promise<any> {
  try {
    const res = await fetch(url, { signal: AbortSignal.timeout(timeoutMs) });
    return res.ok ? await res.json() : undefined;
  } catch {
    return undefined;
  }
}

/** GET /props (model, context, sleep state) and GET /slots (which slots are generating). */
export async function probeProps(endpoint = LLAMA_ENDPOINT, timeoutMs = 2000): Promise<LlamaProps | undefined> {
  const root = llamaRoot(endpoint);
  const [body, slots] = await Promise.all([getJson(`${root}/props`, timeoutMs), getJson(`${root}/slots`, timeoutMs)]);
  if (!body) return undefined;
  const busy: any[] = Array.isArray(slots) ? slots : [];
  const settings = body.default_generation_settings ?? {};
  return {
    status: body.is_sleeping ? "sleeping" : "loaded",
    model: body.model_alias || settings.model || body.model_path,
    context: typeof settings.n_ctx === "number" ? settings.n_ctx : undefined,
    totalSlots: typeof body.total_slots === "number" ? body.total_slots : busy.length,
    busySlots: busy.filter((slot) => slot.is_processing).length,
  };
}

/** File size and context of each model, from the `meta` llama-server adds to /v1/models. */
export async function probeModelInfo(endpoint = LLAMA_ENDPOINT, timeoutMs = 2000) {
  const body = await getJson(`${llamaRoot(endpoint)}/v1/models`, timeoutMs);
  const info: Record<string, { sizeBytes?: number; context?: number }> = {};
  for (const model of body?.data ?? []) info[String(model.id)] = { sizeBytes: model.meta?.size, context: model.meta?.n_ctx };
  return info;
}

/** Everything the /agents panel and the fallback gate need, probed in parallel. */
export async function probeLlama(endpoint = LLAMA_ENDPOINT): Promise<LlamaStatus> {
  const [health, models, info, props] = await Promise.all([
    probeHealth(endpoint), probeModels(endpoint), probeModelInfo(endpoint), probeProps(endpoint),
  ]);
  return { endpoint, ready: health.ok, health, models, info, props };
}

/** The scheduler's fallback gate: only swap to the local CLI when the local model can serve it. */
export async function llamaReady(endpoint = LLAMA_ENDPOINT): Promise<boolean> {
  return (await probeHealth(endpoint)).ok;
}
