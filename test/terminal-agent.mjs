// Isolated CLI fixtures for scripts/smoke-terminal.py --swarm. No API or account access.
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { createInterface } from "node:readline";
import { setTimeout as delay } from "node:timers/promises";
import { strict as assert } from "node:assert";

const [cli, ...args] = process.argv.slice(2);
const home = process.env.HOME;
assert(existsSync(join(home, "isolated-smoke-test")));
const emit = (value) => console.log(JSON.stringify(value));
const file = (path, contents) => {
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, contents + "\n");
};
const input = () => readFileSync(0, "utf8");
const plan = { tasks: [
  { id: "t1-contracts", role: "database", title: "Auth types and session schema", prompt: "Define login fields and the session contract.", paths: ["src/types/**"], dependsOn: [] },
  { id: "t2-backend", role: "backend", title: "Login API endpoints", prompt: "Implement login and logout routes.", paths: ["src/api/auth/**"], dependsOn: ["t1-contracts"] },
  { id: "t3-frontend", role: "frontend", title: "Login and registration UI", prompt: "Build the login form.", paths: ["src/ui/auth/**"], dependsOn: ["t1-contracts"] },
  { id: "t4-tests", role: "tester", title: "Integration and unit tests", prompt: "Check the client against the API.", paths: ["tests/auth/**"], dependsOn: ["t2-backend", "t3-frontend"] },
] };
async function waitForOtherWorker(marker) {
  file(join(home, cli + ".ready"), "");
  for (let n = 0; n < 900; n++) {
    if (existsSync(join(home, marker))) return;
    await delay(50);
  }
  throw Error("Timed out waiting for " + marker);
}
const done = (text) => emit({ type: "result", result: text, subtype: "success", usage: { input_tokens: 3645, output_tokens: 884 }, total_cost_usd: .024 });
const rpc = (message) => emit({ jsonrpc: "2.0", ...message });

if (args[0] === "--version") console.log({ claude: "2.1.358", codex: "0.180.0", agy: "1.6.6", opencode: "2.7.0" }[cli]);
else if (["auth", "login"].includes(args[0])) console.log("Example integration   stored");
else if (args.includes("--input-format")) emit({ type: "control_response", response: { response: JSON.parse(readFileSync(join(home, "models.json"), "utf8")) } });
else if (args[0] === "debug") emit({ models: ["gpt-5.3-codex", "gpt-5.4"].map((slug) => ({ slug,
  supported_reasoning_levels: ["low", "medium", "high", "xhigh"].map((effort) => ({ effort })) })) });
