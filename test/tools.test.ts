import { test, expect } from "vitest";
import { codex, claude, opencode, agy } from "@nexus/adapters";
import { Config, type ToolCall } from "@nexus/protocol";
import { render, workspace } from "@nexus/tui";
import { plain, visibleWidth } from "../packages/tui/src/cells.ts";
import { toolCall, toolTracker, unwrapShell, classifyCommand, summarizeOutput } from "../packages/adapters/src/tools.ts";
import { renderTools, formatPreviewLines, toolState, toolKey, hitTool, toggleTool } from "../packages/tui/src/tools-view.ts";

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
  const view = renderTools(calls.slice(2), 90, toolState(), now).map(plain).join("\n");
  expect(view).toMatch(/× ❯ Bash\s+npm test/);
  expect(view).toContain("exit 1 · 1.2s");
  expect(view).toContain("last");
  expect(view).not.toMatch(/omit|command_execution|file_change|\+0 -0/);
  expect(view).toMatch(/Write\s+a[\s\S]+Edit\s+b\s+\+2 -1[\s\S]+Delete\s+c/);
  const many = toolCall("f","Tool",{ changes: Array.from({length:7},(_,i)=>({kind:"add",path:"file"+i})) },"completed");
  expect(renderTools([many], 80, toolState(), now).map(plain).join("\n")).toContain("file6");
});

test("groups stop at prose, changes, failures and the end of each turn", () => {
  const items = [bash("pwd","hidden"),bash("ls"),bash("git status"), "O‘zbekcha matn", bash("cat"),bash("ls"),
    {...bash("file"),kind:"Edit" as const}, {...bash("bad"),status:"failed" as const}, bash("one"), bash("two")];
  const rows = renderTools(items,80,toolState(),0).map(plain).join("\n");
  expect(rows.match(/Ran 3 commands/g)).toHaveLength(1);
  expect(rows).toMatch(/Ran 3 commands[\s\S]*O‘zbekcha matn[\s\S]*Edit[\s\S]*× ❯ Bash/);
  expect(rows).not.toContain("hidden");
  const view = toolState();
  renderTools(items, 80, view, 0);
  toggleTool(view, view.toolOrder[0]);
  const nested = renderTools(items, 80, view, 0).map(plain).join("\n");
  expect(nested).toContain("hidden");
  expect(nested).toContain("▸ ● ❯ Bash");
  const long = bash("ls", Array(224).fill("data").join("\n"));
  toggleTool(view, "ls");
  expect(renderTools([long],80,view,0).map(plain).join("\n")).toContain("25 more lines truncated");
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
    if (expanded) ui.expandedIds.add("0:ls"); else ui.expandedIds.clear();
    const rows = render(ui,width,32,true).lines.map(plain);
    expect(rows.every((s) => visibleWidth(s) === width)).toBe(true);
    expect(rows.join("\n")).toContain("O‘zbekcha 界");
    expect(rows.join("\n")).toContain("Enter expand");
  }
});

test("two-line previews fit ANSI, emoji and Uzbek text and count only hidden rows", () => {
  const item = toolCall("cmd", "Tool", {command:"/bin/bash -lc 'python - <<EOF\nfirst\nsecond\nthird\nEOF'",aggregated_output:"done"},"completed");
  const preview = formatPreviewLines(item, 25);
  expect(preview.headerTitle).toBe("python - <<EOF");
  expect(preview.previewLines).toEqual(["first","second"]);
  expect(preview.hiddenLineCount).toBe(3);
  const read = { ...bash("src/a\nb", "\n\x1b[31mO‘zbekcha 👩‍💻界界\x1b[0m\n\nsalom\nthird\n"), kind: "Read" as const };
  const result = formatPreviewLines(read, 11);
  expect(result.headerTitle).not.toMatch(/[\r\n]/);
  expect(result.previewLines).toHaveLength(2);
  expect(result.previewLines.every(s => visibleWidth(s) <= 11 && !s.includes("\x1b"))).toBe(true);
  expect(result.hiddenLineCount).toBe(1);
  expect(formatPreviewLines({...read,output:"",lineCount:128},60).previewLines).toEqual([]);
  const edit = { ...bash("a.ts"),kind:"Edit" as const,diff:"diff --git a b\nindex aaa\n--- a\n+++ b\n@@ -1 +1 @@\n-old\n+new\n context\n+another" };
  expect(formatPreviewLines(edit,80)).toMatchObject({previewLines:["-old","+new"],hiddenLineCount:1});
  expect(formatPreviewLines({...bash("bad","earlier\nlast1\n\nlast2\n"),exitCode:2},80)).toMatchObject({previewLines:["last1","last2"],hiddenLineCount:1});
  expect(formatPreviewLines(bash("ls"), 20).hiddenLineCount).toBe(0);
});

