import Foundation

struct SavedChat: Decodable, Identifiable {
    let id: String
    let title: String
    let updated: Double
}

struct ChatTurn: Decodable {
    let question: String
    let agent: String
    let reply: String
    let model: String?
    let failed: Bool?
    let durationMs: Double?
}

struct Planner: Decodable {
    let cli: String
    let model: String?
    let effort: String?
}

struct ChatResponse: Decodable {
    let id: String?
    let messages: [ChatTurn]?
    let sessions: [SavedChat]
    let planner: Planner
}

enum ChatRequest {
    case list
    case read(String)
    case send(String?, String)

    var arguments: [String] {
        switch self {
        case .list: return ["--list"]
        case .read(let id), .send(.some(let id), _): return ["--run", id]
        case .send(nil, _): return []
        }
    }

    var input: String {
        if case .send(_, let text) = self { return text }
        return ""
    }
}

func query(_ folder: URL, _ request: ChatRequest) async throws -> ChatResponse {
    try await Task.detached {
        let env = ProcessInfo.processInfo.environment
        guard let node = env["NEXUS_DESKTOP_NODE"], let cli = env["NEXUS_DESKTOP_CLI"] else {
            throw NSError(domain: "NEXUS", code: 1, userInfo: [
                NSLocalizedDescriptionKey: "Launch with npm run desktop to connect the CLI."
            ])
        }
        let process = Process()
        process.executableURL = URL(fileURLWithPath: node)
        process.currentDirectoryURL = folder
        process.arguments = [cli, "chat", "--json"] + request.arguments
        let input = Pipe(), output = Pipe(), errors = Pipe()
        process.standardInput = input
        process.standardOutput = output
        process.standardError = errors
        try process.run()
        let diagnostics = Task.detached { errors.fileHandleForReading.readDataToEndOfFile() }
        try input.fileHandleForWriting.write(contentsOf: Data(request.input.utf8))
        try input.fileHandleForWriting.close()
        let data = output.fileHandleForReading.readDataToEndOfFile()
        process.waitUntilExit()
        let stderr = await diagnostics.value
        guard process.terminationStatus == 0 else {
            throw NSError(domain: "NEXUS", code: 2, userInfo: [
                NSLocalizedDescriptionKey: String(decoding: stderr, as: UTF8.self)
            ])
        }
        return try JSONDecoder().decode(ChatResponse.self, from: data)
    }.value
}
