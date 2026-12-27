import Foundation
import Testing

@testable import ChaldeaShell

struct ShellEnvironmentTests {
    private func framed(_ body: String, before: String = "", after: String = "") -> Data {
        let marker = ShellEnvironment.marker
        return Data("\(before)\(marker)\(body)\(marker)\(after)".utf8)
    }

    @Test func variablesAreReadBetweenTheMarkers() {
        let output = framed(
            "PATH=/opt/bin:/usr/bin\0EMPTY=\0EQUATION=a=b\0LINES=one\ntwo\0",
            before: "Welcome back\nPATH=/wrong\n", after: "logout\n")
        #expect(
            ShellEnvironment.parse(output) == [
                "PATH": "/opt/bin:/usr/bin", "EMPTY": "", "EQUATION": "a=b", "LINES": "one\ntwo",
            ])
    }

    @Test func incompleteOutputIsRejected() {
        #expect(ShellEnvironment.parse(Data()) == nil)
        #expect(ShellEnvironment.parse(Data("\(ShellEnvironment.marker)PATH=/bin".utf8)) == nil)
        #expect(ShellEnvironment.parse(framed("HOME=/home/example\0")) == nil)
    }

    @Test func explicitSettingsWinOverTheLoginShell() {
        let merged = ShellEnvironment.merge(
            login: [
                "PATH": "/opt/bin", "SHLVL": "2", "PWD": "/", "CHALDEA_DATA_DIR": "/profile",
                "CHALDEA_CONFIG_DIR": "/profile-config",
            ],
            inherited: ["PATH": "/usr/bin", "CHALDEA_DATA_DIR": "/explicit"])
        #expect(
            merged == [
                "PATH": "/opt/bin", "CHALDEA_DATA_DIR": "/explicit",
                "CHALDEA_CONFIG_DIR": "/profile-config",
            ])
    }

    @Test func theLoginShellExtendsThePath() async throws {
        let directory = try TemporaryDirectory()
        defer { directory.remove() }
        let shell = try directory.script(
            "shell", #"echo greeting; PATH="/from/profile:$PATH"; export PATH; eval "$2""#)
        let environment = await ShellEnvironment.resolve(
            from: ["SHELL": shell.path, "PATH": "/usr/bin:/bin", "KEPT": "yes"])
        #expect(environment["PATH"] == "/from/profile:/usr/bin:/bin")
        #expect(environment["KEPT"] == "yes")
    }

    @Test(arguments: ["exit 3", "sleep 30"])
    func aBrokenShellLeavesTheInheritedEnvironment(body: String) async throws {
        let directory = try TemporaryDirectory()
        defer { directory.remove() }
        let shell = try directory.script("shell", "exec \(body)")
        let inherited = ["SHELL": shell.path, "PATH": "/usr/bin:/bin"]
        let started = ContinuousClock.now
        let environment = await ShellEnvironment.resolve(from: inherited, timeout: .seconds(1))
        #expect(environment == inherited)
        #expect(ContinuousClock.now - started < .seconds(5))
    }

    @Test func aMissingShellLeavesTheInheritedEnvironment() async {
        let inherited = ["SHELL": "/nonexistent/shell", "PATH": "/usr/bin"]
        #expect(await ShellEnvironment.resolve(from: inherited) == inherited)
    }
}
