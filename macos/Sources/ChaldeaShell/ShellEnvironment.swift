import Foundation

enum ShellEnvironment {
    static let marker = "__CHALDEA_ENVIRONMENT__"
    static let fallbackShell = "/bin/zsh"
    private static let shellOwned: Set<String> = ["_", "SHLVL", "PWD", "OLDPWD"]

    static func resolve(
        from inherited: [String: String],
        timeout: Duration = .seconds(5)
    ) async -> [String: String] {
        let shell = inherited["SHELL"] ?? fallbackShell
        guard let login = await loginEnvironment(of: shell, inheriting: inherited, timeout: timeout)
        else { return inherited }
        return merge(login: login, inherited: inherited)
    }

    static func merge(login: [String: String], inherited: [String: String]) -> [String: String] {
        let explicit = inherited.filter { $0.key.hasPrefix("CHALDEA_") }
        return
            login
            .filter { !shellOwned.contains($0.key) }
            .merging(explicit) { _, explicit in explicit }
    }

    static func parse(_ output: Data) -> [String: String]? {
        guard
            let start = output.range(of: Data(marker.utf8)),
            let end = output.range(of: Data(marker.utf8), in: start.upperBound..<output.endIndex)
        else { return nil }
        let variables = output[start.upperBound..<end.lowerBound]
            .split(separator: 0)
            .compactMap { entry -> (String, String)? in
                let parts = entry.split(
                    separator: UInt8(ascii: "="), maxSplits: 1, omittingEmptySubsequences: false)
                guard parts.count == 2, !parts[0].isEmpty else { return nil }
                return (
                    String(decoding: parts[0], as: UTF8.self),
                    String(decoding: parts[1], as: UTF8.self)
                )
            }
        let environment = Dictionary(variables) { _, last in last }
        return environment["PATH"] == nil ? nil : environment
    }

    private static func loginEnvironment(
        of shell: String,
        inheriting environment: [String: String],
        timeout: Duration
    ) async -> [String: String]? {
        let process = Process()
        let output = Pipe()
        process.executableURL = URL(fileURLWithPath: shell)
        process.arguments = ["-lc", "printf %s \(marker); /usr/bin/env -0; printf %s \(marker)"]
        process.environment = environment
        process.standardInput = FileHandle.nullDevice
        process.standardOutput = output
        process.standardError = FileHandle.nullDevice
        guard (try? process.run()) != nil else { return nil }
        let content = await readOutput(of: output.fileHandleForReading, timeout: timeout) {
            parse($0) != nil
        }
        if process.isRunning {
            kill(process.processIdentifier, SIGKILL)
        }
        return parse(content)
    }
}
