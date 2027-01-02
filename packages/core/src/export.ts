import { mkdirSync, writeFileSync } from "node:fs";
import { basename, join } from "node:path";
import type { RunRecord, TaskRecord } from "@nexus/protocol";
import type { ChatMessage, Store } from "@nexus/storage";
import { who } from "./handover.ts";

const when = (ms?: number) => ms ? new Date(ms).toLocaleString("sv-SE") : "—";
const took = (ms: number) => ms < 60_000 ? `${Math.max(0, ms / 1000).toFixed(1)}s` : `${Math.floor(ms / 60_000)}m ${Math.floor(ms / 1000) % 60}s`;
const time = (t: TaskRecord) => t.startedAt ? took(t.updatedAt - t.startedAt) : "—";
const count = (n: number) => n.toLocaleString("en-US");
const cost = (n?: number) => n === undefined ? "—" : "$" + n.toFixed(4);
const sum = (files: TaskRecord["files"], key: "added" | "removed") => files.reduce((n, f) => n + f[key], 0);

/** Everything the report says, gathered once for both formats. */
export function reportData(store: Store, run: RunRecord) {
  const permissions = store.permissionRequests(run.runId);
  const transfers = store.events(run.runId, "handover");
  const usage = store.runUsage(run.runId);
  const tasks = run.tasks.map((t) => ({
    ...t, agent: who(t), summary: store.handoff(run.runId, t.id) ?? "",
    permissions: permissions.filter((p) => p.taskId === t.id),
    handovers: transfers.filter((e) => e.taskId === t.id).map((e) => `${who(e.data.from)} → ${who(e.data.to)}`),
  }));
  // The final worker owns the diff. Earlier attempts still own their reported usage.
  const participants = tasks.flatMap((task) => {
    const sources = transfers.filter((e) => e.taskId === task.id).map((e) => e.data.from);
    const attempts = [task, ...sources];
    const rows = usage.filter((u) => u.taskId === task.id).map((u) => {
      const matched = attempts.find((r) => r.cli === u.cli && (r.model ?? null) === u.model);
      return { ...u, agent: who(matched ?? { cli: u.cli, model: u.model ?? undefined }) };
    });
    return [...new Set([...attempts.map(who), ...rows.map((r) => r.agent)])].map((agent) => ({
      agent, task, metered: rows.filter((r) => r.agent === agent),
    }));
  });
  const agents = [...new Set(participants.map((p) => p.agent))].map((agent) => {
    const involved = participants.filter((p) => p.agent === agent);
    const mine = involved.filter((p) => p.task.agent === agent).map((p) => p.task);
    const metered = involved.flatMap((p) => p.metered);
    const files = mine.flatMap((t) => t.files);
    const costs = metered.flatMap((t) => t.cost == null ? [] : [t.cost]);
    return {
      agent, tasks: involved.length, done: mine.filter((t) => t.status === "DONE").length,
      files: new Set(files.map((f) => f.path)).size, added: sum(files, "added"), removed: sum(files, "removed"),
      input: metered.reduce((n, t) => n + t.input, 0), output: metered.reduce((n, t) => n + t.output, 0),
      partial: !!costs.length && metered.some((t) => t.partial),
      cost: costs.length ? costs.reduce((a, b) => a + b, 0) : undefined,
    };
  });
  const notes = store.runMemory(run);
  const facts: Array<[string, string]> = [
    ["Run", run.runId], ["Project", run.root], ["Base branch", run.base], ["Planner", who(run.config.planner)], ["Status", run.status], ["Started", when(run.createdAt)],
    ["Finished", when(run.finishedAt)], ["Tests", run.tests + (run.testSummary ? ` (${run.testSummary})` : "")],
  ];
  return { tasks, agents, notes, facts };
}

const agentHead = ["Agent", "Tasks done", "Files", "Lines", "Tokens in / out", "Cost"];
const agentRow = (a: ReturnType<typeof reportData>["agents"][number]) =>
  [a.agent, `${a.done}/${a.tasks}`, String(a.files), `+${a.added} −${a.removed}`, `${count(a.input)} / ${count(a.output)}`, cost(a.cost) + (a.partial ? " (partial)" : "")];

