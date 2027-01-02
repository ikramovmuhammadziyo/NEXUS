using System.Diagnostics;
using System.Text;
using System.Text.Json;

namespace NexusReports;

sealed class ChatTurn
{
    public string question { get; set; } = "";
    public string agent { get; set; } = "";
    public string reply { get; set; } = "";
    public string? model { get; set; }
    public bool? failed { get; set; }
    public double? durationMs { get; set; }
}

sealed class SavedChat
{
    public string id { get; set; } = "";
    public string title { get; set; } = "";
    public double updated { get; set; }
}

sealed class Planner
{
    public string cli { get; set; } = "";
    public string? model { get; set; }
    public string? effort { get; set; }
}

sealed class ChatResponse
{
    public string? id { get; set; }
    public List<ChatTurn>? messages { get; set; }
    public List<SavedChat> sessions { get; set; } = [];
    public Planner planner { get; set; } = new();
}

sealed record ChatRequest(RequestKind Kind, string? Session, string Text);
enum RequestKind { List, Read, Send }

sealed class ChatWindow : Form
{
    static readonly Color Bg = Color.FromArgb(247, 248, 250);
    static readonly Color Card = Color.White;
    static readonly Color Bubble = Color.FromArgb(226, 238, 255);
    static readonly Color Muted = Color.FromArgb(98, 106, 120);
    static readonly Color Accent = Color.FromArgb(0, 108, 230);
    static readonly JsonSerializerOptions JsonOptions = new() { PropertyNameCaseInsensitive = true };

    readonly Panel sidebar = new() { Dock = DockStyle.Fill, BackColor = Color.FromArgb(242, 244, 248), Padding = new Padding(14) };
    readonly TableLayoutPanel body = new() { Dock = DockStyle.Fill, ColumnCount = 2, RowCount = 1 };
    readonly Panel mainHost = new() { Dock = DockStyle.Fill, BackColor = Bg, Padding = new Padding(0) };
    readonly TableLayoutPanel mainGrid = new() { Dock = DockStyle.Fill, ColumnCount = 1, RowCount = 4, BackColor = Bg };
    readonly Panel conversation = new() { Dock = DockStyle.Fill, BackColor = Bg };
    readonly Panel empty = new() { Dock = DockStyle.Fill, BackColor = Bg };
    readonly Panel thread = new() { Dock = DockStyle.Fill, BackColor = Bg, AutoScroll = true, Visible = false, Padding = new Padding(8) };
    readonly FlowLayoutPanel messages = new() { Dock = DockStyle.Top, AutoSize = true, AutoSizeMode = AutoSizeMode.GrowAndShrink,
        FlowDirection = FlowDirection.TopDown, WrapContents = false, BackColor = Bg };
    readonly ReportView reports = new() { Dock = DockStyle.Fill, Visible = false };
    readonly Label titleLabel = new() { AutoSize = true, Font = new Font("Segoe UI", 12, FontStyle.Bold), Text = "New chat", AutoEllipsis = true };
    readonly Button railButton = new() { Text = "☰", AutoSize = true, FlatStyle = FlatStyle.Flat, TabStop = true };
    readonly Button newButton = new() { Text = "New chat", AutoSize = true, FlatStyle = FlatStyle.Flat };
    readonly Button reportsButton = new() { Text = "Reports", AutoSize = true, FlatStyle = FlatStyle.Flat };
    readonly Button refreshButton = new() { Text = "↻", AutoSize = true, FlatStyle = FlatStyle.Flat };
    readonly TextBox search = new() { PlaceholderText = "Search chats", Dock = DockStyle.Fill };
    readonly FlowLayoutPanel recent = new() { Dock = DockStyle.Fill, FlowDirection = FlowDirection.TopDown, WrapContents = false, AutoScroll = true, BackColor = Color.Transparent };
    readonly Button sidebarProject = new() { Text = "Choose project…", AutoEllipsis = true, TextAlign = ContentAlignment.MiddleLeft, Height = 36 };
    readonly Button composerProject = new() { AutoSize = true, FlatStyle = FlatStyle.Flat, Text = "Choose project…" };
    readonly TextBox composer = new() { Multiline = true, AcceptsReturn = true, BorderStyle = BorderStyle.None, BackColor = Card, Font = new Font("Segoe UI", 11), Dock = DockStyle.Fill };
    readonly Button sendButton = new() { Text = "Send (Ctrl+Enter)", AutoSize = true, BackColor = Accent, ForeColor = Color.White, FlatStyle = FlatStyle.Flat };
    readonly Label plannerLabel = new() { AutoSize = true, ForeColor = Muted, Margin = new Padding(8, 5, 0, 0) };
    readonly Label statusLabel = new() { AutoSize = true, ForeColor = Muted, Text = "Plan mode" };
    readonly Label issue = new() { Dock = DockStyle.Fill, ForeColor = Color.FromArgb(180, 35, 24), AutoEllipsis = true, Padding = new Padding(18, 0, 18, 6), Visible = false };
    readonly Label progress = new() { Dock = DockStyle.Fill, ForeColor = Muted, Visible = false, Padding = new Padding(18, 0, 18, 6) };
    readonly ToolTip tips = new();
    readonly Label emptyTitle = new() { Text = "What are we working on?", AutoSize = true, Font = new Font("Segoe UI", 20, FontStyle.Bold), ForeColor = Color.FromArgb(24, 30, 40) };
    readonly Label emptyText = new() { AutoSize = true, MaximumSize = new Size(540, 0), TextAlign = ContentAlignment.MiddleCenter, ForeColor = Muted };
    readonly Button emptyProject = new() { Text = "Choose project…", AutoSize = true };

