# NEXUS Desktop

NEXUS Desktop is the native macOS (SwiftUI) and Windows (.NET WinForms) client for NEXUS. It opens in **plan mode**: the agent can read the project and plan changes, while edits and approval prompts stay in the terminal for now. Both apps share the same local SQLite conversations as `nexus` in the terminal, so a chat can be continued with `/resume`.

## 1. Offline reports

Run `/export chat demo.html` in a completed conversation. Choose a new file name for each export. Open it locally, use the browser's Find command or print to PDF. A report can contain project information in messages. The exporter omits tool events, thinking and private `!!` entries. Keep a separate JSONL export for restoring a conversation.

The native viewers open the same HTML files, including NEXUS run reports. They read one selected file up to 16 MiB into memory. Both viewers disable page scripts and block external navigation.

## 2. macOS

On macOS 13 or later with Swift and the macOS SDK:

```sh
sh apps/macos/build.sh
cd /path/to/your/project
npm run desktop
```

The launcher passes the absolute Node and CLI paths and the current agent environment to the native app. The Chat window has a searchable sidebar with **New chat** and project history, a project picker, a plan-mode composer, separate question and answer turns with planner/model metadata, responsive sidebar collapsing, and a **Reports** tab. Shortcuts: `⌘K` search, `⇧⌘N` new chat, `⌘Return` send. Animations follow Reduce Motion. The app is locally signed and targets the build machine's architecture; it is not notarized.

Launching the app directly still opens Reports for offline HTML files. The chat connection requires `npm run desktop`.

## 3. Windows

Build with the .NET 10 SDK:

```sh
dotnet build apps/windows/NexusReports.csproj -c Release
# publish folder for another Windows machine:
dotnet publish apps/windows/NexusReports.csproj -c Release -r win-x64 --self-contained false -o apps/windows/bin/publish
```

On Windows x64 with the .NET 10 Desktop Runtime and Microsoft Edge WebView2 Runtime, keep the publish folder together and run `NexusReports.exe` from a trusted project (or run `npm run desktop` from the NEXUS source checkout). The Chat window has the same searchable sidebar, project history, composer, separate turns, planner/model line and **Reports** switch. Shortcuts: `Ctrl+K` search, `Ctrl+Shift+N` new chat, `Ctrl+Enter` send. Per-monitor DPI scaling is enabled. The Windows binary was cross-published on macOS and still needs a final interactive smoke test on Windows.

## 4. Project chat

1. Open NEXUS in the project once to confirm trust (`nexus` or `nexus trust`).
2. Start the desktop client with `npm run desktop`, or open the built app and choose **Reports → Open Chat** where available.
3. Choose the project folder. **New chat** starts a thread; the sidebar lists recent conversations for that project and filters them as you type. Select a conversation to load its history; drafts are kept per conversation.
4. Type a message and press `⌘Return` on macOS or `Ctrl+Enter` on Windows. The reply appears when the turn finishes. Continue the same conversation in the terminal with `/resume`.

The native controls call `nexus chat --json` with the message on stdin. The CLI checks project trust and forces plan mode on each request. The HTML viewer has no access to this bridge. Use the terminal for edits, interactive approvals and slash commands.

## Manual checks

- Open a chat report containing Unicode and fenced code, then open a run report. Resize the window and verify text wraps. Cancel the file chooser and verify the previous document stays visible. Try an unrelated file and check that the viewer rejects it.
- Choose a trusted project, start a new chat, send a prompt, switch to another conversation and search history. Toggle the sidebar at 560×420 and 1200×820. Verify dark/light appearance and Reduce Motion on macOS.
- On Windows, check the same flow at 100%, 150% and 200% display scaling.
