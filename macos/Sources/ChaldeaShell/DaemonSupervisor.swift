import Foundation
import os

package struct DaemonConnection: Equatable, Sendable {
    package let url: URL
    package let owned: Bool

    package init(url: URL, owned: Bool) {
        self.url = url
        self.owned = owned
    }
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

    var isLockContention: Bool {
        guard case .failed(let message) = self else { return false }
        return message.contains("another daemon is using")
    }
}

@MainActor
package final class DaemonSupervisor {
    private static let startTimeout: Duration = .seconds(30)
    private static let killTimeout: DispatchTimeInterval = .seconds(2)
    private static let errorTimeout: Duration = .milliseconds(250)

    private struct Child {
        let process: Process
        let output: Pipe
        let exited: DispatchSemaphore
        var isReady = false
    }

    private let environment: [String: String]
    private let bundle: URL
    private let executable: URL?
    private let stopTimeout: DispatchTimeInterval
    private var child: Child?
    var onUnexpectedExit: () -> Void = {}

    package init(
        environment: [String: String],
        bundle: URL = Bundle.main.bundleURL,
        executable: URL? = Bundle.main.executableURL,
        stopTimeout: DispatchTimeInterval = .seconds(12)
    ) {
        self.stopTimeout = stopTimeout
        self.environment = environment
        self.bundle = bundle
        self.executable = executable
    }

    var isRunning: Bool { child?.process.isRunning ?? false }

    package var processIdentifier: pid_t? { child?.process.processIdentifier }

    var dataDirectory: URL {
        if let path = environment["CHALDEA_DATA_DIR"], !path.isEmpty {
            return URL(fileURLWithPath: path)
        }
        return FileManager.default.homeDirectoryForCurrentUser
            .appendingPathComponent(".local/share/chaldea")
    }

    package func connect() async throws -> DaemonConnection {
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

    package func stop() {
        guard let child else { return }
        self.child = nil
        guard child.process.isRunning else { return }
        child.process.terminate()
        if child.exited.wait(timeout: .now() + stopTimeout) == .timedOut {
            kill(child.process.processIdentifier, SIGKILL)
            _ = child.exited.wait(timeout: .now() + Self.killTimeout)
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
        guard let url = DaemonEndpoint.published(in: dataDirectory)?.url,
            await DaemonHealth.answers(url)
        else { return nil }
        return url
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
        process.terminationHandler = { [weak self] process in
            exited.signal()
            let identifier = process.processIdentifier
            Task { @MainActor in self?.childDidExit(identifier) }
        }
        try process.run()
        child = Child(process: process, output: output, exited: exited)
        log.relay(errors.fileHandleForReading)

        let line = await readOutput(
            of: output.fileHandleForReading, timeout: Self.startTimeout
        ) { $0.contains(UInt8(ascii: "\n")) }
        let address = String(decoding: line, as: UTF8.self).trimmingCharacters(in: .newlines)
        guard let url = URL(string: address), DaemonEndpoint.isCapability(url), process.isRunning
        else {
            stop()
            throw DaemonError.failed(await log.text(within: Self.errorTimeout))
        }
        child?.isReady = true
        return url
    }

    private func childDidExit(_ identifier: pid_t) {
        guard let child, child.isReady, child.process.processIdentifier == identifier else { return }
        self.child = nil
        onUnexpectedExit()
    }
}

private final class ErrorLog: Sendable {
    private struct State {
        var tail = Data()
        var isFinished = false
    }

    private static let limit = 4096

    private let state = OSAllocatedUnfairLock(initialState: State())

    func relay(_ handle: FileHandle) {
        handle.readabilityHandler = { [state] handle in
            let content = handle.availableData
            guard !content.isEmpty else {
                handle.readabilityHandler = nil
                state.withLock { $0.isFinished = true }
                return
            }
            try? FileHandle.standardError.write(contentsOf: content)
            state.withLock { $0.tail = Data(($0.tail + content).suffix(Self.limit)) }
        }
    }

    func text(within limit: Duration) async -> String {
        let deadline = ContinuousClock.now + limit
        while !state.withLock({ $0.isFinished }), .now < deadline {
            try? await Task.sleep(for: .milliseconds(10))
        }
        return state.withLock { String(decoding: $0.tail, as: UTF8.self) }
            .trimmingCharacters(in: .whitespacesAndNewlines)
    }
}