    readonly List<SavedChat> sessions = [];
    readonly Dictionary<string, string> drafts = [];
    List<ChatTurn> turns = [];
    Planner? planner;
    string? folder;
    string? session;
    bool busy, reportsMode, sidebarOpen = true, wide = true;

    public ChatWindow()
    {
        Text = "NEXUS";
        ClientSize = new Size(1080, 740);
        MinimumSize = new Size(500, 400);
        BackColor = Bg;
        Font = new Font("Segoe UI", 10.5f);
        AutoScaleMode = AutoScaleMode.Dpi;

        var root = new TableLayoutPanel { Dock = DockStyle.Fill, ColumnCount = 1, RowCount = 2, BackColor = Bg };
        root.RowStyles.Add(new RowStyle(SizeType.Absolute, 48));
        root.RowStyles.Add(new RowStyle(SizeType.Percent, 100));
        var top = new TableLayoutPanel { Dock = DockStyle.Fill, ColumnCount = 3, RowCount = 1, BackColor = Bg, Padding = new Padding(10, 6, 10, 6) };
        top.ColumnStyles.Add(new ColumnStyle(SizeType.AutoSize));
        top.ColumnStyles.Add(new ColumnStyle(SizeType.Percent, 100));
        top.ColumnStyles.Add(new ColumnStyle(SizeType.AutoSize));
        var right = new FlowLayoutPanel { AutoSize = true, WrapContents = false, Anchor = AnchorStyles.Right };
        right.Controls.Add(newButton);
        right.Controls.Add(reportsButton);
        top.Controls.Add(railButton, 0, 0);
        top.Controls.Add(titleLabel, 1, 0);
        top.Controls.Add(right, 2, 0);
        Controls.Add(root);
        root.Controls.Add(top, 0, 0);
        root.Controls.Add(body, 0, 1);
        body.ColumnStyles.Add(new ColumnStyle(SizeType.Absolute, 244));
        body.ColumnStyles.Add(new ColumnStyle(SizeType.Percent, 100));
        body.Controls.Add(sidebar, 0, 0);
        body.Controls.Add(mainHost, 1, 0);
        mainHost.Controls.Add(mainGrid);
        mainGrid.RowStyles.Add(new RowStyle(SizeType.Percent, 100));
        mainGrid.RowStyles.Add(new RowStyle(SizeType.AutoSize));
        mainGrid.RowStyles.Add(new RowStyle(SizeType.AutoSize));
        mainGrid.RowStyles.Add(new RowStyle(SizeType.AutoSize));
        mainGrid.Controls.Add(conversation, 0, 0);
        mainGrid.Controls.Add(issue, 0, 1);
        mainGrid.Controls.Add(progress, 0, 2);
        mainGrid.Controls.Add(BuildComposer(), 0, 3);

        BuildEmpty();
        conversation.Controls.Add(thread);
        conversation.Controls.Add(empty);
        conversation.Controls.Add(reports);
        thread.Controls.Add(messages);
        BuildSidebar();

        railButton.Click += (_, _) => { sidebarOpen = !sidebarOpen; ApplyResponsive(); };
        newButton.Click += (_, _) => StartChat();
        reportsButton.Click += (_, _) => ToggleReports();
        refreshButton.Click += async (_, _) => { if (folder != null) await Run(new ChatRequest(RequestKind.List, null, "")); };
        sidebarProject.Click += (_, _) => ChooseProject();
        composerProject.Click += (_, _) => ChooseProject();
        emptyProject.Click += (_, _) => ChooseProject();
        sendButton.Click += async (_, _) => await Send();
        composer.KeyDown += async (_, e) =>
        {
            if (e.KeyData != (Keys.Control | Keys.Enter)) return;
            e.SuppressKeyPress = true;
            if (sendButton.Enabled) await Send();
        };
        composer.TextChanged += (_, _) => { drafts[Key] = composer.Text; UpdateButtons(); };
        search.TextChanged += (_, _) => RebuildSessions();
        thread.Resize += (_, _) => { if (turns.Count > 0 && !reportsMode) RebuildMessages(); };
        Resize += (_, _) => ApplyResponsive();
        FormClosing += (_, e) =>
        {
            if (busy && e.CloseReason == CloseReason.UserClosing)
            {
                e.Cancel = true;
                ShowIssue("Wait for the current reply before closing.");
            }
        };
        tips.SetToolTip(railButton, "Toggle conversations");
        tips.SetToolTip(newButton, "New chat (Ctrl+Shift+N)");
        tips.SetToolTip(reportsButton, "Open offline reports");
        tips.SetToolTip(refreshButton, "Refresh chats");
        tips.SetToolTip(composerProject, "Select a trusted project");
        UpdateProjectLabels();
        UpdatePlanner();
        UpdateButtons();
        UpdateVisibility();
        ApplyResponsive();
    }

