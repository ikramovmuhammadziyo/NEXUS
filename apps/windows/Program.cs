using System.Text;
using Microsoft.Web.WebView2.Core;
using Microsoft.Web.WebView2.WinForms;

namespace NexusReports;

internal static class Program
{
    [STAThread]
    static void Main()
    {
        Application.SetHighDpiMode(HighDpiMode.PerMonitorV2);
        ApplicationConfiguration.Initialize();
        Application.Run(new ChatWindow());
    }
}

/// <summary>Offline HTML viewer. The page runs no scripts, loads no network resources and cannot navigate away.</summary>
sealed class ReportView : UserControl
{
    const string Origin = "https://nexus.invalid/";
    readonly WebView2 browser = new() { Dock = DockStyle.Fill };
    readonly Button open = new() { Text = "Open HTML…", Dock = DockStyle.Left, Width = 150, Enabled = false };
    readonly Panel top = new() { Dock = DockStyle.Top, Height = 42, Padding = new Padding(8) };
    readonly Label location = new() { Dock = DockStyle.Fill, Text = "Choose a NEXUS HTML report (up to 16 MiB).", TextAlign = ContentAlignment.MiddleLeft, AutoEllipsis = true };
    string address = Origin;
    byte[] report = [];
    bool ready;
    Task? initializing;

    public ReportView()
    {
        BackColor = Color.White;
        top.Controls.Add(location);
        top.Controls.Add(open);
        Controls.Add(browser);
        Controls.Add(top);
        open.Click += (_, _) => Choose();
        VisibleChanged += async (_, _) => { if (Visible) await Initialize(); };
        Load += async (_, _) => await Initialize();
    }

    Task Initialize() => initializing ??= InitializeCore();

    async Task InitializeCore()
    {
        try
        {
            var data = Path.Combine(Environment.GetFolderPath(Environment.SpecialFolder.LocalApplicationData), "NexusReports");
            var env = await CoreWebView2Environment.CreateAsync(null, data);
            await browser.EnsureCoreWebView2Async(env);
            var web = browser.CoreWebView2;
            web.Settings.IsScriptEnabled = false;
            web.Settings.IsWebMessageEnabled = false;
            web.Settings.AreHostObjectsAllowed = false;
            web.NewWindowRequested += (_, e) => e.Handled = true;
            web.NavigationStarting += (_, e) => e.Cancel = e.Uri.Split('#')[0] != address;
            web.AddWebResourceRequestedFilter("*", CoreWebView2WebResourceContext.All);
            web.WebResourceRequested += (_, e) =>
            {
                // Serve the chosen document entirely in memory, including reports over 2 MiB.
                bool allowed = e.Request.Uri.Split('#')[0] == address;
                e.Response = env.CreateWebResourceResponse(allowed ? new MemoryStream(report, false) : null,
                    allowed ? 200 : 403, allowed ? "OK" : "Forbidden",
                    "Content-Type: text/html; charset=utf-8\r\nCache-Control: no-store\r\nContent-Security-Policy: default-src 'none'; style-src 'unsafe-inline'; base-uri 'none'; form-action 'none'");
            };
            ready = true;
            open.Enabled = true;
        }
        catch (Exception error)
        {
            initializing = null;
            location.Text = "WebView2 is unavailable: " + error.Message;
        }
    }

    public void Choose()
    {
        if (!ready) return;
        using var picker = new OpenFileDialog { Filter = "NEXUS reports|*.html;*.htm", RestoreDirectory = true };
        if (picker.ShowDialog(FindForm()) != DialogResult.OK) return;
        try
        {
            using var stream = File.OpenRead(picker.FileName);
            if (stream.Length > 16 * 1024 * 1024) throw new InvalidDataException("Choose a report up to 16 MiB.");
            var bytes = new byte[checked((int)stream.Length)];
            stream.ReadExactly(bytes);
            var html = new UTF8Encoding(false, true).GetString(bytes);
            if (!html.StartsWith("<!doctype html>", StringComparison.Ordinal) || !html.Contains("<title>NEXUS "))
                throw new InvalidDataException("Choose an HTML report exported by NEXUS.");
            report = bytes;
            address = Origin + Guid.NewGuid().ToString("N");
            browser.CoreWebView2.Navigate(address);
            location.Text = Path.GetFileName(picker.FileName);
        }
        catch (Exception error) when (error is IOException or UnauthorizedAccessException or InvalidDataException or DecoderFallbackException)
        {
            MessageBox.Show(FindForm(), error.Message, "Cannot open report");
        }
    }

    protected override bool ProcessCmdKey(ref Message msg, Keys keyData)
    {
        if (keyData != (Keys.Control | Keys.O) || !open.Enabled) return base.ProcessCmdKey(ref msg, keyData);
        Choose();
        return true;
    }
}
