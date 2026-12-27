import AppKit
import ChaldeaShell

@MainActor
final class SelfTest {
    private static let sessionId = "self-test-session"
    private static let toggle = ".sidebar-toggle:not([hidden] *, [inert] *)"
    private static let approve = ".dock-actions button[data-variant=primary]"

    private let driver: Driver
    private let app: URL
    private let workspace: Workspace
    private let pasteboard: NSPasteboard
    private let opened: () -> [URL]
    private var failures = 0

    static func run(app: URL) -> Never {
        guard let executable = Bundle.main.executableURL,
            let workspace = try? Workspace(agent: executable)
        else {
            print("FAILED workspace")
            exit(EXIT_FAILURE)
        }
        final class Links { var urls: [URL] = [] }
        let links = Links()
        let pasteboard = NSPasteboard.withUniqueName()
        let window = TestWindow(autosaveName: nil)
        let controller = ShellController(
            options: ShellOptions(
                environment: workspace.environment(),
                bundle: app,
                makeWindow: { window },
                downloads: .directory(workspace.downloads),
                pasteboard: pasteboard,
                notifies: false,
                openExternally: { links.urls.append($0) },
                retries: { error in
                    print("FAILED daemon: \(error.localizedDescription)")
                    workspace.remove()
                    exit(EXIT_FAILURE)
                }))
        Task {
            let test = SelfTest(
                driver: Driver(controller: controller, window: window), app: app,
                workspace: workspace,
                pasteboard: pasteboard, opened: { links.urls })
            await test.checkEverything()
            controller.supervisor?.stop()
            pasteboard.releaseGlobally()
            workspace.remove()
            exit(test.failures == 0 ? EXIT_SUCCESS : EXIT_FAILURE)
        }
        Shell.launch(controller)
    }

    private init(
        driver: Driver, app: URL, workspace: Workspace, pasteboard: NSPasteboard,
        opened: @escaping () -> [URL]
    ) {
        self.driver = driver
        self.app = app
        self.workspace = workspace
        self.pasteboard = pasteboard
        self.opened = opened
    }

    private func check(_ name: String, _ body: () async throws -> Void) async {
        do {
            try await body()
            print("ok \(name)")
        } catch {
            failures += 1
            print("FAILED \(name): \(error) [\(driver.state)]")
        }
        fflush(stdout)
    }

    private func checkEverything() async {
        await check("the bundled daemon starts and serves the workspace", startsDaemon)
        await check("traffic lights stay 18pt below the top edge", pinsTrafficLights)
        await check("the menu runs each shortcut once", runsShortcutsOnce)
        await check("a collapsed sidebar leaves room for the traffic lights", insetsWindowControls)
        await check("a press on the top bar drags or zooms the window", dragsWindow)
        await check("an inactive window keeps its actions from a first click", guardsActions)
        await check("a closed window keeps counting waiting sessions", watchesWhileClosed)
        await check("the terminal runs in its WebAssembly engine", runsTerminal)
        await check("the worker highlights code", highlightsCode)
        await check("a file is downloaded", downloadsFile)
        await check("a shelf keeps its header over its rows", keepsShelfHeader)
        await check("the Edit menu finds text in the pane", findsText)
        await check("links and copied text leave the web view", leavesWebView)
        await check("older turns arrive without moving the reader", keepsReaderInPlace)
        await check("waking reconnects to the daemon", reconnectsAfterWake)
        await check("full screen closes the gap of the traffic lights", fillsScreen)
        await check("a daemon that crashes is replaced on the same route", recoversFromCrash)
        await check("a running daemon is reused and left running", reusesDaemon)
        await check("an owned daemon stops with the app", stopsDaemon)
        await check("the packaged app runs and stops its own daemon") {
            try await AppProcess(app: app, workspace: workspace).check(driver)
        }
    }

    private func startsDaemon() async throws {
        try await driver.wait(for: "the daemon") { driver.controller.connection != nil }
        try driver.expect(driver.controller.connection?.owned == true, "the daemon is not owned")
        try await driver.appears(".band")
        try await driver.takeKeyState()
        try await driver.command(
            "session.create", ["sessionId": Self.sessionId, "target": "self-test", "title": "Self test"])
        try await driver.appears(".row-open")
        driver.controller.open(sessionId: Self.sessionId)
        try await driver.wait(for: "the session") {
            try await driver.text(".band-tab[data-active]") == "Chat"
        }
        let height: Double = try await driver.evaluate("return window.innerHeight")
        try driver.expect(
            height == driver.window.frame.height, "the page is \(height)pt high")
        let background = driver.webView.underPageBackgroundColor.usingColorSpace(.sRGB)
        try driver.expect(
            driver.webView.value(forKey: "drawsBackground") as? Bool == true
                && background == MainWindow.canvas.usingColorSpace(.sRGB)
                && driver.webView.alphaValue == 1,
            "the web view draws \(String(describing: background))")
    }

