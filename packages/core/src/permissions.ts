import { randomUUID } from "node:crypto";
import type { PermissionDecision, PermissionRequest } from "@nexus/protocol";
import type { Store } from "@nexus/storage";

export type PermissionAnswer = Exclude<PermissionDecision, "PENDING">;
export type PermissionPrompt = (taskId: string, request: PermissionRequest, signal: AbortSignal, cwd: string) => PermissionAnswer | Promise<PermissionAnswer>;

/** A run-scoped broker. Swarm approvals apply to the exact tool and operation. */
export class PermissionBroker {
  private allowed = new Set<string>();
  constructor(privateStore: Store, runId: string, prompt?: PermissionPrompt, autoAllowTools: string[] = []) {
    this.store = privateStore;
    this.runId = runId;
    this.prompt = prompt;
    this.autoAllowTools = autoAllowTools;
  }
  private store: Store;
  private runId: string;
  private prompt?: PermissionPrompt;
  private autoAllowTools: string[];

  async decide(taskId: string, request: PermissionRequest, autoApprove: boolean, signal: AbortSignal, onWait: (waiting: boolean) => void, cwd = "", readOnly = false): Promise<PermissionAnswer> {
    // JSON-RPC IDs are only unique per connection; audit IDs must be globally unique.
    const item = { ...request, reqId: randomUUID() };
    const key = JSON.stringify([item.toolName, item.toolKind ?? "", item.commandOrPath]);
    this.store.recordPermission(this.runId, taskId, item);
    let decision: PermissionAnswer = "SKIP";
    try {
      if (signal.aborted) return decision;
      const safe = ["read", "search", "think"].includes(item.toolKind ?? "");
      if (!item.options.some((o) => o.kind === "allow_once")) decision = "DENY";
      else if (readOnly && !safe) decision = "DENY";
      else if (autoApprove || safe ||
          this.autoAllowTools.includes(item.toolName) || this.autoAllowTools.includes(item.toolKind ?? "") || this.allowed.has(key)) {
        decision = "ALLOW_ONCE";
      } else if (this.prompt) {
        onWait(true);
        decision = await new Promise<PermissionAnswer>((resolve) => {
          const finish = (value: PermissionAnswer) => { signal.removeEventListener("abort", abort); resolve(value); };
          const abort = () => finish("SKIP");
          signal.addEventListener("abort", abort, { once: true });
          if (signal.aborted) return abort();
          Promise.resolve().then(() => this.prompt!(taskId, item, signal, cwd)).then((value) => {
            finish(["ALLOW_ONCE", "ALLOW_SWARM", "DENY", "SKIP"].includes(value) ? value : "SKIP");
          }, () => finish("SKIP"));
        });
        if (decision === "ALLOW_SWARM" && item.commandOrPath.trim()) this.allowed.add(key);
        onWait(false);
      }
      return decision;
    } finally {
      this.store.decidePermission(item.reqId, decision);
    }
  }
}
