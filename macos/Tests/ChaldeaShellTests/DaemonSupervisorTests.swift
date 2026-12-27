import Foundation
import Testing

@testable import ChaldeaShell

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
            environment: isolated.merging(environment) { $1 }, bundle: bundle, executable: nil,
            stopTimeout: .seconds(2))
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
            "daemon",
            "trap '' TERM; echo http://127.0.0.1:1/\(exampleCapability)/; while :; do sleep 1; done")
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
        try publish(URL(string: "http://127.0.0.1:1/\(exampleCapability)/")!)

        let owner = supervisor(environment)
        let started = try await owner.connect()
        defer { owner.stop() }
        #expect(started.owned)
        #expect(await DaemonHealth.answers(started.url))

        let visitor = supervisor(environment)
        #expect(try await visitor.connect() == DaemonConnection(url: started.url, owned: false))
        #expect(visitor.processIdentifier == nil)
        visitor.stop()
        #expect(await DaemonHealth.answers(started.url))

        owner.stop()
        #expect(!(await DaemonHealth.answers(started.url)))
        #expect(!FileManager.default.fileExists(atPath: endpoint.path))
    }

    private var endpoint: URL { directory.url.appendingPathComponent("data/daemon.json") }

    private func publish(_ content: String) throws {
        try FileManager.default.createDirectory(
            at: endpoint.deletingLastPathComponent(), withIntermediateDirectories: true)
        try Data(content.utf8).write(to: endpoint)
    }

    private func publish(_ url: URL, pid: pid_t = getpid()) throws {
        try publish(#"{"pid":\#(pid),"url":"\#(url.absoluteString)"}"#)
    }

    private static let healthy = CannedServer.page(
        "200 OK", ["Content-Type: application/json"], #"{"ok":true}"#)

    @Test func aHealthyPublishedDaemonIsReused() async throws {
        defer { directory.remove() }
        let server = try await CannedServer(respondingWith: Self.healthy)
        try publish(server.url)
        #expect(
            try await supervisor([:]).connect() == DaemonConnection(url: server.url, owned: false))
    }

    @Test(arguments: [
        CannedServer.page("200 OK", ["Content-Type: text/html"], "<!doctype html>"),
        CannedServer.page("200 OK", ["Content-Type: text/html"], #"{"ok":true}"#),
        CannedServer.page("200 OK", ["Content-Type: application/json"], #"{"ok":false}"#),
        CannedServer.page(
            "200 OK", ["Content-Type: application/json"],
            #"{"ok":true}"# + String(repeating: " ", count: 2000)),
        CannedServer.page("500 Internal Server Error", ["Content-Type: application/json"], #"{"ok":true}"#),
    ])
    func aRecycledPortDoesNotPassForADaemon(response: String) async throws {
        defer { directory.remove() }
        let server = try await CannedServer(respondingWith: response)
        try publish(server.url)
        try await expectOwnDaemon()
    }

    @Test func aRedirectDoesNotPassForADaemon() async throws {
        defer { directory.remove() }
        let healthy = try await CannedServer(respondingWith: Self.healthy)
        let target = healthy.url.appendingPathComponent("api/health")
        let server = try await CannedServer(
            respondingWith: CannedServer.page("302 Found", ["Location: \(target)"]))
        #expect(await DaemonHealth.answers(healthy.url))
        try publish(server.url)
        try await expectOwnDaemon()
    }

    private func expectOwnDaemon() async throws {
        let own = "http://127.0.0.1:1/\(exampleCapability)/"
        let binary = try directory.script("daemon", "echo \(own); exec sleep 30")
        let supervisor = supervisor(["CHALDEA_DAEMON_BIN": binary.path])
        defer { supervisor.stop() }
        #expect(
            try await supervisor.connect() == DaemonConnection(url: URL(string: own)!, owned: true))
    }

    @Test func onlyALiveLoopbackCapabilityIsPublished() throws {
        defer { directory.remove() }
        let data = endpoint.deletingLastPathComponent()
        let accepted = "http://127.0.0.1:1/\(exampleCapability)/"
        for url in [accepted, "http://[::1]:1/\(exampleCapability)/"] {
            try publish(URL(string: url)!)
            #expect(DaemonEndpoint.published(in: data)?.url.absoluteString == url)
        }
        for url in [
            "http://example.com/\(exampleCapability)/", "https://127.0.0.1:1/\(exampleCapability)/",
            "http://127.0.0.1:1/", "http://127.0.0.1:1/_cap_short/",
            "http://127.0.0.1:1/\(exampleCapability)/more", "http://127.0.0.1:1/\(exampleCapability)",
        ] {
            try publish(URL(string: url)!)
            #expect(DaemonEndpoint.published(in: data) == nil, "\(url)")
        }
        let exited = Process()
        exited.executableURL = URL(fileURLWithPath: "/usr/bin/true")
        try exited.run()
        exited.waitUntilExit()
        for pid in [0, -1, exited.processIdentifier] {
            try publish(URL(string: accepted)!, pid: pid)
            #expect(DaemonEndpoint.published(in: data) == nil, "\(pid)")
        }
    }

    @Test func onlyASmallRegularFileIsRead() throws {
        defer { directory.remove() }
        let data = endpoint.deletingLastPathComponent()
        let content = #"{"pid":\#(getpid()),"url":"http://127.0.0.1:1/\#(exampleCapability)/"}"#
        try publish(content + String(repeating: " ", count: 4096))
        #expect(DaemonEndpoint.published(in: data) == nil)
        try publish(content)
        #expect(DaemonEndpoint.published(in: data) != nil)
        let target = directory.url.appendingPathComponent("elsewhere.json")
        try FileManager.default.moveItem(at: endpoint, to: target)
        try FileManager.default.createSymbolicLink(at: endpoint, withDestinationURL: target)
        #expect(DaemonEndpoint.published(in: data) == nil)
        try FileManager.default.removeItem(at: endpoint)
        #expect(mkfifo(endpoint.path, 0o600) == 0)
        #expect(DaemonEndpoint.published(in: data) == nil)
    }

    @Test func onlyAnUnexpectedExitIsReported() async throws {
        defer { directory.remove() }
        let binary = try directory.script(
            "daemon", "echo http://127.0.0.1:1/\(exampleCapability)/; exec sleep 30")
        let supervisor = supervisor(["CHALDEA_DAEMON_BIN": binary.path])
        var exits = 0
        supervisor.onUnexpectedExit = { exits += 1 }
        _ = try await supervisor.connect()
        kill(try #require(supervisor.processIdentifier), SIGKILL)
        try await wait(for: "the exit") { exits == 1 }
        #expect(!supervisor.isRunning && supervisor.processIdentifier == nil)

        _ = try await supervisor.connect()
        #expect(supervisor.isRunning)
        supervisor.stop()
        try await Task.sleep(for: .milliseconds(200))
        #expect(exits == 1)
    }

    @Test func aHeldErrorPipeDoesNotDelayTheFailure() async throws {
        defer { directory.remove() }
        let binary = try directory.script(
            "daemon", "echo 'chaldea: broken settings' >&2; sleep 5 > /dev/null & exit 1")
        let started = ContinuousClock.now
        await #expect(throws: DaemonError.failed("chaldea: broken settings")) {
            try await supervisor(["CHALDEA_DAEMON_BIN": binary.path]).connect()
        }
        #expect(ContinuousClock.now - started < .seconds(3))
    }
}
