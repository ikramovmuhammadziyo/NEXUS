import { test, expect } from "vitest";
import { codex, claude, opencode, agy } from "@nexus/adapters";
import { Config, type ToolCall } from "@nexus/protocol";
import { render, workspace } from "@nexus/tui";
import { plain, visibleWidth } from "../packages/tui/src/cells.ts";
import { toolCall, toolTracker, unwrapShell, classifyCommand, summarizeOutput } from "../packages/adapters/src/tools.ts";
import { renderTools } from "../packages/tui/src/tools-view.ts";

test("shell parsing respects quotes and refuses compound reads", () => {
  for (const shell of ["bash", "/bin/bash", "/bin/zsh", "sh"]) for (const flag of ["-lc", "-c"]) {
    expect(unwrapShell(shell + " " + flag + " 'cat \"two files\"'")).toBe('cat "two files"');
    expect(unwrapShell(shell + " " + flag + ' "rg \\"a|b\\" src/"')).toBe('rg "a|b" src/');
  }
  expect(unwrapShell("git status")).toBe("git status");
  expect(classifyCommand('rg -n "video|provider|ai" src/ | head -5')).toEqual({kind:"Search",title:'"video|provider|ai" in src/'});
  for (const command of ["grep -ri hello src", "git grep hi", "fd app", "find src -name '*.ts'", "ag x"]) expect(classifyCommand(command).kind).toBe("Search");
  for (const command of ["cat a", "sed -n '3,12p' a", "tail -n 30 a", "head -5 a", "nl -ba a", "bat -n a"])
    expect(classifyCommand(command)).toEqual({ kind: "Read", title: "a" });
  for (const command of ["ls","npm test","cat a && npm test","rg hello || true","cat a; cat b","rg hi | sort","cat a | head"])
    expect(classifyCommand(command).kind).toBe("Bash");
});

const bash = (title: string, output = "", durationMs?: number): ToolCall => ({ id: title, title, kind: "Bash", status: "completed", output, durationMs });
test("summaries use only actual results and timings", () => {
  expect(summarizeOutput({ ...bash("x"), status: "running" })).toBe("running…");
  expect(summarizeOutput({ ...bash("x","a\nb\n"), kind:"Read" })).toBe("2 lines");
  expect(summarizeOutput({ ...bash("rg","a:1:hi\nb:2:hi\na:3:hi"), kind:"Search" })).toBe("Found 3 matches in 2 files");
  expect(summarizeOutput({ ...bash("rg","14 matches\n4 files contained matches"), kind:"Search" })).toBe("Found 14 matches in 4 files");
  expect(summarizeOutput(bash("codex --version","codex-cli 0.172.0",96))).toBe("codex-cli 0.172.0 · 0.1s");
  expect(summarizeOutput(bash("ls"))).toBe("");
  expect(summarizeOutput(bash("ls","",1240))).toBe("1.2s");
  for (const cmd of ["npm test","pnpm test","vitest","pytest","cargo test","go test"])
    expect(summarizeOutput(bash(cmd,"18 passed\n",2400))).toBe("✓ 18 passed · 2.4s");
  expect(summarizeOutput({...bash("npm test","failed",1200),exitCode:1})).toBe("exit 1 · 1.2s");
});

