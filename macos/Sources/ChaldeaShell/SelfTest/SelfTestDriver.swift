import AppKit
import WebKit

struct SelfTestFailure: Error, CustomStringConvertible {
    let description: String
}

struct SelfTestWorkspace {
    let root: URL

    var data: URL { root.appendingPathComponent("data") }
    var config: URL { root.appendingPathComponent("config") }
    var files: URL { root.appendingPathComponent("files") }
    var downloads: URL { root.appendingPathComponent("downloads") }

    init(agent: URL) throws {
        root = FileManager.default.temporaryDirectory
            .appendingPathComponent("chaldea-self-test-\(UUID().uuidString)")
        for directory in [data, config, files, downloads] {
            try FileManager.default.createDirectory(at: directory, withIntermediateDirectories: true)
        }
        let targets = ["self-test": ["command": agent.path, "args": [SelfTestAgent.argument]]]
        try JSONSerialization.data(withJSONObject: targets)
            .write(to: config.appendingPathComponent("targets.json"))
    }

    var environment: [String: String] {
        ProcessInfo.processInfo.environment
            .filter { $0.key != "CHALDEA_URL" }
            .merging([
                "CHALDEA_DATA_DIR": data.path, "CHALDEA_CONFIG_DIR": config.path,
                "SHELL": "/bin/sh",
            ]) { $1 }
    }

    func remove() {
        try? FileManager.default.removeItem(at: root)
    }
}

final class SelfTestWindow: MainWindow {
    var simulatedKeyState: Bool?

    override var isKeyWindow: Bool { simulatedKeyState ?? super.isKeyWindow }
}

@MainActor
struct SelfTestDriver {
    static let timeout: Duration = .seconds(15)
    private static let activationTimeout: Duration = .seconds(3)

    let controller: ShellController
    let window: SelfTestWindow

    var webView: WorkbenchWebView { controller.page.webView }

    var state: String {
        "app active: \(NSApp.isActive), key window: \(window.isKeyWindow), visible: \(window.isVisible)"
    }

    func expect(_ condition: Bool, _ failure: @autoclosure () -> String) throws {
        if !condition {
            throw SelfTestFailure(description: failure())
        }
    }

    func wait(for what: String, until condition: () async throws -> Bool) async throws {
        let deadline = ContinuousClock.now + Self.timeout
        while try await !condition() {
            guard .now < deadline else {
                throw SelfTestFailure(description: "timed out waiting for \(what)")
            }
            try await Task.sleep(for: .milliseconds(30))
        }
    }

    func settle() async throws {
        try await Task.sleep(for: .milliseconds(300))
    }

    func takeKeyState() async throws {
        let deadline = ContinuousClock.now + Self.activationTimeout
        while !window.isKeyWindow, .now < deadline {
            try await Task.sleep(for: .milliseconds(30))
        }
        if !window.isKeyWindow {
            window.level = .floating
            window.orderFrontRegardless()
            print("note: macOS kept the app inactive, so the key window state is simulated")
            simulate(isKey: true)
        }
    }

    private var isSimulated: Bool { window.simulatedKeyState != nil }

    func giveKeyState(to other: NSWindow) {
        if isSimulated {
            simulate(isKey: false)
        } else {
            other.makeKeyAndOrderFront(nil)
        }
    }

    func regainKeyState() async throws {
        if isSimulated {
            simulate(isKey: true)
        }
        try await wait(for: "the key window") { window.isKeyWindow }
    }

    private func simulate(isKey: Bool) {
        window.simulatedKeyState = isKey
        let name = isKey ? NSWindow.didBecomeKeyNotification : NSWindow.didResignKeyNotification
        NotificationCenter.default.post(name: name, object: window)
    }

