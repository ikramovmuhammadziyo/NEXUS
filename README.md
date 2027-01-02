<div align="center">

# NEXUS CLI

**One goal. Many AI agents. Working in parallel.**

[![Discord](https://img.shields.io/badge/discord-community-5865F2?style=for-the-badge&logo=discord&logoColor=white)](https://discord.gg/NNCSsbnHX)
[![Telegram](https://img.shields.io/badge/telegram-community-26A5E4?style=for-the-badge&logo=telegram&logoColor=white)](https://t.me/NexusCLI)
[![npm](https://img.shields.io/npm/v/nexus-cli-agent?style=for-the-badge&logo=npm&color=CB3837)](https://www.npmjs.com/package/nexus-cli-agent)
[![npm downloads](https://img.shields.io/npm/dm/nexus-cli-agent?style=for-the-badge&logo=npm&color=CB3837)](https://www.npmjs.com/package/nexus-cli-agent)
[![Sponsor](https://img.shields.io/badge/sponsor-GitHub%20Sponsors-EA4AAA?style=for-the-badge&logo=github&logoColor=white)](https://github.com/sponsors/ikramovmuhammadziyo)
[![License: MIT OR Apache-2.0](https://img.shields.io/badge/license-MIT%20OR%20Apache--2.0-3DA639?style=for-the-badge&logo=opensourceinitiative&logoColor=white)](#license)

</div>

A local terminal application that splits a single goal into tasks and runs them in parallel across `claude`, `codex`, `agy`, `opencode`, `qwen`, and `kimi` agents. Every task runs in its own git worktree; results are merged into the main branch only after they have been reviewed.

![Plan](docs/screenshots/plan.png)

## Desktop chat

After [building the native app](apps/README.md), launch it with `npm run desktop`. Choose a trusted project to ask a question in plan mode. The native macOS and Windows apps have a searchable sidebar of that project's conversations, separate message turns, planner/model display and an embedded HTML **Reports** view. Desktop and terminal share the same local session database, so a conversation opened in the app can be continued with `/resume`.

## Installation

Requires Node.js 22.19+ and Git, plus at least one agent CLI.

```bash
npm install -g nexus-cli-agent
```

Or from source:

```bash
git clone https://github.com/ikramovmuhammadziyo/NEXUS.git
cd NEXUS
npm install
npm link          # makes the `nexus` command work from this folder
```

## Usage

Inside your project folder:

```bash
nexus                      # terminal window (first run discovers agents)
nexus goal "..."           # run without the UI (--yes, --no-merge, --json)
nexus doctor               # check Git, agents, and the local server
nexus status | logs <id> | usage | merge | retry
nexus attach               # reattach to a swarm running in the background
```

Type a message and press Enter to talk to the agent selected under Planner in `/model`. It works directly in your current folder, including uncommitted changes. Follow-up messages include recent conversation and project memory. Use PgUp/PgDn to scroll, Ctrl+C to interrupt, `/chat` to return and `/clear` to clear the conversation.

Use `/goal` explicitly for parallel work in isolated Git branches. Commit or stash your edits before starting that workflow. Type `/` to browse commands and `/help` for shortcuts.

Chat turns show a folded **Thinking** block when the agent reasons (providers that keep thoughts private show a private marker instead of leaking them), the model and effort, elapsed time, token counts and reported cost under each answer. Markdown renders headings, lists, quotes, links, tables and language-labelled code blocks. `@file` mentions appear as context chips above the prompt, queued follow-ups are listed above the footer, `Ctrl+R` searches prompt history, and `↑/↓` moves through a multi-line prompt. The status line shows the git branch (with `*` when dirty), context usage (`ctx 12k/200k 6%`), and supports `model`, `cost`, `context` and `branch` segments via `/statusline`.

Tool calls start collapsed and show a kind icon, status colour and live elapsed time while running. A read shows its line count and a search its match count. Consecutive shell commands are listed under one "Ran N commands" heading. Preview lines depend on **Tool call density** in `/settings`: `compact` (group two or more commands, no previews), `balanced` (two-line previews, groups of three), or `detailed` (four-line previews, no grouping). Failed command output shows the last lines. Press **Tab** at an empty chat prompt to focus a group or tool. **Enter** or **Space** toggles just that item. **Ctrl+O** expands or collapses all tools. Expanded diffs show hunk headers and line numbers; search matches are highlighted. Expanded items show up to 200 rows. **PgUp/PgDn** browses older messages. **↑/↓** recalls prompts.

NEXUS uses native terminal scrollback and drag-to-copy by default. To click individual tools, merge `{"tui":{"mouseClickExpand":true}}` into `~/.config/nexus/config.json` and restart. Hold Shift while dragging to select text in terminals that support mouse bypass. Set `tui.fullscreen` to true for a dedicated screen with internal scrolling.

While a reply is streaming, Enter queues another message. Esc brings the last queued message back to the editor. With an empty queue, Esc interrupts the current reply. Ctrl+C stops the reply and clears queued messages. Providers receive queued messages in order on subsequent turns.

- **`!command`** runs in your own shell, and its output goes with your next message. **`!!command`** keeps the output to yourself.
- **`Ctrl+S`** stops the running reply and sends what you typed, keeping what the agent had already done. The agents run headless, so a message cannot be added to a turn without stopping it.
- **`Ctrl+G`** edits the message in `$VISUAL` / `$EDITOR`.
- **`Ctrl+V`** saves the image on the clipboard into `.nexus-paste/` (kept out of git) and adds it to the message (macOS and Linux).
- **`/voice`** turns dictation on: hold **`Space`**, speak, release, and the words appear in the prompt for you to check. `Enter` ends a recording early and `Esc` throws it away. The speech model runs on your computer and your audio never leaves it. The first `/voice` asks before downloading it (about 830 MB) into `~/.local/share/nexus/voice`. It needs `ffmpeg` on macOS (`brew install ffmpeg`) or `arecord` on Linux; Windows is not supported yet. Holding works through your keyboard's key repeat, so key repeat must be on.

  Dictation uses [GigaAM Multilingual](https://huggingface.co/ai-sage/GigaAM-Multilingual-v2) by SberDevices (MIT), which covers 21 languages including Uzbek, English and Russian, [converted for sherpa-onnx](https://huggingface.co/Gramjr/GigaAM-Multilingual-v2-sherpa-onnx), and [sherpa-onnx](https://github.com/k2-fsa/sherpa-onnx) (Apache-2.0).
- **`/undo`** takes back the last message and returns it to the editor; files it changed stay as they are. **`/fork`** continues in a copy of the conversation. **`/compact`** replaces it with an agent's summary. The earlier conversation stays in `/resume` in all three.

| | |
|---|---|
| ![Shell](docs/screenshots/shell.png) | ![Workers](docs/screenshots/status.png) |
| ![Permission](docs/screenshots/permission.png) | ![Merge](docs/screenshots/merge.png) |

(Screenshots are from the real application, but the agents were replaced with test programs.)

## Folder trust

The first time `nexus` runs in a new project, it asks **"Do you trust this folder?"**, just like `claude` and `codex`. Until you say "Yes", it will not start agents, create worktrees, or install git hooks in that folder. The answer is stored once per project in `~/.local/share/nexus/trusted.json` (delete that line to be asked again).

In scripts or CI there is no terminal: run `nexus trust` inside the project first. `memory`, `status`, `logs`, `usage`, and `doctor` do not ask.

## Shared memory

One memory per repo: who did what, and which files changed.

- NEXUS automatically injects it into every prompt for agents it starts.
- So agents you open manually also see it, run this once in the repo:

```bash
nexus memory connect       # writes instructions into AGENTS.md and CLAUDE.md (commit them)
nexus memory               # read
nexus memory add --as codex "what changed, what is left"
```

## Models and roles

**`/model`** — choose which agent, model, and **effort** (thinking level) each role uses. `↑/↓` selects a role, `←/→` selects Agent, Model, or Effort, `Enter` opens the list (type to search), and `S` applies that model and effort to every role of that agent. After choosing a model, if it has effort settings you are asked for effort immediately. The choice is saved right away.

![/model](docs/screenshots/models.png)

Lists come from the installed CLIs themselves, so exact versions appear (`claude-opus-5-6`, `claude-opus-5-5`, ...):

| CLI | Models | Effort |
|---|---|---|
| `claude` | List reported by Claude Code itself (no request is sent) | Its own levels per model; `—` for models without effort |
| `codex` | `codex debug models` | Its own levels per model |
| `opencode` | API of the running service | The model's "variants"; `—` for models without variants. Model is chosen first |
| `agy` | `agy models` (login required) | `agy --effort` levels |
| `qwen`, `kimi` | From config files | None |

You can also type a model ID that is not in the list. In `config.json`: `{ "cli": "claude", "model": "claude-opus-5-5", "effort": "high" }`.

**`/settings`** — a settings picker in the style of pi and Kimi Code: `↑/↓` chooses an option, `Enter` or `Space` opens a sub-screen or cycles a value, `←/→` cycles too, and `Esc` returns. **Roles & Agents**, **Model Routing** and **Concurrency & Isolation** open the editors; **Local Budgets** jumps to budget fields; **Theme**, **TUI mode**, **Click expands tools** (regular layout) and **Auto-compact** save immediately. `/settings roles`, `/settings limits` and `/settings budgets` jump straight to a section. In the role and limits editors, `Ctrl+S` saves.

**New role:** In `/model`, or in `/settings` under **Roles & Agents**, go down to the bottom **`[+] Add Custom Role`** row and press `Enter` (or `A`). Questions are asked in sequence: name → agent → model (and effort) → folders it may change (empty means all) → what it is responsible for. The last answer tells the planner what the role is for. In the role editor press `Ctrl+S` to save; in `/model` it saves automatically. A role you added can be removed with `X`.

## Login: /login and /logout

`/login` shows the status of every agent on one screen: logged in, configured, not logged in, or not installed. There is no need to open each CLI separately. On first launch, `L` opens this screen.

Press `Enter` on an agent: either the CLI's own login opens (the NEXUS screen pauses until you return) or you can enter an API key. `/login claude` opens that agent directly.

| Agent | Account | API key |
|---|---|---|
| `claude` | Subscription or Console | Stored by NEXUS |
| `codex` | ChatGPT | Stored by `codex` itself |
| `opencode` | `opencode auth login` | In the same command |
| `qwen` | `/auth` inside qwen | Stored by NEXUS (DashScope, OpenRouter, OpenAI) |
| `agy` | Google | Stored by NEXUS |
| `kimi` | `kimi login` | `/provider` inside kimi |

Keys are shown as dots and never appear in config, logs, or the command line. Keys stored by NEXUS live in `~/.local/share/nexus/keys.json` (readable only by you) and are given only to that agent. `/logout` asks first: logging out of a CLI affects the whole machine, not just NEXUS.

## Commands

| Command | What it does |
|---|---|
| `/review`, `/security-review` | A different agent that did not write the change reviews it (read-only). If there are no uncommitted changes, the latest run is used. If the agent hits its limit, another takes over. The result is also written to shared memory. |
| `/verify` | After you approve, an agent builds and runs tests in a temporary copy; its changes are discarded. |
| `/simplify`, `/init` | Plans a single-task job: simplify code or write `AGENTS.md` and `CLAUDE.md`. You approve first. |
| `/diff [run\|working]` | Shows a run's diff or uncommitted working changes. |
| `/resume [id]` | Chats and runs in this project, most recent first. Select a CHAT with ↑/↓ and press Enter to continue it. R renames, A archives, H shows archived sessions and D deletes after confirmation. |
| `/rename`, `/archive`, `/delete` | Name a run, hide it, or delete it (with its worktree and unmerged branches, after asking). |
| `/rewind` | Reverts the last merge NEXUS made with a new commit; history is preserved. |
| `/stop [task]` | Stops one agent or all agents. |
| `/clear`, `/new` | Start fresh; shared memory is kept. |
| `/copy` | Copies the on-screen reply, diff, or plan to the clipboard. |
| `/permissions`, `/hooks`, `/doctor` | Permissions granted without asking, active hooks, and diagnostics. |
| `/theme`, `/statusline`, `/keymap` | Colors, the bottom bar, and your own `Ctrl+<letter>` keys. |

Service-specific commands of `claude` and `codex` (`/fast`, `/voice`, `/ide`, `/schedule`, etc.) were not included.

## Modes (Shift+Tab)

`Shift+Tab` cycles accept edits → plan mode → auto mode. The current mode is shown at the bottom. A session starts in accept edits (auto if `config.json` says `"mode":"auto"`).

| Mode | Chat messages | `/goal` |
|---|---|---|
| `accept edits on` | The agent edits files; commands keep its normal permissions. | The plan runs without asking (stops if verification finds warnings). |
| `plan mode` | The agent only reads and plans. When the plan is ready, NEXUS asks to proceed (accept edits or auto); or type what should change. | Only the planner runs. Once the plan is ready: **1** run it (accept edits), **2** run it in auto mode, **3** change the plan. |
| `auto mode` | The agent approves its own commands. | The plan runs without asking. |

Kimi's print mode has no read-only setting, so plan mode refuses to chat with it.

Merging into `main` is always manual. In the plan, `←/→` selects a task, `E` edits it, and `M` swaps the agent.

![Plan and selection](docs/screenshots/plan.png)

## Side questions, reports, context

- **`/btw question`** — a side question to the planner agent while work is in progress. It only reads, does not stop the work, and writes nothing to shared memory.
- **`/export chat demo.html`** saves the current conversation as an offline, printable HTML report. Open it in a browser or [NEXUS Reports](apps/README.md). Use `/export chat demo.jsonl` for `/import`. Both formats omit private `!!` entries, tool blocks and thinking. Choose a new file name.
- **`/export`** saves the open conversation as HTML under `~/.local/share/nexus/exports/` and offers to open it. With no conversation it exports the current or latest run.
- **`/export <run_id>`** (or `nexus export [run-id]`) — who did what: model, effort, time, files, lines, tokens, limit handovers, and memory. HTML and Markdown, both saved in `~/.local/share/nexus/exports/`.
- **`/autocompact 200k`** (`off`, `auto`) — when context reaches this size, the agent compacts it. `claude` and `codex` honor it, `opencode` only `off`; `qwen`, `agy`, and `kimi` keep their own settings.

## Shared MCP, skills, and plugins

NEXUS does not touch agents' own settings: shared items are provided only for that run.

- **`/mcp`** — MCP servers across all agents. Pressing `Space` on a server shares it with the other agents, `A` adds a server, and `X` removes ones you added. Write keys only as `env:VARIABLE_NAME`. `agy` and `kimi` (without ACP) cannot accept servers; they are not given to read-only roles.
- **`/skills`** — skills across all agents, showing who has each one. `Tab` filters, type to search, `Space` shares. A shared skill is copied into the worktree's `.nexus-skills/` folder for agents that do not have it (not committed) and mentioned in the prompt.
- **`/plugins`** — plugins installed in `claude`, `codex`, `qwen`, and `opencode`. Pressing `Space` lets agents without the plugin use its **skills, commands, subagents, and MCP servers**. Hooks, ChatGPT apps, and `opencode`'s JavaScript plugins only work in their own agent: they cannot be shared (shown with `·` in the list). `agy` and `kimi` plugins are not read.

## Configuration

`~/.config/nexus/config.json` or `/settings` in the UI:

```json
{
  "planner": { "cli": "claude" },
  "roles": {
    "backend":  { "cli": "codex" },
    "frontend": { "cli": "opencode", "transport": "acp" },
    "tester":   { "cli": "claude", "model": "haiku" }
  },
  "cliLimits": { "claude": 2, "codex": 2 },
  "maxWorkers": 4,
  "testCommand": "npm test"
}
```

With `transport: "acp"`, when an agent asks for permission, `y / n / s / a` appears in the UI (accepted after half a second of not typing). The same applies to `Enter` for merging. Data lives in `~/.local/share/nexus/`.

### When one agent hits its limit, another takes over

Chat retries the same message with recent conversation and shared project memory. After any eligible alternate sign-in, NEXUS prefers the enabled agent with the most reported quota remaining. Unknown quotas follow. The chat shows the responding agent and model. Your default Planner setting stays in place.

For example, if `codex` is selected for `backend` but hits its limit, whichever enabled and logged-in agent has the most limit left continues that task from where it stopped. The screen shows `⇄ api: codex hit its limit — claude (model) took over`, and this is also written to shared memory and `/export`. To disable: `"handover": false`.

If none are left, you can fall back to a local model:

```bash
llama-server -m model.gguf --port 8080 -c 24576     # context should be at least ~16k
```

```json
{ "fallback": { "cli": "opencode", "autoApprove": true } }
```

A local model running through `opencode` does not load your global skills and MCP servers: with them, a single small task would turn into a 97k-token request.

### Files needed in the worktree

The worktree does not contain files ignored by git. You can copy or link them (ignored files only; they are not committed):

```json
{ "bootstrapCopy": [".env*"], "bootstrapLink": ["node_modules"] }
```

### Changes outside allowed paths

If an agent writes outside its allowed paths, the task stays quarantined. Approve it with `A` on the `/merge` screen or with `nexus approve <task>`; only the next merge writes to `main`.

## Not verified yet

Real work with `agy` (needs a Google login or `GEMINI_API_KEY`), `qwen` and `kimi` against their cloud services, flicker-free rendering in terminals (checked by eye), and Windows.

## Support

- Join the [Discord](https://discord.gg/NNCSsbnHX) or [Telegram](https://t.me/NexusCLI) community to ask questions, share feedback, and follow updates.
- Sponsor the project through [GitHub Sponsors](https://github.com/sponsors/ikramovmuhammadziyo) — works globally, including Uzbekistan.
- Local Uzbekistan payment options (Payme / Click / Uzcard / Humo) are coming soon.
- Starring the repo and sharing it with other developers is also a great way to support the project.

## Releasing

Publishing to npm runs automatically in GitHub Actions when a version tag is pushed. The tag must match `version` in `package.json`, and the workflow typechecks, tests, builds, then publishes with npm Trusted Publishing (OIDC — no npm token is stored in the repository).

```bash
npm version 1.0.1 --no-git-tag-version   # bump package.json / package-lock.json
git commit -am "Release 1.0.1"
git push origin main
git tag v1.0.1
git push origin v1.0.1
```

Users install or update with `npm install -g nexus-cli-agent@latest`.

## License

Dual-licensed under either of:

- [MIT License](LICENSE)
- [Apache License, Version 2.0](LICENSE-APACHE)

at your option. Contributions are accepted under the same dual license unless stated otherwise.