    string Key => session ?? "new";
    bool BridgeReady => Environment.GetEnvironmentVariable("NEXUS_DESKTOP_NODE") != null && Environment.GetEnvironmentVariable("NEXUS_DESKTOP_CLI") != null;

    Panel BuildComposer()
    {
        var card = new Panel { Dock = DockStyle.Fill, BackColor = Card, Padding = new Padding(14, 10, 14, 10), Margin = new Padding(18, 0, 18, 14), Height = 142 };
        var grid = new TableLayoutPanel { Dock = DockStyle.Fill, ColumnCount = 1, RowCount = 3, BackColor = Card };
        grid.RowStyles.Add(new RowStyle(SizeType.AutoSize));
        grid.RowStyles.Add(new RowStyle(SizeType.Percent, 100));
        grid.RowStyles.Add(new RowStyle(SizeType.AutoSize));
        var projectRow = new FlowLayoutPanel { AutoSize = true, WrapContents = false, BackColor = Card, Dock = DockStyle.Fill };
        projectRow.Controls.Add(composerProject);
        grid.Controls.Add(projectRow, 0, 0);
        grid.Controls.Add(composer, 0, 1);
        var bottom = new TableLayoutPanel { AutoSize = true, ColumnCount = 3, RowCount = 1, Dock = DockStyle.Fill, BackColor = Card };
        bottom.ColumnStyles.Add(new ColumnStyle(SizeType.AutoSize));
        bottom.ColumnStyles.Add(new ColumnStyle(SizeType.Percent, 100));
        bottom.ColumnStyles.Add(new ColumnStyle(SizeType.AutoSize));
        var left = new FlowLayoutPanel { AutoSize = true, WrapContents = false, BackColor = Card };
        var plan = new Label { Text = "Plan mode", AutoSize = true, ForeColor = Muted, Margin = new Padding(0, 5, 0, 0) };
        left.Controls.Add(plan);
        left.Controls.Add(plannerLabel);
        bottom.Controls.Add(left, 0, 0);
        bottom.Controls.Add(sendButton, 2, 0);
        grid.Controls.Add(bottom, 0, 2);
        card.Controls.Add(grid);
        return card;
    }

