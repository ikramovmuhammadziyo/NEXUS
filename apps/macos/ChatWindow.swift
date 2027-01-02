import SwiftUI

private enum Motion {
    static let panel = Animation.easeInOut(duration: 0.2)
    static let composer = Animation.easeInOut(duration: 0.27)
}

struct ChatWindow: View {
    @Environment(\.accessibilityReduceMotion) private var reduced
    @State private var folder: URL?
    @State private var session: String?
    @State private var sessions: [SavedChat] = []
    @State private var turns: [ChatTurn] = []
    @State private var planner: Planner?
    @State private var drafts: [String: String] = [:]
    @State private var search = ""
    @State private var pending: ChatRequest?
    @State private var issue = ""
    @State private var reports = false
    @State private var sidebar = true
    @State private var narrowMenu = false
    @FocusState private var searchFocused: Bool
    @FocusState private var inputFocused: Bool

    private var busy: Bool { pending != nil }
    private var draftKey: String { session ?? "new" }
    private var message: String { drafts[draftKey] ?? "" }
    private var matches: [SavedChat] {
        search.isEmpty ? sessions : sessions.filter { $0.title.localizedCaseInsensitiveContains(search) }
    }
    private var title: String {
        if reports { return "Reports" }
        return sessions.first { $0.id == session }?.title ?? (session == nil ? "New chat" : "Conversation")
    }
    private var bridgeReady: Bool {
        let env = ProcessInfo.processInfo.environment
        return env["NEXUS_DESKTOP_NODE"] != nil && env["NEXUS_DESKTOP_CLI"] != nil
    }

    var body: some View {
        GeometryReader { geometry in
            let compact = geometry.size.width < 790
            HStack(spacing: 0) {
                if compact == false && sidebar {
                    rail.frame(width: 244).background(.thinMaterial)
                        .transition(.move(edge: .leading).combined(with: .opacity))
                    Divider()
                }
                VStack(spacing: 0) {
                    HStack(spacing: 14) {
                        Button { toggleRail(compact) } label: { Image(systemName: "sidebar.left") }
                            .help("Toggle conversations").accessibilityLabel("Toggle conversations")
                        Text(title).font(.headline).lineLimit(1)
                        Spacer()
                        if reports {
                            Button("Back to chat") { reports = false }
                        } else {
                            Button { startChat() } label: { Image(systemName: "square.and.pencil") }
                                .help("New chat (⇧⌘N)").accessibilityLabel("New chat").disabled(busy)
                            Button { reports = true } label: { Image(systemName: "doc.text") }
                                .help("Reports").accessibilityLabel("Reports")
                        }
                    }.buttonStyle(.plain).padding(.horizontal, 20).frame(height: 46)
                    Divider()
                    if reports { ReportWindow().frame(maxWidth: .infinity, maxHeight: .infinity) }
                    else { conversation }
                }.frame(maxWidth: .infinity, maxHeight: .infinity)
            }
            .onChange(of: compact) { small in if !small { narrowMenu = false } }
            .popover(isPresented: $narrowMenu) { rail.frame(width: 270, height: 350) }
            .background {
                Group {
                    Button("Search chats") {
                        if compact { narrowMenu = true } else { sidebar = true }
                        DispatchQueue.main.async { searchFocused = true }
                    }.keyboardShortcut("k")
                    Button("New chat", action: startChat).keyboardShortcut("n", modifiers: [.command, .shift]).disabled(busy)
                }.opacity(0).accessibilityHidden(true)
            }
        }
    }

    private func toggleRail(_ compact: Bool) {
        if compact { narrowMenu.toggle() }
        else { withAnimation(reduced ? nil : Motion.panel) { sidebar.toggle() } }
    }

