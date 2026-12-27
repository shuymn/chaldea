import Foundation

struct Workspace {
    let root: URL

    var home: URL { root.appendingPathComponent("home") }
    var data: URL { root.appendingPathComponent("data") }
    var config: URL { root.appendingPathComponent("config") }
    var files: URL { root.appendingPathComponent("files") }
    var downloads: URL { root.appendingPathComponent("downloads") }

    init(agent: URL) throws {
        root = FileManager.default.temporaryDirectory
            .appendingPathComponent("chaldea-self-test-\(UUID().uuidString)")
        for directory in [home, data, config, files, downloads] {
            try FileManager.default.createDirectory(at: directory, withIntermediateDirectories: true)
        }
        let targets = ["self-test": ["command": agent.path, "args": [Agent.argument]]]
        try JSONSerialization.data(withJSONObject: targets)
            .write(to: config.appendingPathComponent("targets.json"))
    }

    func environment(data: URL? = nil) -> [String: String] {
        [
            "PATH": "/usr/bin:/bin:/usr/sbin:/sbin",
            "HOME": home.path,
            "TMPDIR": NSTemporaryDirectory(),
            "USER": NSUserName(),
            "LOGNAME": NSUserName(),
            "LANG": "en_US.UTF-8",
            "SHELL": "/bin/sh",
            "CHALDEA_DATA_DIR": (data ?? self.data).path,
            "CHALDEA_CONFIG_DIR": config.path,
        ]
    }

    func remove() {
        try? FileManager.default.removeItem(at: root)
    }
}
