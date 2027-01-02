import { expect, test } from "vitest";
import { Readable } from "node:stream";
import { Config } from "@nexus/protocol";
import { Store } from "@nexus/storage";
import { desktopChat, desktopHistory } from "../packages/cli/src/chat.ts";

test("desktop answers in plan mode and resumes CLI history only in the same workspace", async () => {
  const store = new Store(":memory:");
  const config = Config.parse({ mode: "auto" });
  const root = process.cwd();
  const input = (text: string) => Readable.from([Buffer.from(text)]);
  try {
    const result = await desktopChat(store, root, config, undefined, input("Salom 🌙"), async (text, request) => {
      expect(request.config.mode).toBe("plan");
      expect(text).toBe("Salom 🌙");
      const turn = { question: text, agent: "mock", pending: false, reply: "Tayyor", parts: ["hidden tool content"] };
      store.saveTurn(root, request.id, turn);
      return { turn, planned: false };
    });
    expect(config.mode).toBe("auto");
    expect(result.transcript).toContain("Tayyor");
    expect(result.transcript).not.toContain("hidden tool content");
    expect(await desktopChat(store, root, config, "latest", input(""))).toEqual(result);
    expect(await desktopChat(store, root, config, result.id, input(""))).toEqual(result);
    await expect(desktopChat(store, root + "/other", config, result.id, input(""))).rejects.toThrow("unavailable");
    await expect(desktopChat(store, root, config, undefined, input("  "))).rejects.toThrow("stdin");
  } finally { store.close(); }
});

test("desktop history lists active chats and sends only display fields", async () => {
  const store = new Store(":memory:");
  const config = Config.parse({ planner: { cli: "codex", model: "demo", effort: "high" } });
  const root = process.cwd();
  const turn = { question: "Qanday?", reply: "Mana", pending: false, agent: "mock", parts: ["secret"] };
  try {
    expect(desktopHistory(store, root, config).sessions).toEqual([]);
    store.saveTurn(root, "one", turn);
    store.saveTurn(root, "one", { ...turn, question: "!!private", reply: "hidden" });
    store.saveTurn(root, "two", turn);
    store.editChat(root, "two", "archive");
    store.saveTurn(root, "three", { ...turn, question: "!!local" });
    store.editChat(root, "one", "rename", "Chat 🌙");
    const list = desktopHistory(store, root, config);
    expect(list.sessions).toEqual([{ id: "one", title: "Chat 🌙", updated: expect.any(Number) }]);
    expect(list.planner).toEqual(config.planner);
    expect(desktopHistory(store, root + "/elsewhere", config).sessions).toEqual([]);
    const answer = await desktopChat(store, root, config, "one", Readable.from([]));
    expect(answer.messages).toEqual([{ question: "Qanday?", reply: "Mana", agent: "mock" }]);
    expect(JSON.stringify(answer)).not.toMatch(/private|hidden|secret/);
  } finally { store.close(); }
});