test("click and Tab select one item, Ctrl+O explicitly opens and closes all items", () => {
  const view = toolState();
  const list = [bash("one","a\nb\nc"), bash("two","d\ne\nf")];
  const draw = () => {
    view.toolRows = []; view.toolOrder = []; view.allToolIds = [];
    return renderTools(list, 80, view, 0).map(plain).join("\n");
  };
  draw();
  const second = view.toolRows[1];
  expect(hitTool(view.toolRows, second.endRow)).toBe("two");
  expect(hitTool(view.toolRows, second.endRow + 1)).toBeUndefined();
  toolKey(view, {clickRow: second.startRow});
  expect(view.expandedIds).toEqual(new Set(["two"]));
  expect(draw()).toContain("│ f");
  expect(draw()).not.toContain("│ c");
  toolKey(view, {name:"return"});
  toolKey(view, {name:"tab",shift:true});
  toolKey(view, {name:"space"});
  expect(view.expandedIds).toEqual(new Set(["one"]));
  toolKey(view, {name:"o",ctrl:true});
  expect(view.expandedIds.size).toBe(0);
  toolKey(view, {name:"o",ctrl:true});
  expect(view.expandedIds).toEqual(new Set(["one","two"]));
});

test("resizing and scrolling recompute visible, one-based tool ranges", () => {
  const ui = workspace("/project","main","/tmp/cfg",Config.parse({}));
  ui.chat.push({question:"Assalomu alaykum",agent:"codex",pending:false,reply:"done",
    parts:[bash("x", "界".repeat(80)), "a\n".repeat(28),bash("y","a\nb\nc")]});
  for (const [cols,rows] of [[80,24],[160,48],[120,36]]) {
    ui.scroll = 0;
    const all = render(ui,cols,rows,false).lines.slice(-rows);
    for (const range of ui.toolRows) {
      expect(range.startRow).toBeGreaterThanOrEqual(1);
      expect(range.endRow).toBeLessThanOrEqual(rows);
      expect(all[range.startRow - 1]).toContain("Bash");
    }
    expect(hitTool(ui.toolRows, ui.toolRows.at(-1)!.endRow)).toBe("0:y");
    ui.scroll = 500;
    const up = render(ui,cols,rows,false).lines.slice(-rows);
    const first = ui.toolRows[0];
    expect(first.id).toBe("0:x");
    expect(up[first.startRow - 1]).toContain("Bash");
  }
});