    private func pinsTrafficLights() async throws {
        let frame = driver.window.frame
        try await expectPinnedLights("after launch")
        driver.window.title = "Renamed"
        try await expectPinnedLights("after a new title")
        driver.window.title = "Chaldea"
        driver.window.setContentSize(NSSize(width: 900, height: 600))
        try await expectPinnedLights("after a resize")
        driver.window.setFrame(frame, display: true)
        try await expectPinnedLights("after another resize")
    }

    private func expectPinnedLights(_ when: String) async throws {
        try await driver.settle()
        let height = driver.window.frame.height
        let frames = driver.window.trafficLights.frames
        try driver.expect(
            frames.count == 3 && frames.allSatisfy { height - $0.midY == TrafficLights.centerFromTop },
            "\(when) the lights are at \(frames) in \(height)pt")
        try driver.expect(
            frames[0].minX == TrafficLights.leading && frames[2].maxX <= 72,
            "\(when) the lights span \(frames[0].minX)...\(frames[2].maxX)")
    }

    private func runsShortcutsOnce() async throws {
        let tabs = ".band-tab"
        driver.key("w", .command, code: 13)
        try await driver.settle()
        try driver.expect(try await driver.count(tabs) == 1, "the root chat was closed")

        driver.key("j", .command, code: 38)
        try await driver.wait(for: "a terminal tab") { try await driver.count(tabs) == 2 }
        try await driver.settle()
        try driver.expect(try await driver.count(tabs) == 2, "⌘J ran more than once")

        driver.key("w", .command, code: 13, repeats: true)
        try await driver.settle()
        try driver.expect(try await driver.count(tabs) == 2, "a repeated ⌘W closed a tab")
        driver.key("w", .command, code: 13)
        try await driver.wait(for: "the closed tab") { try await driver.count(tabs) == 1 }

        driver.key("n", .command, code: 45)
        try await driver.wait(for: "a new session") {
            try await driver.text(".band-tab[data-active]") == "New session"
        }
        driver.controller.open(sessionId: Self.sessionId)
        try await driver.wait(for: "the session") {
            try await driver.text(".band-tab[data-active]") == "Chat"
        }
        driver.key(",", .command, code: 43)
        try await driver.appears(".settings-stage")
        let isReadable: Bool = try await driver.evaluate(
            """
            const name = document.querySelector(".settings-stage .band-tab .truncate");
            return name.textContent === "Settings" && name.scrollWidth <= name.clientWidth;
            """)
        try driver.expect(isReadable, "the settings tab cuts its name")
        driver.key("w", .command, code: 13)
        try await driver.wait(for: "closed settings") {
            try await driver.count(".settings-stage") == 0
        }
    }

    private func insetsWindowControls() async throws {
        driver.key("b", .command, code: 11)
        try await driver.appears(".band-chrome")
        try await driver.settle()
        let chrome = try await driver.rect(".band-chrome")
        let toggle = try await driver.rect(Self.toggle)
        try driver.expect(
            chrome.minX == 0 && chrome.minY == 0 && toggle.minX == 78 && toggle.maxX + 4 == 106,
            "the bar is \(chrome) and its button \(toggle)")
        let lights = driver.window.trafficLights.frames
        try driver.expect(
            toggle.minX - lights[2].maxX >= 6, "the zoom button ends at \(lights[2].maxX)")
        try await driver.press(at: CGPoint(x: toggle.midX, y: toggle.midY))
        try await driver.appears(".sidebar")
    }