else if (args[0] === "api") emit({ data: [{ providerID: "opencode", id: "example", variants: [] }] });
else if (args[0] === "models") console.log("gemini-3-pro\ngemini-3-flash");
else if (cli === "claude" && existsSync(join(home, "chat-mode"))) {
  assert(!args.includes("--json-schema"));
  const prompt = input();
  assert.match(readFileSync("README.md", "utf8"), /unfinished edit/);
  if (prompt.includes("User:\nPlan the login")) {
    assert.match(prompt, /Plan mode is on/);
    assert.equal(args[args.indexOf("--tools") + 1], "Read,Glob,Grep");
    done("Step one: add the route\nNEXUS_PLAN_READY");
  } else if (prompt.includes("User:\nProceed with the plan above.")) {
    assert.match(prompt, /Step one/);
    assert.equal(args[args.indexOf("--permission-mode") + 1], "acceptEdits");
    done("Route added");
  } else if (prompt.endsWith("Follow up")) {
    assert.match(prompt, /First response/);
    file("new.txt", "edited in chat");
    done(["Transcript start", ...Array.from({length: 54}, (_, i) => "Line " + i), "Followup complete"].join("\n"));
  } else {
    const block = (type, data) => emit({type, message: {content: [data]}});
    for (const [i, command] of ["ls src", "git status --short", "cat README.md"].entries()) {
      block("assistant", {type:"tool_use",name:"Bash",id:"cmd"+i,input:{command}});
      block("user", {type:"tool_result",tool_use_id:"cmd"+i,content:"preview "+i+"\nsecond\nexpanded-only-"+i});
    }
    done("First response");
  }
}
else if (cli === "claude" && args.includes("--json-schema")) {
  const prompt = input();
  assert.match(prompt, /SHARED MEMORY/);
  if (prompt.includes("Include the logout route")) {
    plan.tasks[1].title = "Login and logout endpoints";
    file(join(home, "revised"), "ok");
  }
  emit({ type: "rate_limit_event", rate_limit_info: { unifiedWindows: {
    five_hour: { utilization: .61, resetsAt: Math.floor(Date.now() / 1000) + 3350 },
    seven_day: { utilization: .33, resetsAt: Math.floor(Date.now() / 1000) + 216000 },
  } } });
  done(JSON.stringify(plan));
} else if (cli === "claude") {
  assert.match(input(), /Define login fields/);
  file("src/types/session.mjs", 'export const fields = ["email", "password"];');
  done("src/types/session.mjs — shared email and password fields. Contract ready.");
} else if (cli === "codex") {
  assert.match(input(), /Contract ready/);
  const say = (text) => emit({ type: "item.completed", item: { type: "agent_message", text } });
  say("Reading the shared session contract.");
  emit({ type: "item.completed", item: { type: "command_execution" } });
  say("Using the same field names as the login form.");
  file("src/api/auth/routes.mjs", [
    'import { fields } from "../../types/session.mjs";', "",
    'export const routes = ["/login", "/logout"];', "",
    "export function hasRequiredFields(body) {",
    '  return fields.every((key) => typeof body[key] === "string" && body[key].length > 0);', "}",
  ].join("\n"));
  emit({ type: "item.updated", item: { type: "todo_list", items: ["Read types", "Match form", "Add routes", "Check logout"].map((text, i) => ({ text, completed: i < 3 })) } });
  say("Writing src/api/auth/routes.mjs and checking the logout route.");
  execFileSync("nexus", ["memory", "add", "The API accepts email and password at /login."], { stdio: "pipe" });
  await waitForOtherWorker("continue");
  say("src/api/auth/routes.mjs — login and logout routes with input validation.");
  emit({ type: "turn.completed", usage: { input_tokens: 3210, output_tokens: 942 } });
} else if (cli === "agy") {
  assert.match(args[1], /Contract ready/);
  await waitForOtherWorker("codex.ready");
  assert.match(execFileSync("nexus", ["memory"], { encoding: "utf8" }), /The API accepts email and password/);
  file("src/ui/auth/login.html", '<form action="/login" method="post">\n  <input type="email" name="email" required>\n  <input type="password" name="password" required>\n  <button>Sign in</button>\n</form>');
  emit({ event: "step_update", step_update: { step_type: "agent_response", text_delta: "Connecting the login form to the shared API." } });
  await waitForOtherWorker("continue");
  emit({ event: "result", result: { status: "SUCCESS", response: "src/ui/auth/login.html — email and password form for the new login route.",
    usage: { input_tokens: 2714, output_tokens: 1092, cost_usd: .011 } } });
} else if (cli === "opencode" && args[0] === "acp") {
  let promptId;
  for await (const line of createInterface({ input: process.stdin })) {
    const { id, method, params, result } = JSON.parse(line);
    if (method === "initialize") rpc({ id, result: { protocolVersion: 1, agentCapabilities: {} } });
    if (method === "session/new") rpc({ id, result: { sessionId: "qa" } });
    if (method === "session/prompt") {
      promptId = id;
      assert.match(JSON.stringify(params), /routes.mjs/);
      assert.match(JSON.stringify(params), /login.html/);
      file("tests/auth/routes.test.mjs", [
        'import { test } from "node:test";', 'import assert from "node:assert/strict";', 'import { readFileSync } from "node:fs";',
        'import { routes, hasRequiredFields } from "../../src/api/auth/routes.mjs";',
        'const form = readFileSync("src/ui/auth/login.html", "utf8");',
        'test("endpoints", () => assert.deepEqual(routes, ["/login", "/logout"]));',
        'test("form", () => assert.ok(form.includes(routes[0])));',
        'test("required fields", () => assert.equal(hasRequiredFields({}), false));',
        'test("complete", () => assert.ok(hasRequiredFields({ email: "example", password: "example" })));',
      ].join("\n"));
      rpc({ id: 444, method: "session/request_permission", params: { sessionId: "qa",
        toolCall: { toolCallId: "test", title: "bash", kind: "execute", rawInput: { command: "node --test tests/auth/routes.test.mjs" } },
        options: [{ optionId: "yes", name: "Allow once", kind: "allow_once" }, { optionId: "no", name: "Reject", kind: "reject_once" }] } });
    }
    if (id === 444) {
      assert.equal(result.outcome.optionId, "yes");
      execFileSync(process.execPath, ["--test", "tests/auth/routes.test.mjs"]);
      rpc({ method: "session/update", params: { sessionId: "qa", update: { sessionUpdate: "agent_message_chunk",
        content: { type: "text", text: "tests/auth/routes.test.mjs — four tests passed across the API and login form." } } } });
      rpc({ id: promptId, result: { stopReason: "end_turn", usage: { totalTokens: 1891, inputTokens: 1460, outputTokens: 431 } } });
    }
  }
} else throw new Error("Unexpected test CLI invocation: " + cli);
