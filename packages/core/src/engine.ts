import { EventEmitter } from "node:events";
import { join } from "node:path";
import { Config, type LogEntry, type PendingPermission, type PermissionAnswer, type Plan, type RunRecord } from "@nexus/protocol";
import { redact, type Store } from "@nexus/storage";
import { approveTask, reviewRun } from "./review.ts";
import { retryRun, runPlan, type RunOptions } from "./run.ts";

export type EngineAction =
  | { type: "start"; goal: string; plan: Plan; config: Config }
  | { type: "answer"; reqId: string; decision: PermissionAnswer }
  | { type: "cancel"; taskId?: string }
  | { type: "review"; runId: string; merge: boolean }
  | { type: "retry"; runId: string }
  | { type: "approve"; runId: string; taskId: string }
  /** Shows a past run; without an id, none. */
  | { type: "open"; runId?: string }
  | { type: "snapshot" };

export interface EngineSnapshot {
  busy: boolean;
  run?: RunRecord;
  pending: PendingPermission[];
  error?: string;
}
export type EngineEvent =
  | { type: "state"; state: EngineSnapshot }
  | { type: "log"; runId: string; taskId: string; entry: LogEntry }
  | { type: "disconnected"; message: string };

export interface EnginePort {
  persistent: boolean;
  send(action: EngineAction): Promise<EngineSnapshot>;
  subscribe(listener: (event: EngineEvent) => void): () => void;
  close(): void;
}

interface Pending { item: PendingPermission; finish: (answer: PermissionAnswer) => void }

/** UI-independent control surface. The socket service forwards exactly these actions and events. */
export class NexusEngine implements EnginePort {
  persistent = false;
  private store: Store;
  private root: string;
  private logDir: string;
  private bus = new EventEmitter<{ event: [EngineEvent] }>();
  private pending = new Map<string, Pending>();
  private workers = new Map<string, AbortController>();
  private abort?: AbortController;
  private operation?: Promise<void>;
  private currentId?: string;
  private problem?: string;
  private refresh?: NodeJS.Timeout;

  constructor(store: Store, root: string, dataDir: string) {
    this.store = store;
    this.root = root;
    this.logDir = join(dataDir, "logs");
    this.currentId = store.latest(root)?.runId;
  }

  get busy() { return !!this.abort; }
  settled() { return this.operation ?? Promise.resolve(); }
  subscribe(listener: (event: EngineEvent) => void) {
    this.bus.on("event", listener);
    return () => { this.bus.off("event", listener); };
  }
  close() { this.abort?.abort(); }

  snapshot(): EngineSnapshot {
    return {
      busy: this.busy, run: this.currentId ? this.store.run(this.currentId) : undefined,
      pending: [...this.pending.values()].map((v) => v.item), error: this.problem,
    };
  }
  private publish() {
    clearTimeout(this.refresh);
    this.refresh = undefined;
    this.bus.emit("event", { type: "state", state: this.snapshot() });
  }
  private requestUpdate() {
    if (!this.refresh) this.refresh = setTimeout(() => this.publish(), 35);
  }

  private launch(operation: (signal: AbortSignal) => Promise<unknown>) {
    if (this.busy) throw new Error("A swarm is already active");
    this.problem = undefined;
    this.workers.clear();
    this.abort = new AbortController();
    this.operation = operation(this.abort.signal).then(() => {}, (error) => {
      this.problem = redact((error as Error).message || String(error));
    }).finally(() => {
      for (const p of this.pending.values()) p.finish("SKIP");
      this.workers.clear();
      this.abort = undefined;
      this.publish();
    });
    this.publish();
  }

  private runtime(signal: AbortSignal): Omit<RunOptions, "repo" | "goal" | "plan" | "config"> {
    return {
      store: this.store, signal, logDir: this.logDir, merge: false,
      onRun: (id) => { this.currentId = id; this.publish(); },
      taskSignal: (id) => {
        const controller = new AbortController();
        this.workers.set(id, controller);
        return controller.signal;
      },
      onStatus: () => this.requestUpdate(),
      onLog: (id, entry) => {
        this.bus.emit("event", { type: "log", runId: this.currentId!, taskId: id, entry });
        if (entry.event.type === "usage") this.requestUpdate();
      },
      onPermission: (taskId, request, cancel, cwd) => new Promise<PermissionAnswer>((resolve) => {
        const finish = (answer: PermissionAnswer) => {
          if (!this.pending.delete(request.reqId)) return;
          cancel.removeEventListener("abort", aborted);
          resolve(answer);
          this.requestUpdate();
        };
        const aborted = () => finish("SKIP");
        this.pending.set(request.reqId, { item: { ...request, taskId, cwd }, finish });
        cancel.addEventListener("abort", aborted, { once: true });
        if (cancel.aborted) aborted();
        else this.publish();
      }),
    };
  }

  async send(action: EngineAction): Promise<EngineSnapshot> {
    switch (action.type) {
      case "snapshot": return this.snapshot();
      case "start": {
        const config = Config.parse(action.config);
        if (this.busy) throw new Error("A swarm is already active");
        this.currentId = undefined;
        this.launch((signal) => runPlan({ ...this.runtime(signal), repo: this.root, goal: action.goal,
          config, plan: action.plan, merge: config.autoMerge === true }));
        break;
      }
      case "cancel":
        if (!this.busy) throw new Error("No active run");
        if (!action.taskId) this.abort!.abort();
        else {
          const worker = this.workers.get(action.taskId);
          if (!worker) throw new Error("Unknown worker");
          worker.abort();
        }
        break;
      case "answer": {
        const pending = this.pending.get(action.reqId);
        if (!pending) throw new Error("Permission is no longer pending");
        if (!["ALLOW_ONCE", "ALLOW_SWARM", "DENY", "SKIP"].includes(action.decision)) throw new Error("Invalid decision");
        pending.finish(action.decision);
        break;
      }
      case "open": {
        if (this.busy) throw new Error("Finish the current swarm before switching runs");
        if (action.runId && this.store.run(action.runId)?.root !== this.root) throw new Error("Run unavailable for this workspace");
        this.currentId = action.runId;
        this.problem = undefined;
        this.publish();
        break;
      }
      case "retry":
      case "approve":
      case "review": {
        if (this.busy || this.store.run(action.runId)?.root !== this.root) throw new Error("Run unavailable for this workspace");
        this.currentId = action.runId;
        this.launch((signal) => action.type === "review" ? reviewRun(this.store, action.runId, action.merge, signal)
          : action.type === "approve" ? approveTask(this.store, action.runId, action.taskId, signal)
          : retryRun(action.runId, this.runtime(signal)));
        break;
      }
      default: throw new Error("Unknown engine action");
    }
    return this.snapshot();
  }
}