    void BuildSidebar()
    {
        var grid = new TableLayoutPanel { Dock = DockStyle.Fill, ColumnCount = 1, RowCount = 7, BackColor = Color.Transparent };
        grid.RowStyles.Add(new RowStyle(SizeType.AutoSize));
        grid.RowStyles.Add(new RowStyle(SizeType.AutoSize));
        grid.RowStyles.Add(new RowStyle(SizeType.AutoSize));
        grid.RowStyles.Add(new RowStyle(SizeType.AutoSize));
        grid.RowStyles.Add(new RowStyle(SizeType.Percent, 100));
        grid.RowStyles.Add(new RowStyle(SizeType.AutoSize));
        grid.RowStyles.Add(new RowStyle(SizeType.AutoSize));
        var brand = new Label { Text = "NEXUS", AutoSize = true, Font = new Font("Segoe UI", 13, FontStyle.Bold), Margin = new Padding(2, 2, 0, 8) };
        var newSide = new Button { Text = "＋  New chat", Dock = DockStyle.Fill, TextAlign = ContentAlignment.MiddleLeft, Height = 38, FlatStyle = FlatStyle.Flat, BackColor = Color.White };
        newSide.Click += (_, _) => StartChat();
        var searchBox = new Panel { Dock = DockStyle.Fill, BackColor = Color.White, Padding = new Padding(8, 5, 8, 5), Height = 36, Margin = new Padding(0, 8, 0, 8) };
        searchBox.Controls.Add(search);
        var recentHead = new TableLayoutPanel { Dock = DockStyle.Fill, ColumnCount = 2, RowCount = 1, AutoSize = true };
        recentHead.ColumnStyles.Add(new ColumnStyle(SizeType.Percent, 100));
        recentHead.ColumnStyles.Add(new ColumnStyle(SizeType.AutoSize));
        var recentTitle = new Label { Text = "RECENT", AutoSize = true, ForeColor = Muted, Font = new Font("Segoe UI", 9, FontStyle.Bold), Margin = new Padding(2, 4, 0, 4) };
        recentHead.Controls.Add(recentTitle, 0, 0);
        recentHead.Controls.Add(refreshButton, 1, 0);
        grid.Controls.Add(brand, 0, 0);
        grid.Controls.Add(newSide, 0, 1);
        grid.Controls.Add(searchBox, 0, 2);
        grid.Controls.Add(recentHead, 0, 3);
        grid.Controls.Add(recent, 0, 4);
        grid.Controls.Add(sidebarProject, 0, 5);
        grid.Controls.Add(statusLabel, 0, 6);
        sidebar.Controls.Add(grid);
    }

    void BuildEmpty()
    {
        var center = new TableLayoutPanel { Dock = DockStyle.Fill, ColumnCount = 1, RowCount = 4, AutoSize = false, BackColor = Bg };
        center.RowStyles.Add(new RowStyle(SizeType.Percent, 50));
        center.RowStyles.Add(new RowStyle(SizeType.AutoSize));
        center.RowStyles.Add(new RowStyle(SizeType.AutoSize));
        center.RowStyles.Add(new RowStyle(SizeType.Percent, 50));
        var stack = new FlowLayoutPanel { AutoSize = true, FlowDirection = FlowDirection.TopDown, WrapContents = false, Anchor = AnchorStyles.None, BackColor = Bg };
        stack.Controls.Add(emptyTitle);
        stack.Controls.Add(emptyText);
        stack.Controls.Add(emptyProject);
        center.Controls.Add(stack, 0, 1);
        empty.Controls.Add(center);
    }

    void ApplyResponsive()
    {
        var wasWide = wide;
        wide = ClientSize.Width >= 790;
        if (wide != wasWide) sidebarOpen = wide;
        var show = wide || sidebarOpen;
        body.ColumnStyles[0].Width = show ? 244 : 0;
        sidebar.Visible = show;
        if (reportsMode) UpdateVisibility();
    }

    void UpdateProjectLabels()
    {
        var name = folder == null ? "Choose project…" : Path.GetFileName(folder);
        if (string.IsNullOrEmpty(name)) name = folder ?? "Choose project…";
        sidebarProject.Text = "📁  " + name;
        composerProject.Text = "📁  " + name + "  ▾";
        emptyProject.Visible = BridgeReady && folder == null;
        emptyText.Text = !BridgeReady ? "Run npm run desktop in the NEXUS folder to connect NEXUS."
            : folder == null ? "Choose a trusted folder to load conversations and project context."
            : "Ask NEXUS about this project in plan mode.";
        tips.SetToolTip(emptyTitle, "Plan a change, ask a question or explore this project.");
    }