export function markdownReport(store: Store, run: RunRecord) {
  const { tasks, agents, notes, facts } = reportData(store, run);
  const cell = (s: string) => s.replace(/[\r\n]+/g, " ").replaceAll("|", "\\|");
  return [
    `# NEXUS run report`, "", `**Goal:** ${cell(run.goal)}`, "", ...facts.map(([k, v]) => `- **${k}:** ${cell(v)}`),
    "", "## Who did what", "", `| ${agentHead.join(" | ")} |`, `|${agentHead.map(() => "---").join("|")}|`,
    ...agents.map((a) => `| ${agentRow(a).map(cell).join(" | ")} |`),
    "", "## Tasks",
    ...tasks.flatMap((t) => [
      "", `### ${t.id} — ${cell(t.title)}`, "",
      `${t.role} · **${t.agent}** · ${t.status} · ${time(t)}${t.dependsOn.length ? " · after " + t.dependsOn.join(", ") : ""}`,
      ...t.handovers.map((h) => `\n> Limit hand-over: ${h}`),
      ...(t.detail ? ["", `> ${cell(t.detail)}`] : []),
      ...(t.files.length ? ["", ...t.files.map((f) => `- \`${f.path}\` +${f.added} −${f.removed}${f.note ? " — " + cell(f.note) : ""}`)] : []),
      ...(t.summary ? ["", cell(t.summary)] : []),
      ...(t.permissions.length ? ["", ...t.permissions.map((p) => `- permission ${p.decision}: \`${cell(p.commandOrPath)}\``)] : []),
    ]),
    "", "## Shared memory", "", ...notes.map((m) => `- ${when(m.tsMs)} **${m.author}** (${m.taskId}): ${cell(m.content)}`), "",
  ].join("\n");
}

