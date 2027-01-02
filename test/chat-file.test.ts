import { expect, test } from "vitest";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { exportChat, importChat } from "@nexus/core";
import { Store } from "@nexus/storage";

const turn = { question: "Salom 🌙", agent: "codex", reply: "a\nb", pending: false };

test("JSONL preserves Unicode and excludes tools, rejects invalid rows and never overwrites", () => {
  const dir = mkdtempSync(join(tmpdir(), "nexus-transcript-"));
  const path = join(dir, "chat.jsonl");
  try {
    exportChat(path, [{ ...turn, parts: [{ type: "thinking", text: "draft" }] }]);
    expect(importChat(path)).toEqual([turn]);
    expect(() => exportChat(path, [turn])).toThrow();
    writeFileSync(path, JSON.stringify({ format: "nexus-chat-v1", turn }) + "\n{}");
    expect(() => importChat(path)).toThrow("line 2");
    writeFileSync(path, JSON.stringify({ format: "nexus-chat-v1", turn: { ...turn, reply: "\x1b[2J" } }));
    expect(() => importChat(path)).toThrow("line 1");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("branches belong to one project and survive parent deletion", () => {
  const store = new Store(":memory:");
  try {
    store.copyChat("/a", "original", [turn]);
    expect(() => store.copyChat("/b", "copy", [turn], "original")).toThrow();
    expect(store.chats("/b")).toHaveLength(0);
    store.copyChat("/a", "copy", [turn], "original");
    expect(store.chats("/a")[0]).toMatchObject({ parent: "original", forkTurn: 1 });
    store.editChat("/a", "original", "delete");
    expect(store.chats("/a")[0].parent).toBeUndefined();
    expect(store.transcript("/a", "copy")).toEqual([turn]);
  } finally {
    store.close();
  }
});

test("offline HTML escapes chat content and omits private entries and reasoning", () => {
  const dir = mkdtempSync(join(tmpdir(), "nexus-html-"));
  const path = join(dir, "demo.html");
  try {
    exportChat(path, [{ ...turn, agent: "<svg>", reply: "```ts\n</code><script>1</script>\n```",
      usage: { inputTokens: 35, outputTokens: 7 }, parts: [{ type: "thinking", text: "hidden draft" }] },
      { ...turn, question: "!!secret", reply: "private output" }]);
    const html = readFileSync(path, "utf8");
    expect(html).toContain("Salom 🌙");
    expect(html).toContain("42 input + output tokens");
    expect(html).toContain("<pre><code>");
    expect(html).toContain("&#60;script&#62;");
    expect(html).not.toMatch(/<script|<svg|hidden draft|private output|!!secret/);
    expect(() => exportChat(path, [turn])).toThrow();
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
