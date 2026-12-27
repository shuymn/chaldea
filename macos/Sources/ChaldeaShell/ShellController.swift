import AppKit
import WebKit

struct ShellOptions {
    var environment = ProcessInfo.processInfo.environment
    var makeWindow: @MainActor () -> MainWindow = { MainWindow(autosaveName: "ChaldeaMainWindow") }
    var downloads = Downloads.Destination.savePanel
    var pasteboard = NSPasteboard.general
    var notifies = true
    var openExternally: (URL) -> Void = { NSWorkspace.shared.open($0) }
    var retries: @MainActor (any Error) -> Bool = Self.askToRetry

    @MainActor
    private static func askToRetry(after error: any Error) -> Bool {
        let alert = NSAlert()
        alert.alertStyle = .critical
        alert.messageText = "Chaldea could not start its daemon"
        alert.informativeText = error.localizedDescription
        alert.addButton(withTitle: "Retry")
        alert.addButton(withTitle: "Quit")
        return alert.runModal() == .alertFirstButtonReturn
    }
}

@MainActor
final class ShellController: NSObject {
    // A daemon that shuts down keeps its data directory locked for up to ten seconds.
    private static let lockTimeout: Duration = .seconds(12)

    let window: MainWindow
    let page: WorkbenchPage
    private let options: ShellOptions
    private var attention: AttentionCenter?
    private var canCloseTab = false
    private var activity: (any NSObjectProtocol)?
    private(set) var supervisor: DaemonSupervisor?
    private(set) var connection: DaemonConnection?
    private var recovery: Task<Void, Never>?
    private var needsDaemonCheck = false
    private var requestedSession: String?

    init(options: ShellOptions) {
        self.options = options
        window = options.makeWindow()
        page = WorkbenchPage(
            window: window,
            inspectable: options.environment["CHALDEA_DEV"] == "1",
            downloads: options.downloads,
            openExternally: options.openExternally)
        super.init()
        window.contentView = page.webView
        window.delegate = self
        window.initialFirstResponder = page.webView
        page.onMessage = { [weak self] in self?.receive($0) }
        page.onLoad = { [weak self] in
            self?.describeWindow()
            self?.openRequestedSession()
        }
        attention = AttentionCenter(
            poster: options.notifies
                ? UserNotificationPoster { [weak self] in self?.open(sessionId: $0) } : nil,
            isWatched: { [weak self] in self?.isWatched ?? false })
    }

    private var isWatched: Bool { NSApp.isActive && window.isVisible && window.isKeyWindow }

    func connect() async {
        if let url = await establish(retryingFor: .zero)?.url {
            page.load(url)
        }
    }

    private func establish(retryingFor patience: Duration) async -> DaemonConnection? {
        var deadline = ContinuousClock.now + patience
        while true {
            do {
                let connection = try await reachDaemon()
                self.connection = connection
                return connection
            } catch {
                if .now < deadline {
                    try? await Task.sleep(for: .seconds(1))
                } else if options.retries(error) {
                    deadline = .now + patience
                } else {
                    NSApp.terminate(nil)
                    return nil
                }
            }
        }
    }

    private func reachDaemon() async throws -> DaemonConnection {
        let environment = await ShellEnvironment.resolve(from: options.environment)
        let supervisor = DaemonSupervisor(environment: environment)
        supervisor.onUnexpectedExit = { [weak self] in self?.checkDaemon() }
        self.supervisor = supervisor
        return try await supervisor.connect()
    }

    private func checkDaemon() {
        needsDaemonCheck = true
        guard recovery == nil else { return }
        recovery = Task {
            while needsDaemonCheck {
                needsDaemonCheck = false
                await recoverDaemon()
            }
            recovery = nil
        }
    }

    private func recoverDaemon() async {
        guard let lost = connection, supervisor?.isRunning != true,
            !(await DaemonHealth.answers(lost.url))
        else { return }
        connection = nil
        if let url = await establish(retryingFor: Self.lockTimeout)?.url, url != lost.url {
            page.move(to: url)
        }
    }