    private var rail: some View {
        VStack(alignment: .leading, spacing: 13) {
            Label("NEXUS", systemImage: "point.3.connected.trianglepath.dotted")
                .font(.system(size: 15, weight: .bold)).tracking(1.5).padding(.vertical, 4)
            Button(action: startChat) {
                Label("New chat", systemImage: "plus").frame(maxWidth: .infinity, alignment: .leading)
            }.buttonStyle(.bordered).controlSize(.large).disabled(busy)
            HStack {
                Image(systemName: "magnifyingglass").foregroundColor(.secondary)
                TextField("Search chats", text: $search).textFieldStyle(.plain).focused($searchFocused)
                if !search.isEmpty {
                    Button { search = "" } label: { Image(systemName: "xmark.circle.fill") }
                        .buttonStyle(.plain).accessibilityLabel("Clear search")
                }
            }.padding(8).background(.quaternary, in: RoundedRectangle(cornerRadius: 8))
            HStack {
                Text("RECENT").font(.caption.bold()).foregroundColor(.secondary)
                Spacer()
                Button { request(.list) } label: { Image(systemName: "arrow.clockwise") }
                    .buttonStyle(.plain).disabled(folder == nil || busy).accessibilityLabel("Refresh chats")
            }
            ScrollView {
                LazyVStack(alignment: .leading, spacing: 4) {
                    if matches.isEmpty {
                        Text(folder == nil ? "Select a project to see its chats." : search.isEmpty ? "No saved conversations" : "No matching conversations")
                            .foregroundColor(.secondary).frame(maxWidth: .infinity, alignment: .leading)
                    }
                    ForEach(matches) { row in
                        Button { request(.read(row.id)) } label: {
                            VStack(alignment: .leading, spacing: 4) {
                                Text(row.title).lineLimit(1)
                                Text(Date(timeIntervalSince1970: row.updated / 1000), style: .relative)
                                    .font(.caption).foregroundColor(.secondary)
                            }.padding(9).frame(maxWidth: .infinity, alignment: .leading)
                                .background(session == row.id && !reports ? Color.accentColor.opacity(0.18) : Color.clear,
                                            in: RoundedRectangle(cornerRadius: 8))
                                .contentShape(Rectangle())
                        }.buttonStyle(.plain).disabled(busy).help(row.title)
                    }
                }
            }
            Divider()
            Button(action: choose) {
                Label(folder?.lastPathComponent ?? "Choose project…", systemImage: "folder").lineLimit(1)
            }.disabled(busy).help(folder?.path ?? "Select a trusted project")
            Button { reports = true; narrowMenu = false } label: {
                Label("Reports", systemImage: "doc.text")
            }
        }.padding(16)
    }

    private var conversation: some View {
        VStack(spacing: 0) {
            if turns.isEmpty && pending?.input.isEmpty != false {
                Spacer(minLength: 6)
                VStack(spacing: 12) {
                    Image(systemName: "point.3.connected.trianglepath.dotted")
                        .font(.system(size: 36, weight: .medium)).foregroundStyle(.tint)
                    Text("What are we working on?").font(.system(size: 25, weight: .semibold))
                    if !bridgeReady {
                        Text("Run npm run desktop in the NEXUS folder to connect chat.")
                            .textSelection(.enabled).foregroundColor(.secondary)
                    } else if folder == nil {
                        Text("Choose a trusted folder to load conversations and project context.")
                            .foregroundColor(.secondary).multilineTextAlignment(.center)
                    }
                }.padding(.bottom, 20)
            } else {
                thread
            }
            if !issue.isEmpty {
                ScrollView { Text(issue).textSelection(.enabled).frame(maxWidth: .infinity, alignment: .leading) }
                    .frame(maxHeight: 76).foregroundColor(.red).padding(.bottom, 8)
            }
            if let work = pending {
                HStack {
                    ProgressView().controlSize(.small)
                    Text(work.input.isEmpty ? "Loading conversations…" : "Waiting for the planner…")
                }.foregroundColor(.secondary).padding(.bottom, 10)
            }
            composer
            if turns.isEmpty && pending?.input.isEmpty != false { Spacer(minLength: 6) }
        }.padding(.horizontal, 24).padding(.bottom, 14)
            .animation(reduced ? nil : Motion.composer, value: turns.isEmpty && pending?.input.isEmpty != false)
    }

