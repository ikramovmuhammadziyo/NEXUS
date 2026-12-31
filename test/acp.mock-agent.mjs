// Minimal ACP agent over stdio; behaviour picked by OPENCODE_MOCK_MODE.
import { createInterface } from "node:readline";
import { writeFileSync } from "node:fs";

const mode = process.env.OPENCODE_MOCK_MODE ?? "normal";
const send = (message) => process.stdout.write(JSON.stringify({ jsonrpc: "2.0", ...message }) + "\n");
const say = (text) => send({ method: "session/update", params: { sessionId: "s1", update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text } } } });
let promptId;
let modelId = "slow", effort = "default";
// As in opencode, the effort option only exists once a model that has one is selected.
const options = () => [{ type: "select", id: "model_key", category: "model", name: "Model", currentValue: modelId,
  options: [{ value: "slow", name: "Slow" }, { value: "fast", name: "Fast" }] },
  ...(modelId === "fast" ? [{ type: "select", id: "effort", category: "thought_level", name: "Effort", currentValue: effort,
    options: [{ value: "default", name: "Default" }, { value: "high", name: "High" }] }] : [])];

createInterface({ input: process.stdin }).on("line", (line) => {
  const { id, method, result, params } = JSON.parse(line);
  if (mode === "hang") return;
  if (method === "initialize") return send({ id, result: { protocolVersion: 1, agentCapabilities: {} } });
  if (method === "session/new") return send({ id, result: { sessionId: "s1", configOptions: mode === "model" ? options() : undefined } });
  if (method === "session/set_config_option") {
    if (params.configId === "model_key" && params.value === "fast") modelId = params.value;
    if (params.configId === "effort" && params.value === "high") effort = params.value;
    return send({ id, result: { configOptions: options() } });
  }
  if (method === "session/cancel") return send({ id: promptId, result: { stopReason: "cancelled" } });
  if (method === "session/prompt") {
    promptId = id;
    if (mode === "exit") process.exit(3);
    if (mode === "sensitive") {
      send({ method: "session/update", params: { sessionId: "s1", update: { sessionUpdate: "agent_thought_chunk", content: { type: "text", text: "private scratch text" } } } });
      say("response " + process.env.OPENCODE_API_KEY);
      return send({ id, result: { stopReason: "end_turn" } });
    }
    if (mode === "permission" || mode === "worker") {
      return send({ id: 900, method: "session/request_permission", params: {
        sessionId: "s1",
        toolCall: { toolCallId: "t1", kind: "execute", title: "bash", rawInput: { command: "echo hi" } },
        options: [{ optionId: "persist", name: "Always", kind: "allow_always" }, { optionId: "yes", name: "Allow", kind: "allow_once" }, { optionId: "no", name: "Reject", kind: "reject_once" }],
      } });
    }
    say(mode === "model" ? (effort === "default" ? modelId : modelId + " " + effort) : "pong");
    return send({ id, result: { stopReason: mode === "max_tokens" ? "max_tokens" : "end_turn" } });
  }
  if (id === 900 && result?.outcome.outcome === "selected") {
    if (mode === "worker" && result.outcome.optionId === "yes") writeFileSync("approved.txt", "approved\n");
    say(`selected:${result.outcome.optionId}`);
    send({ id: promptId, result: { stopReason: "end_turn" } });
  }
});