    private func dragsWindow() async throws {
        var drags = 0
        let drag = driver.webView.drag
        driver.webView.drag = { _, _ in drags += 1 }
        defer { driver.webView.drag = drag }
        try await driver.wait(for: "regions of the sidebar") {
            driver.webView.regions.dragRegions.count == 2
        }
        let frame = driver.window.frame
        driver.window.setContentSize(NSSize(width: 900, height: 600))
        defer { driver.window.setFrame(frame, display: true) }
        try await driver.settle()
        let rest = try await driver.center(".band-rest")
        let tab = try await driver.center(".band-tab")
        try await driver.press(at: rest)
        try await driver.wait(for: "a drag") { drags == 1 }
        try await driver.press(at: tab)
        try await driver.press(at: driver.center(".composer"))
        try await driver.settle()
        try driver.expect(drags == 1, "\(drags) drags started")

        let small = driver.window.frame
        let action = WorkbenchWebView.DoubleClickAction(
            preference: UserDefaults.standard.string(forKey: "AppleActionOnDoubleClick"))
        guard action == .zoom else { return }
        try await driver.press(at: rest, clickCount: 2)
        try await driver.wait(for: "a zoomed window") { driver.window.frame != small }
        try await driver.settle()
        try driver.expect(drags == 1, "a double click started a drag")
    }

    private func guardsActions() async throws {
        try await ask()
        let approve = try await driver.center(Self.approve)
        try await driver.wait(for: "a badge") { NSApp.dockTile.badgeLabel == "1" }

        let other = NSPanel(
            contentRect: NSRect(x: 0, y: 0, width: 80, height: 60), styleMask: [.titled],
            backing: .buffered, defer: false)
        other.isReleasedWhenClosed = false
        defer { other.close() }
        driver.giveKeyState(to: other)
        try await driver.wait(for: "an inactive window") { !driver.window.isKeyWindow }
        try await driver.wait(for: "the unfocused page") {
            try await driver.count("[data-window-focused=false]") == 1
        }
        try await driver.wait(for: "measured actions") { driver.webView.regions.guardsMeasured }
        let row = try await driver.center(".row-open")
        try driver.expect(
            driver.webView.acceptsFirstMouse(for: driver.mouse(.leftMouseDown, at: row)),
            "a session row refuses the first click")
        try driver.expect(
            !driver.webView.acceptsFirstMouse(for: driver.mouse(.leftMouseDown, at: approve)),
            "an action takes the first click")
        try await driver.press(at: approve)
        try await driver.settle()
        try await driver.regainKeyState()
        try await driver.settle()
        try driver.expect(
            try await driver.count(Self.approve) == 1, "the first click approved a request")
        try await driver.wait(for: "the focused page") {
            try await driver.count("[data-window-focused=true]") == 1
        }
        try await driver.press(at: driver.center(Self.approve))
        try await driver.wait(for: "the approval") { try await driver.count(Self.approve) == 0 }
        try await driver.wait(for: "no badge") { NSApp.dockTile.badgeLabel == nil }
    }

    private func ask() async throws {
        try await driver.command(
            "session.prompt",
            ["sessionId": Self.sessionId, "text": Agent.permissionPrompt])
        try await driver.appears(Self.approve)
    }

    private func watchesWhileClosed() async throws {
        driver.perform(
            #selector(NSWindow.performClose(_:)), by: "W", [.command, .shift], code: 13)
        try await driver.wait(for: "a closed window") { !driver.window.isVisible }
        try await driver.command(
            "session.prompt",
            ["sessionId": Self.sessionId, "text": Agent.permissionPrompt])
        try await driver.wait(for: "a badge") { NSApp.dockTile.badgeLabel == "1" }
        let handled = NSApp.delegate?.applicationShouldHandleReopen?(NSApp, hasVisibleWindows: false)
        try driver.expect(handled == false && driver.window.isVisible, "the window stays closed")
        try await expectPinnedLights("after reopening")
        try await driver.appears(Self.approve)
        try await driver.click(Self.approve)
        try await driver.wait(for: "no badge") { NSApp.dockTile.badgeLabel == nil }
    }

    private func runsTerminal() async throws {
        driver.key("j", .command, code: 38)
        try await driver.appears(".terminal-rows .terminal-run")
        try await driver.wait(for: "terminal focus") {
            try await driver.count(".terminal:focus-within") == 1
        }
        for character in #"printf '\033]2;renamed\007'; echo $((40+2))-wasm"# {
            driver.key(String(character))
        }
        driver.key("\r", code: 36)
        try await driver.wait(for: "terminal output") {
            try await driver.text(".terminal").contains("42-wasm")
        }
        try await driver.appears(".terminal[aria-label=renamed]")
        driver.key("w", .command, code: 13)
        try await driver.wait(for: "the closed terminal") {
            try await driver.count(".terminal") == 0
        }
    }