const ndjson = [
  '{"type":"item.started","item":{"id":"t1","type":"command_execution","command":"sh -c \u0027npm test\u0027","status":"in_progress"}}',
  '{"type":"item.updated","item":{"id":"t1","type":"command_execution","aggregated_output":"working"}}',
  '{"type":"item.completed","item":{"id":"t1","type":"command_execution","status":"failed","exit_code":1,"aggregated_output":"omit\\nfirst\\nsecond\\n\\nlast"}}',
  '{"type":"item.completed","item":{"id":"f","type":"file_change","changes":[{"path":"a","kind":"add"},{"path":"b","kind":"update","diff":"--- a\\n+++ b\\n+line\\n+line2\\n-old"},{"path":"c","kind":"delete"}]}}',
];
test("Codex updates retain the command, failure tail, elapsed time and real file stats", () => {
  let now = 10;
  const track = toolTracker(() => now);
  const calls = ndjson.map((line) => {
    const event = codex.parse(JSON.parse(line))[0];
    if (event.type !== "tool") throw Error("missing tool");
    const call = track(event.call!);
    now += 600;
    return call;
  });
  expect(calls[0]).toMatchObject({ id:"t1",status:"running",title:"npm test" });
  expect(calls[1].title).toBe("npm test");
  expect(calls[2]).toMatchObject({status:"failed",exitCode:1,durationMs:1200});
  const view = renderTools(calls.slice(2), 90, false, now).map(plain).join("\n");
  expect(view).toContain("× Bash   npm test");
  expect(view).toContain("exit 1 · 1.2s");
  expect(view).toContain("last");
  expect(view).not.toMatch(/omit|command_execution|file_change|\+0 -0/);
  expect(view).toMatch(/Write\s+a[\s\S]+Edit\s+b\s+\+2 -1[\s\S]+Delete\s+c/);
  const many = toolCall("f","Tool",{ changes: Array.from({length:7},(_,i)=>({kind:"add",path:"file"+i})) },"completed");
  expect(renderTools([many], 80, false, now).map(plain).join("\n")).toContain("+2 more files");
});

test("groups stop at prose, changes, failures and the end of each turn", () => {
  const items = [bash("pwd","hidden"),bash("ls"),bash("git status"), "O‘zbekcha matn", bash("cat"),bash("ls"),
    {...bash("file"),kind:"Edit" as const}, {...bash("bad"),status:"failed" as const}, bash("one"), bash("two")];
  const rows = renderTools(items,80,false,0).map(plain).join("\n");
  expect(rows.match(/Ran 3 commands/g)).toHaveLength(1);
  expect(rows).toMatch(/├─ ✓ pwd[\s\S]*└─ ✓ git status[\s\S]*O‘zbekcha matn[\s\S]*Edit[\s\S]*× Bash/);
  expect(rows).not.toContain("hidden");
  expect(renderTools(items,80,true,0).map(plain).join("\n")).toContain("hidden");
  const long = bash("ls", Array(74).fill("data").join("\n"));
  expect(renderTools([long],80,true,0).map(plain).at(-1)).toContain("24 lines omitted");
});

test("different agent streams retain native IDs", () => {
  expect(claude.parse({ type:"assistant",message:{ content:[{type:"tool_use",name:"Read",id:"c",input:{file_path:"README.md"}}] } })[0])
    .toMatchObject({call:{id:"c",kind:"Read",title:"README.md"}});
  expect(opencode.parse({ type:"tool_use",part:{callID:"op",tool:"bash",state:{input:{command:"ls"},output:"abc"}} })[0])
    .toMatchObject({call:{id:"op",kind:"Bash",output:"abc"}});
  expect(agy.parse({event:"step_update",step_update:{step_type:"tool",id:"a",state:"DONE",tool_info:{name:"Read",input:{path:"a"}}}})[0])
    .toMatchObject({call:{id:"a",title:"a",status:"completed"}});
});

test("real chat frames have a right aligned hint, unicode prose and bounded expanded output", () => {
  const ui = workspace("/demo","main","/tmp/config.json",Config.parse({}));
  ui.chat.push({agent:"codex",question:"hi",reply:"",pending:true,parts:["O‘zbekcha 界",bash("ls","a\nb\nc")]});
  for (const width of [64,80,120,160]) for (const expanded of [false,true]) {
    ui.showToolOutput = expanded;
    const rows = render(ui,width,32,true).lines.map(plain);
    expect(rows.every((s) => visibleWidth(s) === width)).toBe(true);
    expect(rows.join("\n")).toContain("O‘zbekcha 界");
    expect(rows.join("\n")).toContain("ctrl+o " + (expanded ? "collapse" : "expand") + " tool output");
  }
});