test("tool density, live elapsed, thinking blocks, search highlights and diff line numbers", () => {
  const running: ToolCall = { id: "run", kind: "Bash", status: "running", title: "npm test", startedAt: 1000 };
  expect(renderTools([running], 80, toolState(), 3500).map(plain).join("\n")).toContain("2.5s");

  const read = bash("a.ts", "l1\nl2\nl3\nl4\nl5\n");
  const compactView = renderTools([read], 80, toolState(), 0, false, "", 0, "compact").map(plain).join("\n");
  const balancedView = renderTools([read], 80, toolState(), 0, false, "", 0, "balanced").map(plain).join("\n");
  const detailedView = renderTools([read], 80, toolState(), 0, false, "", 0, "detailed").map(plain).join("\n");
  expect(compactView).not.toContain("l1");
  expect(balancedView).toContain("l2");
  expect(detailedView).toContain("l4");

  const two = [bash("one", "a"), bash("two", "b")];
  expect(renderTools(two, 80, toolState(), 0, false, "", 0, "compact").map(plain).join("\n")).toContain("Ran 2 commands");
  expect(renderTools(two, 80, toolState(), 0, false, "", 0, "balanced").map(plain).join("\n")).not.toContain("Ran 2 commands");

  const search = toolCall("s", "Search", { pattern: "needle", path: "src", output: "src/a.ts:1:needle here\nsrc/b.ts:2:needle there" }, "completed");
  // Collapsed it is one count line; opened, the matches are highlighted.
  expect(renderTools([search], 90, toolState(), 0).map(plain).join("\n")).toContain("└ Found 2 matches in 2 files");
  const searchView = toolState();
  searchView.expandedIds.add("s");
  const painted = renderTools([search], 90, searchView, 0).join("\n");
  expect(painted).toContain("needle");
  expect(painted).toContain("\x1b[48;2;");

  const diffEdit = { ...bash("a.ts"), kind: "Edit" as const,
    diff: "diff --git a/a.ts b/a.ts\nindex 1..2 100644\n--- a/a.ts\n+++ b/a.ts\n@@ -1,2 +1,2 @@\n-old\n+new\n context" };
  const expanded = toolState();
  expanded.expandedIds.add("a.ts");
  const diffOut = renderTools([diffEdit], 90, expanded, 0).map(plain).join("\n");
  expect(diffOut).toContain("@@ -1,2 +1,2 @@");
  expect(diffOut).toContain("1 - old");
  expect(diffOut).toContain("1 + new");

  const thinking: ToolCall | { type: "thinking"; text: string; startedAt: number; endedAt?: number } =
    { type: "thinking", text: "", startedAt: 1000, endedAt: 2400 };
  const hidden = toolState();
  const result = renderTools(["hello", thinking, "answer"], 80, hidden, 3000, false, "", 0, "balanced", true).map(plain).join("\n");
  expect(result).not.toContain("Thinking");
  expect(result).toContain("answer");
  expect(hidden.toolOrder).toEqual([]);
  const folded = renderTools(["hello", thinking], 80, toolState(), 3000).map(plain).join("\n");
  expect(folded).toMatch(/◇ Thinking\s+1\.4s\s+reasoning hidden/);
  const view = toolState();
  view.expandedIds.add("thinking:1");
  const opened = renderTools(["hello", thinking], 80, view, 3000).map(plain).join("\n");
  expect(opened).toContain("provider keeps model reasoning private");
  const active = { type: "thinking" as const, text: "safe summary", startedAt: 1000 };
  expect(renderTools([active], 80, toolState(), 2200).map(plain).join("\n")).toContain("safe summary");
});

test("only shell runs group, and reads, searches and one-line results show one summary line", () => {
  const shell = (id: string, command: string, output = "") => toolCall(id, "Bash", { command, output }, "completed");
  const view = (calls: ToolCall[]) => renderTools(calls, 100, toolState(), 0).map(plain).join("\n");
  const own = [
    toolCall("s", "Search", { pattern: "video", path: "src/", output: "a.ts:1:video\nb.ts:2:video" }, "completed"),
    toolCall("r", "Read", { file_path: "package.json", output: "{\n}\n" }, "completed"),
    toolCall("q", "Read", { file_path: "tsconfig.json", output: "{}" }, "completed"),
  ];
  expect(view(own)).not.toContain("Ran 3 commands");
  expect(view(own)).toContain("└ Found 2 matches in 2 files");
  expect(view(own)).toContain("└ 2 lines");

  const group = view([shell("1", "ls -la src/"), shell("2", "git status --short"), shell("3", "cat tsconfig.json", "{}")]);
  expect(group).toContain("Ran 3 commands  (ctrl+o to expand)");
  expect(group).toContain("├─ ✓ ls -la src/");
  expect(group).toContain("└─ ✓ cat tsconfig.json");
  const many = view(Array.from({ length: 9 }, (_, i) => shell("m" + i, "echo " + i)));
  expect(many).toContain("└─ … +5 more");

  expect(view([{ ...shell("v", "codex --version", "codex-cli 0.172.0"), durationMs: 100 }])).toContain("└ codex-cli 0.172.0 · 0.1s");
  expect(view([{ ...shell("t", "npm test", "Tests  18 passed (18)"), durationMs: 2400 }])).toContain("└ ✓ 18 passed · 2.4s");
});