    func showWindow() {
        NSApp.activate()
        if window.isMiniaturized {
            window.deminiaturize(nil)
        }
        window.makeKeyAndOrderFront(nil)
    }

    func open(sessionId: String) {
        showWindow()
        requestedSession = sessionId
        openRequestedSession()
    }

    private func openRequestedSession() {
        guard page.isReady, let sessionId = requestedSession else { return }
        requestedSession = nil
        page.send(.open(sessionId: sessionId))
    }

    private func describeWindow() {
        page.send(.focus(window.isKeyWindow))
        page.send(.fullscreen(window.styleMask.contains(.fullScreen)))
    }

    private func receive(_ message: HostMessage) {
        switch message {
        case .copyText(let text):
            options.pasteboard.clearContents()
            options.pasteboard.setString(text, forType: .string)
        case .menuState(let canCloseTab):
            self.canCloseTab = canCloseTab
        case .chromeRegions(let regions):
            page.webView.regions = regions
        case .attention(let attention):
            self.attention?.update(attention)
        case .daemonDisconnected:
            checkDaemon()
        }
    }

    @objc private func performCommand(_ item: NSMenuItem) {
        guard let command = command(of: item), !isKeyRepeat else { return }
        if !window.isVisible {
            showWindow()
        }
        page.send(.command(command))
    }

    private var isKeyRepeat: Bool {
        guard let event = NSApp.currentEvent, event.type == .keyDown else { return false }
        return event.isARepeat
    }

    private func command(of item: NSMenuItem) -> ShellCommand? {
        (item.representedObject as? String).flatMap(ShellCommand.init)
    }

    @objc private func machineDidWake(_ notification: Notification) {
        page.send(.wake)
    }
}

extension ShellController: NSMenuItemValidation {
    func validateMenuItem(_ item: NSMenuItem) -> Bool {
        guard connection != nil else { return false }
        return switch command(of: item) {
        case .newSession, .openSettings: true
        case .newTerminal, .toggleSidebar: window.isVisible
        case .closeTab: window.isVisible && canCloseTab
        case nil: false
        }
    }
}

extension ShellController: NSApplicationDelegate {
    func applicationWillFinishLaunching(_ notification: Notification) {
        NSWindow.allowsAutomaticWindowTabbing = false
        MainMenu(target: self, command: #selector(performCommand(_:))).install(in: NSApp)
    }

    func applicationDidFinishLaunching(_ notification: Notification) {
        activity = ProcessInfo.processInfo.beginActivity(
            options: .userInitiatedAllowingIdleSystemSleep,
            reason: "Sessions report when they wait for the operator")
        NSWorkspace.shared.notificationCenter.addObserver(
            self, selector: #selector(machineDidWake(_:)),
            name: NSWorkspace.didWakeNotification, object: nil)
        showWindow()
        Task { await connect() }
    }

    func applicationShouldTerminateAfterLastWindowClosed(_ sender: NSApplication) -> Bool {
        false
    }

    func applicationShouldHandleReopen(
        _ sender: NSApplication, hasVisibleWindows: Bool
    ) -> Bool {
        if !hasVisibleWindows {
            showWindow()
        }
        return hasVisibleWindows
    }

    func applicationSupportsSecureRestorableState(_ app: NSApplication) -> Bool {
        true
    }

    func applicationWillTerminate(_ notification: Notification) {
        supervisor?.stop()
    }
}

extension ShellController: NSWindowDelegate {
    func windowDidBecomeKey(_ notification: Notification) {
        page.send(.focus(true))
    }

    func windowDidResignKey(_ notification: Notification) {
        page.send(.focus(false))
    }

    func windowWillEnterFullScreen(_ notification: Notification) {
        page.send(.fullscreen(true))
    }

    func windowWillExitFullScreen(_ notification: Notification) {
        page.send(.fullscreen(false))
    }

    func windowDidFailToEnterFullScreen(_ window: NSWindow) {
        page.send(.fullscreen(false))
    }

    func windowDidFailToExitFullScreen(_ window: NSWindow) {
        page.send(.fullscreen(true))
    }
}
