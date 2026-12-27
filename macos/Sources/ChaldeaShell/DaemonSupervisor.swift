import Foundation
import os

struct DaemonConnection: Equatable, Sendable {
    let url: URL
    let owned: Bool
}

enum DaemonError: LocalizedError, Equatable {
    case invalidURL(String)
    case missingBinary
    case failed(String)

    var errorDescription: String? {
        switch self {
        case .invalidURL(let value): "CHALDEA_URL is not an HTTP URL: \(value)"
        case .missingBinary: "The chaldea daemon could not be found."
        case .failed(let output): output.isEmpty ? "The chaldea daemon did not start." : output
        }
    }
}

@MainActor
final class DaemonSupervisor {
    private static let startTimeout: Duration = .seconds(30)
    private static let probeTimeout: TimeInterval = 2
    private static let stopTimeout: DispatchTimeInterval = .seconds(5)

    private struct Child {
        let process: Process
        let output: Pipe
        let exited: DispatchSemaphore
    }

    private struct Endpoint: Decodable {
        let url: URL
    }

    private let environment: [String: String]
    private let bundle: URL
    private let executable: URL?
    private var child: Child?

    init(
        environment: [String: String],
        bundle: URL = Bundle.main.bundleURL,
        executable: URL? = Bundle.main.executableURL
    ) {
        self.environment = environment
        self.bundle = bundle
        self.executable = executable
    }

    var processIdentifier: pid_t? { child?.process.processIdentifier }

    var dataDirectory: URL {
        if let path = environment["CHALDEA_DATA_DIR"], !path.isEmpty {
            return URL(fileURLWithPath: path)
        }
        return FileManager.default.homeDirectoryForCurrentUser
            .appendingPathComponent(".local/share/chaldea")
    }

    func connect() async throws -> DaemonConnection {
        if let value = environment["CHALDEA_URL"], !value.isEmpty {
            guard let url = URL(string: value), url.host() != nil,
                ["http", "https"].contains(url.scheme)
            else { throw DaemonError.invalidURL(value) }
            return DaemonConnection(url: url, owned: false)
        }
        if let url = await runningDaemon() {
            return DaemonConnection(url: url, owned: false)
        }
        do {
            return DaemonConnection(url: try await spawn(), owned: true)
        } catch {
            guard let url = await runningDaemon() else { throw error }
            return DaemonConnection(url: url, owned: false)
        }
    }

    func stop() {
        guard let child else { return }
        self.child = nil
        guard child.process.isRunning else { return }
        child.process.terminate()
        if child.exited.wait(timeout: .now() + Self.stopTimeout) == .timedOut {
            kill(child.process.processIdentifier, SIGKILL)
            child.exited.wait()
        }
    }

    func daemonBinary() -> URL? {
        if let path = environment["CHALDEA_DAEMON_BIN"], !path.isEmpty {
            return URL(fileURLWithPath: path)
        }
        let directories = (environment["PATH"] ?? "").split(separator: ":")
            .filter { $0.hasPrefix("/") }
            .map { URL(fileURLWithPath: String($0)) }
        return ([bundle.appendingPathComponent("Contents/Helpers")] + directories)
            .map { $0.appendingPathComponent("chaldea") }
            .first {
                FileManager.default.isExecutableFile(atPath: $0.path) && !isThisExecutable($0)
            }
    }

    // The default macOS file system ignores case, so "chaldea" can name the app itself.
    private func isThisExecutable(_ candidate: URL) -> Bool {
        guard let executable else { return false }
        let identity = { (url: URL) in
            try? url.resolvingSymlinksInPath()
                .resourceValues(forKeys: [.fileResourceIdentifierKey]).fileResourceIdentifier
        }
        guard let own = identity(executable), let other = identity(candidate) else { return false }
        return own.isEqual(other)
    }

    private func runningDaemon() async -> URL? {
        let path = dataDirectory.appendingPathComponent("daemon.json")
        guard
            let content = try? Data(contentsOf: path),
            let url = try? JSONDecoder().decode(Endpoint.self, from: content).url,
            url.scheme == "http",
            ["127.0.0.1", "::1"].contains(url.host()),
            await Self.answers(url)
        else { return nil }
        return url
    }

    static func answers(_ url: URL) async -> Bool {
        let configuration = URLSessionConfiguration.ephemeral
        configuration.timeoutIntervalForRequest = probeTimeout
        configuration.connectionProxyDictionary = [:]
        let session = URLSession(configuration: configuration)
        defer { session.finishTasksAndInvalidate() }
        guard let (_, response) = try? await session.data(from: url) else { return false }
        return (response as? HTTPURLResponse)?.statusCode == 200
    }

    private func spawn() async throws -> URL {
        guard let binary = daemonBinary() else { throw DaemonError.missingBinary }
        let process = Process()
        let output = Pipe()
        let errors = Pipe()
        let log = ErrorLog()
        let exited = DispatchSemaphore(value: 0)
        process.executableURL = binary
        process.environment = environment
        process.currentDirectoryURL = FileManager.default.homeDirectoryForCurrentUser
        process.standardInput = FileHandle.nullDevice
        process.standardOutput = output
        process.standardError = errors
        process.terminationHandler = { _ in exited.signal() }
        try process.run()
        child = Child(process: process, output: output, exited: exited)
        log.relay(errors.fileHandleForReading)

        let line = await readOutput(
            of: output.fileHandleForReading, timeout: Self.startTimeout
        ) { $0.contains(UInt8(ascii: "\n")) }
        let address = String(decoding: line, as: UTF8.self).trimmingCharacters(in: .newlines)
        guard let url = URL(string: address), url.scheme == "http" else {
            stop()
            throw DaemonError.failed(await log.finished())
        }
        return url
    }
}

private final class ErrorLog: Sendable {
    private static let limit = 4096

    private let tail = OSAllocatedUnfairLock(initialState: Data())
    private let ended = AsyncStream<Void>.makeStream()

    func relay(_ handle: FileHandle) {
        handle.readabilityHandler = { [self] handle in
            let content = handle.availableData
            guard !content.isEmpty else {
                handle.readabilityHandler = nil
                ended.continuation.finish()
                return
            }
            try? FileHandle.standardError.write(contentsOf: content)
            tail.withLock { $0 = Data(($0 + content).suffix(Self.limit)) }
        }
    }

    func finished() async -> String {
        for await _ in ended.stream {}
        return tail.withLock { String(decoding: $0, as: UTF8.self) }
            .trimmingCharacters(in: .whitespacesAndNewlines)
    }
}