    private func highlightsCode() async throws {
        let code = workspace.files.appendingPathComponent("answer.ts")
        try Data("const answer: number = 42;\n".utf8).write(to: code)
        try archive.write(to: archiveSource)
        try await driver.command(
            "session.prompt",
            [
                "sessionId": Self.sessionId,
                "text": """
                [code](\(code.path)) [archive](<\(archiveSource.path)>) [site](\(Self.site))

                ```typescript
                const answer: number = 42;
                ```
                """,
            ])
        try await driver.appears(".answer .file-link")
        let highlighted = """
            return [...document.querySelectorAll(scope + " span")]
              .some((e) => e.textContent === "const" && e.children.length === 0
                && getComputedStyle(e).color !== getComputedStyle(e.closest(scope)).color);
            """
        try await driver.wait(for: "a highlighted answer") {
            try await driver.evaluate(highlighted, ["scope": ".answer pre"])
        }
        try await openLink("code")
        try await driver.wait(for: "a highlighted file") {
            try await driver.evaluate(highlighted, ["scope": ".code-view"])
        }
    }

    private static let site = "https://example.com/self-test"
    private var archiveSource: URL { workspace.files.appendingPathComponent("app one.bin") }
    private var archive: Data { Data((0..<4096).map { UInt8(truncatingIfNeeded: $0) }) }

    private func openLink(_ name: String) async throws {
        let _: Bool = try await driver.evaluate(
            """
            [...document.querySelectorAll(".answer a")].find((e) => e.textContent === name).click();
            return true;
            """, ["name": name])
    }

    private func downloadsFile() async throws {
        try await openLink("archive")
        try await driver.appears(".file-download")
        try await driver.press(at: driver.center(".file-download"))
        try await driver.wait(for: "a download") {
            !driver.controller.page.downloads.finished.isEmpty
        }
        let saved = try Data(
            contentsOf: workspace.downloads.appendingPathComponent(archiveSource.lastPathComponent))
        try driver.expect(saved == archive, "\(saved.count) bytes were saved")
        let page: String = try await driver.evaluate("return location.href.split('#')[0]")
        try driver.expect(
            page == driver.controller.connection?.url.absoluteString, "the page moved to \(page)")
    }

    private func keepsShelfHeader() async throws {
        let count = 24
        for index in 0..<count {
            let sessionId = "settled-\(index)"
            try await driver.command(
                "session.create", ["sessionId": sessionId, "target": "self-test", "title": sessionId])
            try await driver.command(
                "session.lifecycle.set", ["sessionId": sessionId, "lifecycle": "settled"])
        }
        try await driver.wait(for: "every settled session") {
            try await driver.text(".shelf-trigger") == "Settled\(count)"
        }
        try await driver.click(".shelf-trigger")
        try await driver.wait(for: "the open shelf") {
            try await driver.count(".shelves .session-row") == count
        }
        let covers: Bool = try await driver.evaluate(
            """
            const viewport = document.querySelector(".sidebar .scroll-viewport");
            const header = document.querySelector(".shelf-trigger");
            viewport.scrollTop = viewport.scrollHeight;
            await new Promise((resolve) => setTimeout(resolve, 100));
            const { x, y, width, height } = header.getBoundingClientRect();
            return viewport.scrollTop > 0 && y === viewport.getBoundingClientRect().y
              && header.contains(document.elementFromPoint(x + width / 2, y + height / 2))
              && document.scrollingElement.scrollTop === 0;
            """)
        try driver.expect(covers, "the header left with its rows")
        try await driver.press(at: driver.center(".shelf-trigger"))
        try await driver.wait(for: "the closed shelf") {
            try await driver.count(".shelves .session-row") == 0
        }
    }