const escape = (s: string) => s.replace(/[&<>"']/g, (c) => `&#${c.charCodeAt(0)};`);
const HUES: Record<string, number> = { claude: 18, codex: 150, opencode: 265, qwen: 210, agy: 45, kimi: 330, user: 90, nexus: 190 };
const badge = (agent: string) => `<span class="agent" style="--h:${HUES[agent.split(" ")[0]] ?? 0}">${escape(agent)}</span>`;

export function htmlReport(store: Store, run: RunRecord) {
  const { tasks, agents, notes, facts } = reportData(store, run);
  const row = (cells: string[], tag = "td") => `<tr>${cells.map((c) => `<${tag}>${c}</${tag}>`).join("")}</tr>`;
  return reportPage("report " + run.runId, `<h1>${escape(run.goal)}</h1><div class="muted">NEXUS run report · ${escape(basename(run.root))}</div>
<h2>Run</h2><div class="card"><dl>${facts.map(([k, v]) => `<dt>${escape(k)}</dt><dd>${escape(v)}</dd>`).join("")}</dl></div>
<h2>Who did what</h2><div class="card"><table>${row(agentHead, "th")}${agents.map((a) => {
    const [agent, ...rest] = agentRow(a);
    return row([badge(agent), ...rest.map(escape)]);
  }).join("")}</table></div>
<h2>Tasks</h2>
${tasks.map((t) => `<div class="card"><h3>${escape(t.id)} — ${escape(t.title)}</h3>
<div>${badge(t.agent)} <span class="muted">${escape(t.role)} · ${escape(time(t))}${t.dependsOn.length ? " · after " + escape(t.dependsOn.join(", ")) : ""}</span> <b class="${t.status}">${t.status}</b></div>
${t.handovers.map((h) => `<div class="over">Limit hand-over: ${escape(h)}</div>`).join("")}
${t.detail ? `<div class="over">${escape(t.detail)}</div>` : ""}
${t.files.length ? `<ul>${t.files.map((f) => `<li><code>${escape(f.path)}</code> <span class="muted">+${f.added} −${f.removed}</span>${f.note ? " — " + escape(f.note) : ""}</li>`).join("")}</ul>` : ""}
${t.summary ? `<p>${escape(t.summary)}</p>` : ""}
${t.permissions.length ? `<ul>${t.permissions.map((p) => `<li class="muted">permission ${escape(p.decision)}: <code>${escape(p.commandOrPath)}</code></li>`).join("")}</ul>` : ""}
</div>`).join("\n")}
<h2>Shared memory</h2><div class="card"><table>${row(["When", "Who", "Note"], "th")}${notes.map((m) =>
    row([`<span class="muted">${escape(when(m.tsMs))}</span>`, badge(m.author), escape(m.content)])).join("")}</table></div>
`);
}

function reportPage(title: string, content: string) {
  return `<!doctype html>
<html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<title>NEXUS ${escape(title)}</title>
<meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src 'unsafe-inline'; base-uri 'none'; form-action 'none'">
<style>
:root{color-scheme:light dark;--bg:#f7f8fa;--card:#fff;--ink:#1c2029;--muted:#667085;--line:#e4e7ec;--good:#067647;--bad:#b42318}
@media (prefers-color-scheme:dark){:root{--bg:#0f1117;--card:#171a22;--ink:#e6e8ee;--muted:#98a2b3;--line:#2a2f3a;--good:#47cd89;--bad:#f97066}}
body{margin:0 auto;max-width:960px;padding:32px 20px 64px;background:var(--bg);color:var(--ink);font:15px/1.55 system-ui,sans-serif}
h1{margin:0 0 4px;font-size:24px}h2{margin:32px 0 12px;font-size:18px}h3{margin:0 0 6px;font-size:16px}
.muted{color:var(--muted)}.card{background:var(--card);border:1px solid var(--line);border-radius:12px;padding:16px 18px;margin:0 0 12px;overflow-x:auto}
dl{display:grid;grid-template-columns:max-content 1fr;gap:2px 16px;margin:0}dt{color:var(--muted)}dd{margin:0;overflow-wrap:anywhere}
table{border-collapse:collapse;width:100%}th,td{text-align:left;padding:6px 10px 6px 0;border-bottom:1px solid var(--line);vertical-align:top}
.agent{display:inline-block;border-radius:999px;padding:1px 10px;font-size:13px;font-weight:600;background:hsl(var(--h) 70% 50%/.16);border:1px solid hsl(var(--h) 70% 50%/.5)}
.DONE{color:var(--good)}.FAILED,.CANCELLED{color:var(--bad)}code{font-size:13px;overflow-wrap:anywhere}ul{margin:8px 0;padding-left:20px}
.over{border-left:3px solid #dc8a1f;padding-left:10px;margin:8px 0}
.conversation{max-width:780px;margin:auto;overflow-wrap:anywhere}
.conversation header{padding:12px 0 22px;border-bottom:1px solid var(--line)}
.exchange{padding:22px 0;border-bottom:1px solid var(--line)}
.conversation a{color:var(--muted);text-decoration:none}
.conversation a:hover{text-decoration:underline}
.message pre{background:var(--card);border-left:3px solid var(--line);padding:12px;white-space:pre-wrap}
.exchange h2{font-size:16px;margin:0 0 12px}
.message{white-space:pre-wrap;tab-size:4;margin:8px 0 16px}
@media print{body{background:white;color:black;padding:0}.muted{color:#444}.exchange h2{break-after:avoid}.exchange{break-inside:auto}}
</style></head><body>
${content}</body></html>
`;
}

// Only fenced code gains markup. All user and model text stays inert, including raw HTML.
function messageHtml(text: string) {
  const block = /^`{3}[^\n]*\n([\s\S]*?)^`{3}[ \t]*$/gm;
  let offset = 0, html = "";
  for (const match of text.matchAll(block)) {
    html += escape(text.slice(offset, match.index)) + "<pre><code>" + escape(match[1]) + "</code></pre>";
    offset = match.index + match[0].length;
  }
  return '<div class="message">' + html + escape(text.slice(offset)) + "</div>";
}

export function chatHtml(turns: ChatMessage[]) {
  const reported = turns.flatMap(turn => turn.usage ? [turn.usage] : []);
  const tokens = reported.reduce((total, usage) => total + usage.inputTokens + usage.outputTokens, 0);
  const usage = reported.length ? " · " + count(tokens) + " input + output tokens (" + reported.length + "/" + turns.length + " turns reported)" : "";
  const entries = turns.map((turn, i) => {
    const info = [turn.model, turn.effort, turn.durationMs === undefined ? undefined : took(turn.durationMs)]
      .filter((value): value is string => !!value).map(escape).join(" · ");
    return `<article class="exchange" id="turn-${i + 1}">
<h2><a class="muted" href="#turn-${i + 1}">#${i + 1}</a> · You</h2>
${messageHtml(turn.question)}
${badge(turn.agent)} <span class="muted">${info}</span> ${turn.failed ? '<b class="FAILED">Failed</b>' : ""}
${messageHtml(turn.reply)}</article>`;
  });
  return reportPage("chat", `<main class="conversation"><header><h1>NEXUS · Conversation</h1>
<div class="muted">${turns.length} ${turns.length === 1 ? "turn" : "turns"}${usage}</div></header>
${entries.join("\n")}</main>`);
}

/** Written outside the repository: an untracked report would block the next run. */
export function exportRun(store: Store, run: RunRecord, dataDir: string) {
  const dir = join(dataDir, "exports");
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  const base = join(dir, `${basename(run.root).replace(/[^\w.-]+/g, "-")}-${run.runId}`);
  const paths = { html: base + ".html", markdown: base + ".md" };
  writeFileSync(paths.html, htmlReport(store, run), { mode: 0o600 });
  writeFileSync(paths.markdown, markdownReport(store, run), { mode: 0o600 });
  return paths;
}
