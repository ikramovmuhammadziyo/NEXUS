import SwiftUI
import UniformTypeIdentifiers
import WebKit

@main
struct NexusReports: App {
    var body: some Scene {
        WindowGroup("NEXUS") {
            ChatWindow()
                .frame(minWidth: 500, minHeight: 400)
        }
        .defaultSize(width: 1080, height: 740)
    }
}

struct ReportWindow: View {
    @State private var document = ""
    @State private var title = "NEXUS Reports"
    @State private var problem: String?

    var body: some View {
        Group {
            if document.isEmpty {
                VStack(spacing: 14) {
                    Image(systemName: "doc.text").font(.largeTitle)
                    Text("Open a NEXUS report").font(.title2)
                    Text("/export chat demo.html").font(.body.monospaced()).textSelection(.enabled)
                    Button("Open HTML…", action: choose)
                }
            } else {
                ReportView(html: document)
            }
        }
        .navigationTitle(title)
        .toolbar {
            Button(action: choose) { Label("Open HTML", systemImage: "folder") }
                .keyboardShortcut("o")
        }
        .alert("Cannot open report", isPresented: Binding(
            get: { problem != nil }, set: { if !$0 { problem = nil } }
        )) { Button("OK") {} } message: { Text(problem ?? "") }
    }

    private func choose() {
        let picker = NSOpenPanel()
        picker.allowedContentTypes = [.html]
        guard picker.runModal() == .OK, let url = picker.url else { return }
        do {
            let info = try url.resourceValues(forKeys: [.fileSizeKey, .isRegularFileKey])
            guard info.isRegularFile == true, let size = info.fileSize, size <= 16 * 1024 * 1024 else {
                problem = "Choose a local HTML report up to 16 MiB."
                return
            }
            let html = try String(contentsOf: url, encoding: .utf8)
            guard html.hasPrefix("<!doctype html>"), html.contains("<title>NEXUS ") else {
                problem = "Choose an HTML file exported by NEXUS."
                return
            }
            title = url.lastPathComponent
            document = html
        } catch {
            problem = error.localizedDescription
        }
    }
}

struct ReportView: NSViewRepresentable {
    let html: String

    func makeCoordinator() -> Coordinator { Coordinator() }

    func makeNSView(context: Context) -> WKWebView {
        let config = WKWebViewConfiguration()
        config.websiteDataStore = .nonPersistent()
        config.defaultWebpagePreferences.allowsContentJavaScript = false
        let view = WKWebView(frame: .zero, configuration: config)
        view.navigationDelegate = context.coordinator
        return view
    }

    func updateNSView(_ view: WKWebView, context: Context) {
        guard context.coordinator.previous != html else { return }
        context.coordinator.previous = html
        let policy = "<meta http-equiv=\"Content-Security-Policy\" content=\"default-src 'none'; style-src 'unsafe-inline'; base-uri 'none'; form-action 'none'\">"
        view.loadHTMLString("<!doctype html>" + policy + html.dropFirst("<!doctype html>".count), baseURL: nil)
    }

    final class Coordinator: NSObject, WKNavigationDelegate {
        var previous = ""
        func webView(_ webView: WKWebView, decidePolicyFor action: WKNavigationAction,
                     decisionHandler: @escaping (WKNavigationActionPolicy) -> Void) {
            let address = action.request.url?.absoluteString ?? ""
            decisionHandler(address == "about:blank" || address.hasPrefix("about:blank#") ? .allow : .cancel)
        }
    }
}