    func evaluate<T>(_ body: String, _ arguments: [String: Any] = [:]) async throws -> T {
        let value = try await webView.callAsyncJavaScript(
            body, arguments: arguments, contentWorld: .page)
        guard let typed = value as? T else {
            throw SelfTestFailure(description: "\(body) gave \(String(describing: value))")
        }
        return typed
    }

    func count(_ selector: String) async throws -> Int {
        try await evaluate(
            """
            return [...document.querySelectorAll(selector)]
              .filter((e) => e.checkVisibility({ visibilityProperty: true })).length;
            """, ["selector": selector])
    }

    func text(_ selector: String) async throws -> String {
        try await evaluate(
            "return document.querySelector(selector)?.textContent ?? ''", ["selector": selector])
    }

    func appears(_ selector: String) async throws {
        try await wait(for: selector) { try await count(selector) > 0 }
    }

    func rect(_ selector: String) async throws -> CGRect {
        let sides: [Double] = try await evaluate(
            """
            const { x, y, width, height } = document.querySelector(selector).getBoundingClientRect();
            return [x, y, width, height];
            """, ["selector": selector])
        return CGRect(x: sides[0], y: sides[1], width: sides[2], height: sides[3])
    }

    func center(_ selector: String) async throws -> CGPoint {
        let rect = try await rect(selector)
        return CGPoint(x: rect.midX, y: rect.midY)
    }

    func command(_ type: String, _ payload: [String: Any]) async throws {
        let status: Int = try await evaluate(
            """
            const body = JSON.stringify({ requestId: crypto.randomUUID(), type, payload });
            return (await fetch("./api/commands", { method: "POST", body })).status;
            """, ["type": type, "payload": payload])
        try expect(status == 202, "\(type) was answered with \(status)")
    }

    func click(_ selector: String) async throws {
        let _: Bool = try await evaluate(
            "document.querySelector(selector).click(); return true;", ["selector": selector])
    }

    func mouse(_ type: NSEvent.EventType, at point: CGPoint, clickCount: Int = 1) -> NSEvent {
        let location = webView.convert(
            webView.isFlipped ? point : CGPoint(x: point.x, y: webView.bounds.height - point.y),
            to: nil)
        return NSEvent.mouseEvent(
            with: type, location: location, modifierFlags: [],
            timestamp: ProcessInfo.processInfo.systemUptime, windowNumber: window.windowNumber,
            context: nil, eventNumber: 0, clickCount: clickCount,
            pressure: type == .leftMouseUp ? 0 : 1)!
    }

    // An inactive app has no key window, so AppKit withholds these actions and clicks.
    func perform(
        _ action: Selector, by characters: String, _ modifiers: NSEvent.ModifierFlags, code: UInt16
    ) {
        if isSimulated {
            NSApp.sendAction(action, to: window, from: nil)
        } else {
            key(characters, modifiers, code: code)
        }
    }

    func clickAction(_ selector: String) async throws {
        if isSimulated {
            try await click(selector)
        } else {
            press(at: try await center(selector))
        }
    }

    func press(at point: CGPoint, clickCount: Int = 1) {
        NSApp.postEvent(mouse(.leftMouseDown, at: point, clickCount: clickCount), atStart: false)
        NSApp.postEvent(mouse(.leftMouseUp, at: point, clickCount: clickCount), atStart: false)
    }

    func key(
        _ characters: String, _ modifiers: NSEvent.ModifierFlags = [], code: UInt16 = 0,
        repeats: Bool = false
    ) {
        for type in [NSEvent.EventType.keyDown, .keyUp] {
            let event = NSEvent.keyEvent(
                with: type, location: .zero, modifierFlags: modifiers,
                timestamp: ProcessInfo.processInfo.systemUptime,
                windowNumber: window.windowNumber, context: nil,
                characters: modifiers.contains(.command) ? characters.lowercased() : characters,
                charactersIgnoringModifiers: characters,
                isARepeat: repeats && type == .keyDown, keyCode: code)!
            NSApp.postEvent(event, atStart: false)
        }
    }
}