    void UpdatePlanner()
    {
        if (planner == null) { plannerLabel.Text = ""; return; }
        var parts = new List<string> { planner.cli };
        if (!string.IsNullOrEmpty(planner.model)) parts.Add(planner.model);
        if (!string.IsNullOrEmpty(planner.effort)) parts.Add(planner.effort);
        plannerLabel.Text = string.Join(" · ", parts);
    }

    void UpdateButtons()
    {
        newButton.Enabled = !busy;
        reportsButton.Enabled = !busy;
        refreshButton.Enabled = !busy && folder != null;
        sidebarProject.Enabled = !busy;
        composerProject.Enabled = !busy && BridgeReady;
        emptyProject.Enabled = !busy;
        composer.Enabled = BridgeReady && !busy;
        sendButton.Enabled = !busy && folder != null && BridgeReady && !string.IsNullOrWhiteSpace(composer.Text);
        progress.Visible = busy;
        progress.Text = busy ? (pendingKind == RequestKind.List ? "Loading conversations…" : "Waiting for the planner…") : "";
    }

    void ShowIssue(string text)
    {
        issue.Text = text;
        issue.Visible = !string.IsNullOrWhiteSpace(text);
    }

    void UpdateVisibility()
    {
        reports.Visible = reportsMode;
        empty.Visible = !reportsMode && turns.Count == 0 && !pendingSendVisible;
        thread.Visible = !reportsMode && (turns.Count > 0 || pendingSendVisible);
        titleLabel.Text = reportsMode ? "Reports" : CurrentTitle;
        reportsButton.Text = reportsMode ? "Back to chat" : "Reports";
    }

    string CurrentTitle
    {
        get
        {
            if (session == null) return "New chat";
            return sessions.FirstOrDefault(s => s.id == session)?.title ?? "Conversation";
        }
    }

    bool pendingSendVisible;
    string pendingQuestion = "";
    RequestKind pendingKind;

    void StartChat()
    {
        if (busy) return;
        session = null;
        turns = [];
        pendingSendVisible = false;
        pendingQuestion = "";
        reportsMode = false;
        ShowIssue("");
        SetComposerText(drafts.TryGetValue("new", out var draft) ? draft : "");
        UpdateVisibility();
        UpdateButtons();
        composer.Focus();
        if (folder != null) _ = Run(new ChatRequest(RequestKind.List, null, ""));
    }

    void ToggleReports()
    {
        if (busy) return;
        reportsMode = !reportsMode;
        UpdateVisibility();
        UpdateButtons();
    }

    void ChooseProject()
    {
        if (busy) return;
        using var picker = new FolderBrowserDialog { Description = "Choose a trusted project", UseDescriptionForTitle = true };
        if (picker.ShowDialog(this) != DialogResult.OK) return;
        var chosen = picker.SelectedPath;
        if (chosen == folder) { _ = Run(new ChatRequest(RequestKind.List, null, "")); return; }
        folder = chosen;
        sessions.Clear();
        turns = [];
        session = null;
        planner = null;
        drafts.Clear();
        pendingSendVisible = false;
        pendingQuestion = "";
        reportsMode = false;
        UpdateProjectLabels();
        UpdatePlanner();
        RebuildSessions();
        RebuildMessages();
        UpdateVisibility();
        UpdateButtons();
        _ = Run(new ChatRequest(RequestKind.List, null, ""));
    }

    string KeyFor(string? id) => id ?? "new";

    void SetComposerText(string text)
    {
        if (composer.Text == text) return;
        composer.Text = text;
        composer.SelectionStart = composer.TextLength;
    }

    async Task Send()
    {
        if (busy || folder == null || string.IsNullOrWhiteSpace(composer.Text)) return;
        var text = composer.Text.Trim();
        var target = session;
        // Clear the draft now; if the request fails, restore it for the same conversation.
        drafts[KeyFor(target)] = "";
        SetComposerText("");
        pendingSendVisible = true;
        pendingQuestion = text;
        pendingKind = RequestKind.Send;
        RebuildMessages();
        UpdateVisibility();
        try { await Run(new ChatRequest(RequestKind.Send, target, text)); }
        finally { pendingSendVisible = false; pendingQuestion = ""; UpdateVisibility(); }
        if (issue.Visible)
        {
            drafts[KeyFor(target)] = text;
            SetComposerText(text);
        }
    }