    private func findsText() async throws {
        let edit = NSApp.mainMenu?.items.first { $0.title == "Edit" }?.submenu
        guard let find = edit?.items.first(where: { $0.title == "Find…" }) else {
            throw Failure(description: "the Edit menu cannot find")
        }
        try driver.expect(
            find.keyEquivalent == "f" && find.keyEquivalentModifierMask == .command,
            "Find has another shortcut")
        try await driver.press(at: driver.center(".composer"))
        driver.key("f", .command, code: 3)
        try await driver.wait(for: "the focused find bar") {
            try await driver.count(".pane[data-focused] .find-input:focus") == 1
        }
        driver.type("answered")
        try await driver.wait(for: "matches") {
            try await driver.text(".find-count").hasSuffix("/2")
        }
        let highlighted = """
            const text = (name) => [...(CSS.highlights.get(name) ?? [])]
              .map((range) => range.startContainer.data.slice(range.startOffset, range.endOffset));
            return [text("find").join(), text("find-current").join()].join("|");
            """
        let marks: String = try await driver.evaluate(highlighted)
        try driver.expect(marks == "answered,answered|answered", "\(marks) is highlighted")
        let first = try await driver.text(".find-count")
        driver.key("g", .command, code: 5)
        try await driver.wait(for: "the next match") {
            try await driver.text(".find-count") != first
        }
        driver.key("G", [.command, .shift], code: 5)
        try await driver.wait(for: "the previous match") {
            try await driver.text(".find-count") == first
        }
        driver.key("\u{1b}", code: 53)
        try await driver.wait(for: "a closed find bar") {
            try await driver.count(".find-bar") == 0
        }
        let cleared: String = try await driver.evaluate(highlighted)
        try driver.expect(cleared == "|", "\(cleared) stays highlighted")
    }

    private func keepsReaderInPlace() async throws {
        for number in 1...40 {
            try await driver.wait(for: "turn \(number)") {
                let status: Int = try await driver.evaluate(
                    """
                    const payload = { sessionId, text };
                    const body = JSON.stringify({
                      requestId: text, type: "session.prompt", payload,
                    });
                    return (await fetch("./api/commands", { method: "POST", body })).status;
                    """, ["sessionId": Self.sessionId, "text": "turn \(number)"])
                return status == 202
            }
        }
        try await driver.wait(for: "the last turn") { try await lastAnswer() == "turn 40" }
        driver.webView.reload()
        try await driver.wait(for: "the last turns") {
            let mounted = try await driver.count(".turn")
            return mounted >= 12 && mounted < 40
        }
        let remaining = """
            const { scrollHeight, clientHeight, scrollTop } =
              document.querySelector(".conversation-viewport");
            return scrollHeight - clientHeight - scrollTop;
            """
        try await driver.wait(for: "the end") {
            let distance: Double = try await driver.evaluate(remaining)
            return distance <= 1
        }
        let lane: Double = try await driver.evaluate(
            """
            const viewport = document.querySelector(".conversation-viewport");
            return viewport.offsetWidth - viewport.clientWidth;
            """)
        try driver.expect(lane == 6, "the scrollbar is \(lane)px wide")

        let middle = try await driver.center(".conversation-viewport")
        let _: Bool = try await driver.evaluate(
            """
            const viewport = document.querySelector(".conversation-viewport");
            const last = [...document.querySelectorAll(".turn")].at(-1);
            const measure = () => [last.getBoundingClientRect().top, viewport.scrollHeight];
            window.shifts = [];
            let [top, height] = measure();
            const watch = () => {
              const [nextTop, nextHeight] = measure();
              if (nextHeight !== height) {
                window.shifts.push(Math.round(nextTop - top));
              }
              [top, height] = [nextTop, nextHeight];
              requestAnimationFrame(watch);
            };
            watch();
            return true;
            """)
        let mounted = try await driver.count(".turn")
        for _ in 0..<150 {
            try driver.scroll(by: 40, at: middle)
            try await Task.sleep(for: .milliseconds(8))
        }
        try await driver.wait(for: "older turns") { try await driver.count(".turn") > mounted }
        let shifts: [Double] = try await driver.evaluate("return window.shifts")
        try driver.expect(
            !shifts.isEmpty && shifts.allSatisfy { abs($0) < 200 },
            "the turns jumped by \(shifts)")
        let away: Double = try await driver.evaluate(remaining)
        try driver.expect(away > 1000, "the end pulled the reader back to \(away)")
    }

    private func leavesWebView() async throws {
        try await openLink("site")
        try await driver.wait(for: "an external link") { opened().count == 1 }
        let _: Bool = try await driver.evaluate(
            "window.open(url, '_blank', 'noopener,noreferrer'); return true;", ["url": Self.site])
        try await driver.wait(for: "another external link") { opened().count == 2 }
        try driver.expect(
            opened().allSatisfy { $0.absoluteString == Self.site }, "\(opened()) were opened")
        let _: Bool = try await driver.evaluate(
            "await window.host.copyText('copied'); return true;")
        try driver.expect(
            pasteboard.string(forType: .string) == "copied", "the pasteboard is unchanged")
    }