    private var composer: some View {
        VStack(alignment: .leading, spacing: 10) {
            Button(action: choose) {
                Label(folder?.lastPathComponent ?? "Choose project…", systemImage: "folder")
                Image(systemName: "chevron.down").font(.caption)
            }.buttonStyle(.plain).disabled(busy || !bridgeReady).help(folder?.path ?? "Choose a project")
            VStack(alignment: .leading, spacing: 14) {
                TextField("Ask NEXUS about your project…", text: Binding(
                    get: { message }, set: { drafts[draftKey] = $0 }
                ), axis: .vertical)
                .lineLimit(1...6).font(.body).textFieldStyle(.plain).focused($inputFocused)
                .disabled(!bridgeReady || busy)
                HStack {
                    Label("Plan", systemImage: "list.bullet.rectangle").foregroundColor(.secondary)
                        .help("Planning only. Use the terminal for edits and approvals.")
                    if let planner {
                        Text(planner.cli).bold()
                        if let model = planner.model { Text(model).lineLimit(1).truncationMode(.middle) }
                        if let effort = planner.effort { Text(effort).foregroundColor(.secondary) }
                    }
                    Spacer()
                    Button { request(.send(session, message)) } label: {
                        Image(systemName: "arrow.up").font(.headline).frame(width: 20, height: 22)
                    }.buttonStyle(.borderedProminent).keyboardShortcut(.return, modifiers: .command)
                        .accessibilityLabel("Send").help("Send (⌘Return)")
                        .disabled(!bridgeReady || folder == nil || busy || message.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty)
                }
            }.padding(15).background(.quaternary.opacity(0.65), in: RoundedRectangle(cornerRadius: 16))
                .overlay(RoundedRectangle(cornerRadius: 16).stroke(inputFocused ? Color.accentColor : Color.secondary.opacity(0.28)))
        }.frame(maxWidth: 760)
    }

    private var thread: some View {
        ScrollViewReader { scroll in
            ScrollView {
                LazyVStack(alignment: .leading, spacing: 22) {
                    ForEach(turns.indices, id: \.self) { index in
                        let turn = turns[index]
                        question(turn.question)
                        VStack(alignment: .leading, spacing: 8) {
                            HStack {
                                Text(turn.agent).fontWeight(.semibold)
                                if let model = turn.model, !turn.agent.contains(model) {
                                    Text(model).foregroundColor(.secondary)
                                }
                                if let ms = turn.durationMs { Text(String(format: "%.1fs", ms / 1000)).foregroundColor(.secondary) }
                                if turn.failed == true { Text("Failed").foregroundColor(.red) }
                            }.font(.callout)
                            Text(verbatim: turn.reply).textSelection(.enabled).lineSpacing(4)
                                .frame(maxWidth: .infinity, alignment: .leading)
                        }
                    }
                    if let pending, !pending.input.isEmpty { question(pending.input) }
                    Color.clear.frame(height: 1).id("end")
                }.padding(.vertical, 22).frame(maxWidth: 760)
            }
            .onAppear { scroll.scrollTo("end", anchor: .bottom) }
            .onChange(of: session) { _ in scroll.scrollTo("end", anchor: .bottom) }
            .onChange(of: turns.count) { _ in scroll.scrollTo("end", anchor: .bottom) }
            .onChange(of: pending?.input) { _ in scroll.scrollTo("end", anchor: .bottom) }
        }
    }

    private func question(_ text: String) -> some View {
        Text(verbatim: text).textSelection(.enabled).lineSpacing(3)
            .padding(12).background(Color.accentColor.opacity(0.12), in: RoundedRectangle(cornerRadius: 13))
            .frame(maxWidth: .infinity, alignment: .trailing)
    }

    private func startChat() {
        guard !busy else { return }
        session = nil
        turns = []
        search = ""
        issue = ""
        reports = false
        narrowMenu = false
        inputFocused = true
    }

    private func choose() {
        guard !busy else { return }
        let panel = NSOpenPanel()
        panel.canChooseDirectories = true
        panel.canChooseFiles = false
        panel.allowsMultipleSelection = false
        guard panel.runModal() == .OK, let url = panel.url else { return }
        if folder != url {
            folder = url
            sessions = []
            planner = nil
            drafts.removeAll()
            startChat()
        }
        request(.list)
    }

    private func request(_ action: ChatRequest) {
        guard let folder, !busy else { return }
        issue = ""
        pending = action
        narrowMenu = false
        Task {
            defer { pending = nil }
            do {
                let answer = try await query(folder, action)
                sessions = answer.sessions
                planner = answer.planner
                if case .list = action { return }
                if case .send = action { drafts[draftKey] = nil }
                session = answer.id
                turns = answer.messages ?? []
                search = ""
                reports = false
                inputFocused = true
            } catch {
                issue = error.localizedDescription
                reports = false
            }
        }
    }
}