    async Task Run(ChatRequest request)
    {
        if (busy || folder == null) return;
        busy = true;
        pendingKind = request.Kind;
        ShowIssue("");
        UpdateButtons();
        try
        {
            var answer = await Query(folder, request);
            sessions.Clear();
            sessions.AddRange(answer.sessions ?? []);
            planner = answer.planner;
            UpdatePlanner();
            RebuildSessions();
            if (request.Kind == RequestKind.List) return;
            if (request.Kind == RequestKind.Send) drafts[request.Session == null ? "new" : request.Session] = "";
            session = answer.id;
            turns = answer.messages ?? [];
            if (answer.id == null) { session = null; turns = []; }
            SetComposerText(drafts.TryGetValue(KeyFor(session), out var draft) ? draft : "");
            RebuildMessages();
            UpdateVisibility();
            composer.Focus();
        }
        catch (Exception error)
        {
            ShowIssue(error.Message);
            if (request.Kind == RequestKind.Send && request.Session == null) drafts["new"] = request.Text;
        }
        finally
        {
            busy = false;
            UpdateButtons();
            RebuildSessions();
        }
    }

    async Task<ChatResponse> Query(string root, ChatRequest request)
    {
        var node = Environment.GetEnvironmentVariable("NEXUS_DESKTOP_NODE") ?? throw new InvalidOperationException("Launch with npm run desktop to connect the CLI.");
        var cli = Environment.GetEnvironmentVariable("NEXUS_DESKTOP_CLI") ?? throw new InvalidOperationException("Launch with npm run desktop to connect the CLI.");
        var start = new ProcessStartInfo(node)
        {
            WorkingDirectory = root, UseShellExecute = false, CreateNoWindow = true,
            RedirectStandardInput = true, RedirectStandardOutput = true, RedirectStandardError = true,
            StandardInputEncoding = new UTF8Encoding(false), StandardOutputEncoding = Encoding.UTF8, StandardErrorEncoding = Encoding.UTF8,
        };
        start.ArgumentList.Add(cli);
        start.ArgumentList.Add("chat");
        start.ArgumentList.Add("--json");
        if (request.Kind == RequestKind.List) start.ArgumentList.Add("--list");
        else if (request.Session != null) { start.ArgumentList.Add("--run"); start.ArgumentList.Add(request.Session); }
        using var child = Process.Start(start) ?? throw new InvalidOperationException("Cannot launch NEXUS");
        var outputTask = child.StandardOutput.ReadToEndAsync();
        var errorTask = child.StandardError.ReadToEndAsync();
        await child.StandardInput.WriteAsync(request.Kind == RequestKind.Send ? request.Text : "");
        child.StandardInput.Close();
        await child.WaitForExitAsync();
        var output = await outputTask;
        var errors = await errorTask;
        if (child.ExitCode != 0) throw new InvalidOperationException(string.IsNullOrWhiteSpace(errors) ? $"NEXUS exited with code {child.ExitCode}" : errors.Trim());
        return JsonSerializer.Deserialize<ChatResponse>(output, JsonOptions) ?? throw new InvalidDataException("Missing response");
    }

    string RelativeTime(double ms)
    {
        var age = DateTimeOffset.UtcNow - DateTimeOffset.FromUnixTimeMilliseconds((long)ms);
        if (age.TotalSeconds < 60) return "just now";
        if (age.TotalMinutes < 60) return $"{(int)age.TotalMinutes}m ago";
        if (age.TotalHours < 24) return $"{(int)age.TotalHours}h ago";
        if (age.TotalDays < 7) return $"{(int)age.TotalDays}d ago";
        return DateTimeOffset.FromUnixTimeMilliseconds((long)ms).ToLocalTime().ToString("MMM d");
    }

    void RebuildSessions()
    {
        var query = search.Text.Trim();
        var matches = query.Length == 0 ? sessions : sessions.Where(s => s.title.Contains(query, StringComparison.OrdinalIgnoreCase)).ToList();
        recent.SuspendLayout();
        recent.Controls.Clear();
        int width = Math.Max(160, recent.ClientSize.Width - 22);
        if (matches.Count == 0)
        {
            var note = new Label { Text = folder == null ? "Select a project to see its chats." : query.Length == 0 ? "No saved conversations" : "No matching conversations",
                AutoSize = true, MaximumSize = new Size(width, 0), ForeColor = Muted, Margin = new Padding(2, 4, 0, 4) };
            recent.Controls.Add(note);
        }
        foreach (var chat in matches)
        {
            var item = new Button
            {
                Text = chat.title + "\r\n" + RelativeTime(chat.updated), Width = width, Height = 54, TextAlign = ContentAlignment.MiddleLeft,
                FlatStyle = FlatStyle.Flat, BackColor = session == chat.id && !reportsMode ? Color.FromArgb(210, 226, 248) : Color.Transparent,
                Enabled = !busy, Padding = new Padding(6, 0, 6, 0),
            };
            item.FlatAppearance.BorderSize = 0;
            tips.SetToolTip(item, chat.title);
            var id = chat.id;
            item.Click += async (_, _) => await Run(new ChatRequest(RequestKind.Read, id, ""));
            recent.Controls.Add(item);
        }
        recent.ResumeLayout();
    }

