import AppKit
import WebKit

package struct ShellOptions {
    var environment = ProcessInfo.processInfo.environment
    var bundle = Bundle.main.bundleURL
    var makeWindow: @MainActor () -> MainWindow = { MainWindow(autosaveName: "ChaldeaMainWindow") }
    var downloads = Downloads.Destination.savePanel
    var pasteboard = NSPasteboard.general
    var notifies = true
    var openExternally: (URL) -> Void = { NSWorkspace.shared.open($0) }
    var retries: @MainActor (any Error) -> Bool = Self.askToRetry

    init() {}

    package init(
        environment: [String: String],
        bundle: URL,
        makeWindow: @escaping @MainActor () -> MainWindow,
        downloads: Downloads.Destination,
        pasteboard: NSPasteboard,
        notifies: Bool,
        openExternally: @escaping (URL) -> Void,
        retries: @escaping @MainActor (any Error) -> Bool
    ) {
        self.environment = environment
        self.bundle = bundle
        self.makeWindow = makeWindow
        self.downloads = downloads
        self.pasteboard = pasteboard
        self.notifies = notifies
        self.openExternally = openExternally
        self.retries = retries
    }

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
package final class ShellController: NSObject {
    // A daemon that shuts down keeps its data directory locked for up to ten seconds.
    private static let lockTimeout: Duration = .seconds(12)
    private static let lockRetryInterval: Duration = .milliseconds(250)
    private static let retryInterval: Duration = .seconds(1)

    package let window: MainWindow
    package let page: WorkbenchPage
    private let options: ShellOptions
    private var attention: AttentionCenter?
    private var canCloseTab = false
    private var activity: (any NSObjectProtocol)?
    package private(set) var supervisor: DaemonSupervisor?
    package private(set) var connection: DaemonConnection?
    private var recovery: Task<Void, Never>?
    private var needsDaemonCheck = false
    private var requestedSession: String?

    package init(options: ShellOptions) {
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
        var started = ContinuousClock.now
        while true {
            do {
                let connection = try await reachDaemon()
                self.connection = connection
                return connection
            } catch {
                let isLocked = (error as? DaemonError)?.isLockContention ?? false
                let limit = isLocked ? max(patience, Self.lockTimeout) : patience
                if .now < started + limit {
                    try? await Task.sleep(
                        for: isLocked ? Self.lockRetryInterval : Self.retryInterval)
                } else if options.retries(error) {
                    started = .now
                } else {
                    NSApp.terminate(nil)
                    return nil
                }
            }
        }
    }

    private func reachDaemon() async throws -> DaemonConnection {
        let environment = await ShellEnvironment.resolve(from: options.environment)
        let supervisor = DaemonSupervisor(environment: environment, bundle: options.bundle)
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

    package func open(sessionId: String) {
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
        case .copyText(let text, let html):
            options.pasteboard.clearContents()
            options.pasteboard.setString(text, forType: .string)
            if let html {
                options.pasteboard.setString(html, forType: .html)
            }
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
        guard let command = command(of: item), command.repeats || !isKeyRepeat else { return }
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
    package func validateMenuItem(_ item: NSMenuItem) -> Bool {
        guard connection != nil else { return false }
        return switch command(of: item) {
        case .newSession, .openSettings: true
        case .newTerminal, .toggleSidebar, .find, .findNext, .findPrevious, .useSelectionForFind:
            window.isVisible
        case .closeTab: window.isVisible && canCloseTab
        case nil: false
        }
    }
}

extension ShellController: NSApplicationDelegate {
    package func applicationWillFinishLaunching(_ notification: Notification) {
        NSWindow.allowsAutomaticWindowTabbing = false
        MainMenu(target: self, command: #selector(performCommand(_:))).install(in: NSApp)
    }

    package func applicationDidFinishLaunching(_ notification: Notification) {
        activity = ProcessInfo.processInfo.beginActivity(
            options: .userInitiatedAllowingIdleSystemSleep,
            reason: "Sessions report when they wait for the operator")
        NSWorkspace.shared.notificationCenter.addObserver(
            self, selector: #selector(machineDidWake(_:)),
            name: NSWorkspace.didWakeNotification, object: nil)
        showWindow()
        Task { await connect() }
    }

    package func applicationShouldTerminateAfterLastWindowClosed(_ sender: NSApplication) -> Bool {
        false
    }

    package func applicationShouldHandleReopen(
        _ sender: NSApplication, hasVisibleWindows: Bool
    ) -> Bool {
        if !hasVisibleWindows {
            showWindow()
        }
        return hasVisibleWindows
    }

    package func applicationSupportsSecureRestorableState(_ app: NSApplication) -> Bool {
        true
    }

    package func applicationWillTerminate(_ notification: Notification) {
        supervisor?.stop()
    }
}

extension ShellController: NSWindowDelegate {
    package func windowDidBecomeKey(_ notification: Notification) {
        page.send(.focus(true))
    }

    package func windowDidResignKey(_ notification: Notification) {
        page.send(.focus(false))
    }

    package func windowWillEnterFullScreen(_ notification: Notification) {
        page.send(.fullscreen(true))
    }

    package func windowWillExitFullScreen(_ notification: Notification) {
        page.send(.fullscreen(false))
    }

    package func windowDidFailToEnterFullScreen(_ window: NSWindow) {
        page.send(.fullscreen(false))
    }

    package func windowDidFailToExitFullScreen(_ window: NSWindow) {
        page.send(.fullscreen(true))
    }
}
