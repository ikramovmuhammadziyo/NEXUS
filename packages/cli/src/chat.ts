import { randomUUID } from "node:crypto";
import { runChatSessionTurn } from "@nexus/core";
import type { Config } from "@nexus/protocol";
import type { Store } from "@nexus/storage";

/** Project-scoped summaries only. Never serialize the full store or provider settings. */
export function desktopHistory(store: Store, root: string, config: Config) {
  const { cli, model, effort } = config.planner;
  const sessions = store.chats(root)
    .filter(chat => !chat.goal.startsWith("!!"))
    .map(chat => ({ id: chat.runId, title: chat.name || chat.goal, updated: chat.createdAt }));
  return { sessions, planner: { cli, model, effort } };
}

/** Native clients use stdin for prompts and stdout for one JSON response. */
export async function desktopChat(store: Store, root: string, config: Config, session: string | undefined,
  input: AsyncIterable<Buffer>, execute = runChatSessionTurn) {
  const chunks: Buffer[] = [];
  let bytes = 0;
  for await (const chunk of input) {
    bytes += chunk.length;
    if (bytes > 1024 * 1024) throw new Error("Message exceeds 1 MiB");
    chunks.push(chunk);
  }
  const prompt = Buffer.concat(chunks).toString("utf8").trim();
  if (session === "") throw new Error("Missing chat ID");
  const id = session === "latest" ? store.chats(root)[0]?.runId : session;
  if (session && !id) throw new Error("No saved chat here yet");
  const history = id ? store.transcript(root, id) : [];
  if (id && !history.length) throw new Error("Chat unavailable for this project");
  if (!prompt && !id) throw new Error("Send a prompt on stdin or use --run latest");
  const chatId = id ?? randomUUID();
  if (prompt) {
    const controller = new AbortController();
    const cancel = () => controller.abort();
    process.once("SIGINT", cancel);
    process.once("SIGTERM", cancel);
    try {
      // Desktop has no permission dialog; use the planner's read-only path.
      await execute(prompt, {
        root, id: chatId, history, config: { ...config, mode: "plan" }, store, signal: controller.signal,
        started() {}, changed() {}, toolChanged() {}, switched() {},
      });
    } finally {
      process.off("SIGINT", cancel);
      process.off("SIGTERM", cancel);
    }
  }
  const turns = store.transcript(root, chatId).filter(turn => !turn.question.startsWith("!!"));
  const transcript = turns.map(turn =>
    "You\n" + turn.question + "\n\n" + turn.agent + (turn.failed ? " · Failed" : "") + "\n" + turn.reply
  ).join("\n\n────────────────────────────\n\n");
  // Keep transcript for the shipped Windows client. Exclude raw parts, traces and credentials.
  const messages = turns.map(({ question, agent, reply, failed, durationMs, model }) =>
    ({ question, agent, reply, failed, durationMs, model }));
  return { id: chatId, transcript, messages, ...desktopHistory(store, root, config) };
}