    void RebuildMessages()
    {
        if (reportsMode) return;
        messages.SuspendLayout();
        messages.Controls.Clear();
        var width = Math.Max(280, thread.ClientSize.Width - 42);
        foreach (var turn in turns)
        {
            AddQuestion(turn.question, width);
            AddAnswer(turn, width);
        }
        if (pendingSendVisible && !string.IsNullOrEmpty(pendingQuestion))
            AddQuestion(pendingQuestion, width);
        messages.ResumeLayout();
        thread.AutoScrollPosition = new Point(0, thread.VerticalScroll.Maximum);
    }

    void AddQuestion(string text, int width)
    {
        int max = Math.Min(width - 24, 620);
        using var measureFont = new Font("Segoe UI", 10.5f);
        var textSize = TextRenderer.MeasureText(text, measureFont, new Size(max - 24, int.MaxValue), TextFormatFlags.WordBreak | TextFormatFlags.TextBoxControl);
        var label = new Label
        {
            AutoSize = false, Text = text, MaximumSize = new Size(max, 0), BackColor = Bubble, ForeColor = Color.FromArgb(24, 30, 40),
            Padding = new Padding(12, 9, 12, 9), Font = measureFont, UseMnemonic = false,
            Size = new Size(Math.Min(max, textSize.Width + 28), textSize.Height + 22),
        };
        var row = new Panel { Width = width, Height = label.Height, Margin = new Padding(0, 0, 0, 8), BackColor = Bg };
        label.Location = new Point(Math.Max(0, row.Width - label.Width), 0);
        row.Controls.Add(label);
        messages.Controls.Add(row);
    }

    void AddAnswer(ChatTurn turn, int width)
    {
        var info = new List<string> { turn.agent };
        if (!string.IsNullOrEmpty(turn.model) && !turn.agent.Contains(turn.model)) info.Add(turn.model);
        if (turn.durationMs != null) info.Add((turn.durationMs.Value / 1000).ToString("0.0") + "s");
        if (turn.failed == true) info.Add("Failed");
        var header = new Label
        {
            Text = string.Join(" · ", info), AutoSize = true, Font = new Font("Segoe UI", 10.5f, FontStyle.Bold),
            ForeColor = turn.failed == true ? Color.FromArgb(180, 35, 24) : Color.FromArgb(24, 30, 40),
            Margin = new Padding(4, 4, 0, 2), UseMnemonic = false,
        };
        messages.Controls.Add(header);
        var body = new TextBox
        {
            Multiline = true, ReadOnly = true, BorderStyle = BorderStyle.None, BackColor = Bg, ForeColor = Color.FromArgb(24, 30, 40),
            Font = new Font("Segoe UI", 10.5f), Width = Math.Max(240, width - 8), TabStop = false, ShortcutsEnabled = true,
            Text = turn.reply, Margin = new Padding(4, 0, 0, 16), ScrollBars = ScrollBars.None,
        };
        var measured = TextRenderer.MeasureText(turn.reply + " ", body.Font, new Size(Math.Max(100, body.Width - 6), int.MaxValue), TextFormatFlags.WordBreak | TextFormatFlags.TextBoxControl);
        body.Height = Math.Max(24, measured.Height + 8);
        messages.Controls.Add(body);
    }

    protected override bool ProcessCmdKey(ref Message msg, Keys keyData)
    {
        if (keyData == (Keys.Control | Keys.K) && !busy)
        {
            if (!sidebar.Visible) { sidebarOpen = true; ApplyResponsive(); }
            search.Focus();
            return true;
        }
        if (keyData == (Keys.Control | Keys.Shift | Keys.N))
        {
            StartChat();
            return true;
        }
        return base.ProcessCmdKey(ref msg, keyData);
    }
}