    private func reconnectsAfterWake() async throws {
        let _: Bool = try await driver.evaluate(
            """
            const original = window.WebSocket;
            window.reconnections = 0;
            window.WebSocket = class extends original {
              constructor(...args) {
                super(...args);
                window.reconnections += 1;
              }
            };
            return true;
            """)
        NSWorkspace.shared.notificationCenter.post(
            name: NSWorkspace.didWakeNotification, object: NSWorkspace.shared)
        try await driver.wait(for: "a new connection") {
            try await driver.evaluate("return window.reconnections") == 1
        }
        try await driver.command(
            "session.prompt", ["sessionId": Self.sessionId, "text": "awake"])
        try await driver.wait(for: "an answer") { try await lastAnswer() == "awake" }
    }

    private func changeFullScreen(
        _ observer: FullScreenObserver, to state: FullScreenObserver.State
    ) async throws {
        observer.reset()
        driver.perform(
            #selector(NSWindow.toggleFullScreen(_:)), by: "f", [.command, .control], code: 3)
        try await driver.wait(for: "full screen to change") {
            try driver.expect(observer.state != .failed, "macOS refused to change full screen")
            return observer.state == state
        }
    }

    private func fillsScreen() async throws {
        let observer = FullScreenObserver(forwardingTo: driver.controller)
        driver.window.delegate = observer
        defer { driver.window.delegate = driver.controller }
        driver.key("b", .command, code: 11)
        try await driver.appears(".band-chrome")
        try await changeFullScreen(observer, to: .entered)
        try await driver.wait(for: "the full screen inset") {
            try await driver.rect(".band-chrome").width == 36
        }
        let toggle = try await driver.rect(Self.toggle)
        try driver.expect(
            toggle.minX == 6 && toggle.width == 24, "the button of the sidebar is \(toggle)")
        try await changeFullScreen(observer, to: .exited)
        try await driver.wait(for: "the window inset") {
            try await driver.rect(Self.toggle).minX == 78
        }
        try await expectPinnedLights("after full screen")
    }

    private func connection() throws -> DaemonConnection {
        guard let connection = driver.controller.connection else {
            throw Failure(description: "the app has no daemon")
        }
        return connection
    }

    private func recoversFromCrash() async throws {
        let lost = try connection()
        let route = driver.webView.url?.fragment()
        guard let process = driver.controller.supervisor?.processIdentifier else {
            throw Failure(description: "the app owns no daemon")
        }
        kill(process, SIGKILL)
        try await driver.wait(for: "another daemon") {
            driver.controller.connection.map { $0.url != lost.url } ?? false
        }
        let replacement = try connection()
        try driver.expect(replacement.owned, "the replacement is not owned")
        try await driver.wait(for: "the moved page") {
            driver.controller.page.isReady
                && driver.webView.url?.absoluteString.hasPrefix(replacement.url.absoluteString)
                    == true
        }
        try await driver.wait(for: "the session") {
            try await driver.text(".band-tab[data-active]") == "Chat"
        }
        try driver.expect(
            route?.contains(Self.sessionId) == true && driver.webView.url?.fragment() == route,
            "the route changed from \(route ?? "nothing")")
        try await driver.command(
            "session.prompt", ["sessionId": Self.sessionId, "text": "recovered"])
        try await driver.wait(for: "an answer") {
            try await lastAnswer().contains("recovered")
        }
    }

    private func lastAnswer() async throws -> String {
        try await driver.evaluate(
            "return [...document.querySelectorAll('.answer')].at(-1)?.textContent ?? ''")
    }

    private func reusesDaemon() async throws {
        let visitor = DaemonSupervisor(environment: workspace.environment(), bundle: app)
        let shared = try await visitor.connect()
        try driver.expect(
            shared == DaemonConnection(url: try connection().url, owned: false),
            "the visitor connected to \(shared)")
        visitor.stop()
        try driver.expect(
            await DaemonHealth.answers(shared.url), "the visitor stopped the daemon")
    }

    private func stopsDaemon() async throws {
        let url = try connection().url
        driver.controller.applicationWillTerminate(
            Notification(name: NSApplication.willTerminateNotification))
        try driver.expect(!(await DaemonHealth.answers(url)), "the daemon still answers")
        let endpoint = workspace.data.appendingPathComponent("daemon.json")
        try driver.expect(
            !FileManager.default.fileExists(atPath: endpoint.path), "daemon.json remains")
    }
}
