import { isThinkingPart, type Config, type ThinkingPart } from "@nexus/protocol";
import { redact, type ChatMessage, type Store } from "@nexus/storage";
import { chatTurn, withoutPlanMark } from "./ask.ts";
import { who } from "./handover.ts";

interface SessionRequest {
  root: string;
  id: string;
  history: readonly ChatMessage[];
  config: Config;
  store: Store;
  signal: AbortSignal;
  started(turn: ChatMessage): void;
  changed(): void;
  toolChanged(): void;
  switched(from: string, to: string): void;
}

/** Own the transcript and its storage sequence across provider switches. */
export async function runChatSessionTurn(text: string, {
  root, id, history, config, store, signal, started, changed, toolChanged, switched,
}: SessionRequest, execute: typeof chatTurn = chatTurn) {
  const prior = history.filter((m) => !m.failed && !m.question.startsWith("!!")).slice(-12).map((m) => "User: " + m.question + "\nAssistant: " + m.reply).join("\n").slice(-24000);
  const turn: ChatMessage = {
    question: text, agent: who(config.planner), reply: "", pending: true, startedAt: Date.now(),
    cli: config.planner.cli, model: config.planner.model, effort: config.planner.effort,
  };
  const seq = store.saveTurn(root, id, turn);
  started(turn);
  const parts = turn.parts = [] as NonNullable<typeof turn.parts>;
  const positions = new Map<string, number>();
  let thinkingAt: number | undefined;
  const closeThinking = () => {
    if (thinkingAt === undefined) return;
    const part = parts[thinkingAt];
    if (part && isThinkingPart(part) && part.endedAt === undefined) part.endedAt = Date.now();
    thinkingAt = undefined;
  };
  let costTotal = 0, hasCost = false;
  let planned = false;
  try {
    const reply = await execute(text, prior, root, config, store, signal,
      (chunk) => {
        closeThinking();
        turn.reply += chunk;
        if (typeof parts.at(-1) === "string") parts[parts.length - 1] += chunk;
        else parts.push(chunk);
        changed();
      }, {
        tool(call) {
          closeThinking();
          const i = positions.get(call.id) ?? parts.length;
          positions.set(call.id, i);
          parts[i] = call;
          toolChanged();
          changed();
        },
        thinking(chunk) {
          const now = Date.now();
          let part: ThinkingPart | undefined = thinkingAt !== undefined ? parts[thinkingAt] as ThinkingPart | undefined : undefined;
          if (!part || !isThinkingPart(part) || part.endedAt !== undefined) {
            if (part && isThinkingPart(part) && part.endedAt === undefined) part.endedAt = now;
            part = { type: "thinking", text: "", startedAt: now };
            thinkingAt = parts.length;
            parts.push(part);
          }
          if (chunk) part.text += chunk;
          changed();
        },
        usage(event) {
          if (event.costUsd !== undefined) { hasCost = true; costTotal += event.costUsd; }
          turn.usage = {
            inputTokens: event.inputTokens, outputTokens: event.outputTokens,
            cacheReadTokens: event.cacheReadTokens, cacheWriteTokens: event.cacheWriteTokens,
            costUsd: hasCost ? costTotal : undefined,
          };
          changed();
        },
        planReady: () => { planned = true; },
        switched: (from, to, seat) => {
          closeThinking();
          turn.agent = to;
          if (seat) { turn.cli = seat.cli; turn.model = seat.model; turn.effort = seat.effort; }
          parts.length = 0;
          positions.clear();
          thinkingAt = undefined;
          turn.reply = "";
          switched(from, to);
          changed();
        },
      });
    closeThinking();
    // The marker only tells NEXUS to offer "proceed"; it is not part of the answer.
    if (planned) {
      turn.reply = withoutPlanMark(turn.reply);
      for (const [i, part] of parts.entries()) if (typeof part === "string") parts[i] = withoutPlanMark(part);
    }
    if (reply && !turn.reply.trim().endsWith(reply)) parts.push(reply);
    turn.reply = reply || turn.reply || "Agent finished without a text reply.";
  } catch (error) {
    closeThinking();
    if (signal.reason === "steer") {
      // Not a failure: what it had said and done stays part of the conversation.
      const cut = "_Interrupted to take your next message._";
      parts.push(cut);
      turn.reply = (turn.reply + "\n" + cut).trim();
    } else {
      turn.failed = true;
      turn.reply = signal.aborted ? "Stopped." : redact((error as Error).message);
      parts.push(turn.reply);
    }
  } finally {
    closeThinking();
    for (const part of parts) {
      if (typeof part !== "string" && !isThinkingPart(part) && part.status === "running") {
        part.status = turn.failed ? "failed" : "completed";
        part.summary = undefined;
      }
    }
    turn.durationMs = Math.max(0, Date.now() - (turn.startedAt ?? Date.now()));
    turn.pending = false;
    store.saveTurn(root, id, turn, seq);
  }
  return { turn, planned };
}
