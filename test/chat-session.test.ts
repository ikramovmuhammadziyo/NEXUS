import { expect, test } from "vitest";
import { runChatSessionTurn } from "@nexus/core";
import { Config } from "@nexus/protocol";
import { Store } from "@nexus/storage";

test("a provider switch replaces partial content in the same persisted turn", async () => {
  const store = new Store(":memory:");
  const root = process.cwd();
  try {
    const { turn } = await runChatSessionTurn("hello", {
      root, id: "chat", history: [], config: Config.parse({}), store,
      signal: new AbortController().signal,
      started() { expect(store.transcript(root, "chat")).toHaveLength(1); },
      changed() {}, toolChanged() {}, switched() {},
    }, async (_, __, ___, config, db, signal, stream, events) => {
      stream("partial");
      events?.thinking?.("draft");
      events?.switched?.("claude", "codex", { ...config.planner, cli: "codex" });
      stream("salom");
      return "salom";
    });
    expect(turn.parts).toEqual(["salom"]);
    expect(store.transcript(root, "chat")).toMatchObject([{ cli: "codex", reply: "salom", pending: false }]);
  } finally {
    store.close();
  }
});
