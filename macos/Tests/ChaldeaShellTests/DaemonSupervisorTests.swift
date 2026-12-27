import Foundation
import Testing

@testable import ChaldeaShell

private let daemonBinary = ProcessInfo.processInfo.environment["CHALDEA_DAEMON_BIN"]

@MainActor
@Suite(.serialized)
struct DaemonSupervisorTests {
    private let directory: TemporaryDirectory
    private let bundle: URL

    init() throws {
        directory = try TemporaryDirectory()
        bundle = directory.url.appendingPathComponent("Example.app")
    }

    private func supervisor(_ environment: [String: String]) -> DaemonSupervisor {
        let isolated = [
            "CHALDEA_DATA_DIR": directory.url.appendingPathComponent("data").path,
            "CHALDEA_CONFIG_DIR": directory.url.appendingPathComponent("config").path,
            "HOME": directory.url.path,
            "PATH": "/usr/bin:/bin",
        ]
        return DaemonSupervisor(
            environment: isolated.merging(environment) { $1 }, bundle: bundle, executable: nil)
    }

    @Test func anExplicitURLIsUsedDirectly() async throws {
        defer { directory.remove() }
        let url = "http://127.0.0.1:1/_cap_example/"
        #expect(
            try await supervisor(["CHALDEA_URL": url]).connect()
                == DaemonConnection(url: URL(string: url)!, owned: false))
        await #expect(throws: DaemonError.invalidURL("example")) {
            try await supervisor(["CHALDEA_URL": "example"]).connect()
        }
    }

    @Test func theBundledDaemonIsPreferredToThePath() throws {
        defer { directory.remove() }
        let helpers = bundle.appendingPathComponent("Contents/Helpers")
        let path = directory.url.appendingPathComponent("bin")
        for location in [helpers, path] {
            try FileManager.default.createDirectory(at: location, withIntermediateDirectories: true)
        }
        #expect(supervisor(["PATH": "relative:\(path.path)"]).daemonBinary() == nil)
        let installed = path.appendingPathComponent("chaldea")
        #expect(FileManager.default.createFile(
            atPath: installed.path, contents: nil, attributes: [.posixPermissions: 0o755]))
        #expect(supervisor(["PATH": path.path]).daemonBinary()?.path == installed.path)
        let bundled = helpers.appendingPathComponent("chaldea")
        #expect(FileManager.default.createFile(
            atPath: bundled.path, contents: nil, attributes: [.posixPermissions: 0o755]))
        #expect(supervisor(["PATH": path.path]).daemonBinary()?.path == bundled.path)
        #expect(supervisor(["CHALDEA_DAEMON_BIN": "/chosen"]).daemonBinary()?.path == "/chosen")
    }

    @Test func theAppNeverStartsItself() throws {
        defer { directory.remove() }
        let app = try directory.script("Chaldea", "exit 0")
        let link = directory.url.appendingPathComponent("bin")
        try FileManager.default.createDirectory(at: link, withIntermediateDirectories: true)
        try FileManager.default.createSymbolicLink(
            at: link.appendingPathComponent("chaldea"), withDestinationURL: app)
        let supervisor = DaemonSupervisor(
            environment: ["PATH": "\(directory.url.path):\(link.path)"], bundle: bundle,
            executable: app)
        #expect(supervisor.daemonBinary() == nil)
    }

    @Test func aFailedStartReportsWhatTheDaemonWrote() async throws {
        defer { directory.remove() }
        let binary = try directory.script("daemon", "echo 'chaldea: broken settings' >&2; exit 1")
        let failing = supervisor(["CHALDEA_DAEMON_BIN": binary.path])
        await #expect(throws: DaemonError.failed("chaldea: broken settings")) {
            try await failing.connect()
        }
        #expect(failing.processIdentifier == nil)
    }

    @Test func aDaemonThatIgnoresTerminationIsKilled() async throws {
        defer { directory.remove() }
        let binary = try directory.script(
            "daemon", "trap '' TERM; echo http://127.0.0.1:1/_cap_example/; while :; do sleep 1; done")
        let stubborn = supervisor(["CHALDEA_DAEMON_BIN": binary.path])
        #expect(try await stubborn.connect().owned)
        let process = try #require(stubborn.processIdentifier)
        stubborn.stop()
        #expect(kill(process, 0) == -1 && errno == ESRCH)
    }

    @Test(.enabled(if: daemonBinary != nil))
    func aRealDaemonIsStartedSharedAndStopped() async throws {
        defer { directory.remove() }
        let environment = ["CHALDEA_DAEMON_BIN": daemonBinary ?? ""]
        let endpoint = directory.url.appendingPathComponent("data/daemon.json")
        try FileManager.default.createDirectory(
            at: endpoint.deletingLastPathComponent(), withIntermediateDirectories: true)
        try Data(#"{"pid":1,"url":"http://127.0.0.1:1/_cap_stale/"}"#.utf8).write(to: endpoint)

        let owner = supervisor(environment)
        let started = try await owner.connect()
        defer { owner.stop() }
        #expect(started.owned)
        #expect(await DaemonSupervisor.answers(started.url))

        let visitor = supervisor(environment)
        #expect(try await visitor.connect() == DaemonConnection(url: started.url, owned: false))
        #expect(visitor.processIdentifier == nil)
        visitor.stop()
        #expect(await DaemonSupervisor.answers(started.url))

        owner.stop()
        #expect(!(await DaemonSupervisor.answers(started.url)))
        #expect(!FileManager.default.fileExists(atPath: endpoint.path))
    }

    @Test func onlyLoopbackEndpointsAreTrusted() async throws {
        defer { directory.remove() }
        let endpoint = directory.url.appendingPathComponent("data/daemon.json")
        try FileManager.default.createDirectory(
            at: endpoint.deletingLastPathComponent(), withIntermediateDirectories: true)
        try Data(#"{"pid":1,"url":"http://example.com/"}"#.utf8).write(to: endpoint)
        await #expect(throws: DaemonError.missingBinary) { try await supervisor([:]).connect() }
    }
}
