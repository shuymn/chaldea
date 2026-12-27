import AppKit
import Network

@testable import ChaldeaShell

let daemonBinary = ProcessInfo.processInfo.environment["CHALDEA_DAEMON_BIN"]

struct TemporaryDirectory {
    let url: URL

    init() throws {
        url = FileManager.default.temporaryDirectory
            .appendingPathComponent("chaldea-shell-\(UUID().uuidString)")
        try FileManager.default.createDirectory(at: url, withIntermediateDirectories: true)
    }

    func script(_ name: String, _ body: String) throws -> URL {
        let file = url.appendingPathComponent(name)
        try Data("#!/bin/sh\n\(body)\n".utf8).write(to: file)
        try FileManager.default.setAttributes([.posixPermissions: 0o755], ofItemAtPath: file.path)
        return file
    }

    func remove() {
        try? FileManager.default.removeItem(at: url)
    }
}

@MainActor
func keyPress(
    _ characters: String, _ modifiers: NSEvent.ModifierFlags = .command
) -> NSEvent {
    NSEvent.keyEvent(
        with: .keyDown, location: .zero, modifierFlags: modifiers, timestamp: 0, windowNumber: 0,
        context: nil, characters: characters.lowercased(), charactersIgnoringModifiers: characters,
        isARepeat: false, keyCode: 0)!
}

let exampleCapability = "_cap_0123456789abcdef0123456789abcdef"

final class CannedServer: Sendable {
    let url: URL
    private let listener: NWListener

    init(respondingWith response: String) async throws {
        let listener = try NWListener(using: .tcp, on: .any)
        listener.newConnectionHandler = { connection in
            connection.start(queue: .global())
            connection.receive(minimumIncompleteLength: 1, maximumLength: 1 << 16) { _, _, _, _ in
                connection.send(
                    content: Data(response.utf8), contentContext: .finalMessage,
                    completion: .contentProcessed { _ in connection.cancel() })
            }
        }
        await withCheckedContinuation { continuation in
            listener.stateUpdateHandler = { state in
                if case .ready = state {
                    listener.stateUpdateHandler = nil
                    continuation.resume()
                }
            }
            listener.start(queue: .global())
        }
        self.listener = listener
        let port = listener.port!.rawValue
        url = URL(string: "http://127.0.0.1:\(port)/\(exampleCapability)/")!
    }

    deinit {
        listener.cancel()
    }

    static func page(_ status: String, _ headers: [String], _ body: String = "") -> String {
        ([
            "HTTP/1.1 \(status)", "Content-Length: \(body.utf8.count)", "Connection: close",
        ] + headers + ["", body]).joined(separator: "\r\n")
    }
}

struct TimeoutError: Error {
    let subject: String
}

@MainActor
func wait(
    for subject: String, timeout: Duration = .seconds(20), until condition: () async throws -> Bool
) async throws {
    let deadline = ContinuousClock.now + timeout
    while try await !condition() {
        guard .now < deadline else { throw TimeoutError(subject: subject) }
        try await Task.sleep(for: .milliseconds(20))
    }
}

extension NSColor {
    func isClose(to other: NSColor) -> Bool {
        zip(components, other.components).allSatisfy { abs($0 - $1) < 0.01 }
    }

    private var components: [CGFloat] {
        [redComponent, greenComponent, blueComponent, alphaComponent]
    }
}
