import AppKit
import ChaldeaShell

@MainActor
struct AppProcess {
    let app: URL
    let workspace: Workspace

    func check(_ driver: Driver) async throws {
        let restoreDefaults = keepDefaults()
        defer { restoreDefaults() }
        let data = workspace.root.appendingPathComponent("app-data")
        let process = Process()
        process.executableURL = app.appendingPathComponent("Contents/MacOS/Chaldea")
        process.environment = workspace.environment(data: data)
        try process.run()
        defer {
            if process.isRunning {
                kill(process.processIdentifier, SIGKILL)
            }
        }

        var endpoint: DaemonEndpoint?
        try await driver.wait(for: "a daemon of the app") {
            endpoint = DaemonEndpoint.published(in: data)
            return endpoint != nil
        }
        guard let endpoint else { return }
        defer { kill(endpoint.pid, SIGKILL) }
        try driver.expect(await DaemonHealth.answers(endpoint.url), "the daemon is not healthy")
        let helper = app.appendingPathComponent("Contents/Helpers/chaldea")
        let running = Self.executable(of: endpoint.pid)
        try driver.expect(
            running?.resolvingSymlinksInPath() == helper.resolvingSymlinksInPath(),
            "the app started \(running?.path ?? "nothing")")

        try await driver.wait(for: "the end of the app") {
            NSRunningApplication(processIdentifier: process.processIdentifier)?.terminate()
            return !process.isRunning
        }
        try driver.expect(
            process.terminationReason == .exit && process.terminationStatus == 0,
            "the app ended with \(process.terminationStatus)")
        try driver.expect(kill(endpoint.pid, 0) == -1 && errno == ESRCH, "the daemon still runs")
        try driver.expect(
            !FileManager.default.fileExists(atPath: data.appendingPathComponent("daemon.json").path),
            "daemon.json remains")
    }

    private func keepDefaults() -> () -> Void {
        guard let domain = Bundle(url: app)?.bundleIdentifier else { return {} }
        let defaults = UserDefaults.standard
        let previous = defaults.persistentDomain(forName: domain)
        return {
            if let previous {
                defaults.setPersistentDomain(previous, forName: domain)
            } else {
                defaults.removePersistentDomain(forName: domain)
            }
        }
    }

    private static func executable(of pid: pid_t) -> URL? {
        var path = [UInt8](repeating: 0, count: Int(MAXPATHLEN) * 4)
        let length = proc_pidpath(pid, &path, UInt32(path.count))
        guard length > 0 else { return nil }
        return URL(fileURLWithPath: String(decoding: path[..<Int(length)], as: UTF8.self))
    }
}
