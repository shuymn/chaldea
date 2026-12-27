import AppKit
import Testing

@testable import ChaldeaShell

@MainActor
@Suite(.serialized, .timeLimit(.minutes(1)))
struct ShellControllerTests {
    @Test(.enabled(if: daemonBinary != nil))
    func aRestartedDaemonIsFollowedOnTheSameRoute() async throws {
        _ = NSApplication.shared
        let directory = try TemporaryDirectory()
        defer { directory.remove() }
        let environment = [
            "CHALDEA_DATA_DIR": directory.url.appendingPathComponent("data").path,
            "CHALDEA_CONFIG_DIR": directory.url.appendingPathComponent("config").path,
            "CHALDEA_DAEMON_BIN": daemonBinary ?? "", "HOME": directory.url.path,
            "PATH": "/usr/bin:/bin", "SHELL": "/bin/sh",
        ]
        let config = directory.url.appendingPathComponent("config")
        try FileManager.default.createDirectory(at: config, withIntermediateDirectories: true)
        try Data(#"{"example":{"command":"/bin/cat"}}"#.utf8)
            .write(to: config.appendingPathComponent("targets.json"))
        let external = DaemonSupervisor(environment: environment)
        let first = try await external.connect()
        defer { external.stop() }

        let controller = ShellController(
            options: ShellOptions(
                environment: environment, bundle: directory.url,
                makeWindow: { MainWindow(autosaveName: nil) }, downloads: .directory(directory.url),
                pasteboard: .withUniqueName(), notifies: false, openExternally: { _ in },
                retries: { error in
                    Issue.record(error)
                    return false
                }))
        await controller.connect()
        defer { controller.supervisor?.stop() }
        #expect(controller.connection == DaemonConnection(url: first.url, owned: false))
        let webView = controller.page.webView
        try await wait(for: "the workspace") {
            try await webView.evaluateJavaScript("document.querySelector('.band') !== null")
                as? Bool == true
        }
        let status = try await webView.callAsyncJavaScript(
            """
            const payload = { sessionId: "kept", target: "example" };
            const body = JSON.stringify({ requestId: "create", type: "session.create", payload });
            return (await fetch("./api/commands", { method: "POST", body })).status;
            """, contentWorld: .page)
        #expect(status as? Int == 202)
        try await wait(for: "the session") {
            try await webView.evaluateJavaScript("document.querySelector('.row-open') !== null")
                as? Bool == true
        }
        controller.open(sessionId: "kept")
        try await wait(for: "the route") { webView.url?.fragment() == "/sessions/kept" }

        external.stop()
        try await wait(for: "another daemon", timeout: .seconds(20)) {
            controller.connection.map { $0.url != first.url } ?? false
        }
        let second = try #require(controller.connection)
        #expect(await DaemonHealth.answers(second.url))
        try await wait(for: "the moved page") {
            webView.url?.absoluteString.hasPrefix(second.url.absoluteString) == true
                && !webView.isLoading
        }
        #expect(webView.url?.fragment() == "/sessions/kept")
    }
}
