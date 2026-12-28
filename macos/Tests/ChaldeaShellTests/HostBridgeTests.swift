import AppKit
import Testing
import WebKit

@testable import ChaldeaShell

@MainActor
@Suite(.serialized, .timeLimit(.minutes(1)))
struct HostBridgeTests {
    private enum Frame { case main, sub, new }

    private let window: MainWindow
    private let page: WorkbenchPage

    init() async throws {
        _ = NSApplication.shared
        window = MainWindow(autosaveName: nil)
        page = WorkbenchPage(
            window: window, inspectable: false, downloads: .savePanel, openExternally: { _ in })
        window.contentView = page.webView
        let home = URL(string: "http://127.0.0.1:1/")!
        page.load(home)
        var isLoaded = false
        page.onLoad = { isLoaded = true }
        page.webView.loadHTMLString(
            """
            <script>
              window.early = window.host?.nativeShell;
              window.addEventListener("message", ({ data }) => { window.nested = data; });
            </script>
            <iframe sandbox="allow-scripts" srcdoc="<script>
              const value = { text: 'taken' };
              window.webkit.messageHandlers.chaldea.postMessage({ type: 'copyText', value }).then(
                () => parent.postMessage('accepted', '*'),
                () => parent.postMessage('refused ' + typeof window.host, '*'),
              );
            </script>"></iframe>
            """, baseURL: home)
        try await wait(for: "the page") { isLoaded }
    }

    private func evaluate(_ body: String) async throws -> Any? {
        try await page.webView.callAsyncJavaScript(body, contentWorld: .page)
    }

    @Test func theHostExistsBeforeThePageRuns() async throws {
        #expect(try await evaluate("return window.early") as? Bool == true)
        #expect(page.webView.alphaValue == 1)
    }

    @Test func aMessageFromASubframeIsRefused() async throws {
        var answer: String?
        try await wait(for: "the subframe") {
            answer = try await evaluate("return window.nested ?? null") as? String
            return answer != nil
        }
        #expect(answer == "refused undefined")
    }

    @Test func aMessageFromAnotherOriginIsRefused() async throws {
        var messages: [HostMessage] = []
        page.onMessage = { messages.append($0) }
        page.load(URL(string: "http://127.0.0.1:2/")!)
        await #expect(throws: (any Error).self) {
            _ = try await evaluate("await window.host.copyText('taken')")
        }
        #expect(messages.isEmpty)
    }

    @Test func originsCompareEffectivePortsAndAddresses() {
        let origin = { WebOrigin(URL(string: $0)!) }
        #expect(origin("http://example.com/a") == origin("HTTP://EXAMPLE.com:80/b"))
        #expect(origin("https://example.com/") == origin("https://example.com:443/"))
        #expect(origin("http://[::1]:40/") == origin("http://[::1]:40/a"))
        #expect(origin("http://127.0.0.1:40/") != origin("http://127.0.0.1:41/"))
        #expect(origin("http://127.0.0.1:40/") != origin("https://127.0.0.1:40/"))
        #expect(origin("http://127.0.0.1:40/") != origin("http://[::1]:40/"))
    }

    @Test func thePageReportsTypedMessages() async throws {
        var messages: [HostMessage] = []
        page.onMessage = { messages.append($0) }
        _ = try await evaluate(
            """
            const box = { x: 1.5, y: 0, width: 10, height: 36 };
            await window.host.setMenuState({ canCloseTab: true });
            await window.host.updateChromeRegions({
              dragRegions: [box], interactiveRegions: [], guardedRegions: [box],
              guardsMeasured: true,
              guardsMeasured: true,
            });
            await window.host.reportAttention({ count: 2 });
            await window.host.reportAttention({
              count: 1,
              alert: { sessionId: "a", title: "Title", status: "failed" },
            });
            await window.host.copyText("copied");
            await window.host.daemonDisconnected();
            """)
        let box = ChromeRegions.Box(x: 1.5, y: 0, width: 10, height: 36)
        #expect(
            messages == [
                .menuState(canCloseTab: true),
                .chromeRegions(ChromeRegions(guardsMeasured: true, dragRegions: [box], guardedRegions: [box])),
                .attention(Attention(count: 2)),
                .attention(
                    Attention(
                        count: 1,
                        alert: .init(
                            sessionId: "a", title: "Title", status: .failed))),
                .copyText("copied"),
                .daemonDisconnected,
            ])
    }

    @Test func copiedTextKeepsItsRichForm() async throws {
        let pasteboard = NSPasteboard.withUniqueName()
        defer { pasteboard.releaseGlobally() }
        let controller = ShellController(
            options: ShellOptions(
                environment: [:], bundle: FileManager.default.temporaryDirectory,
                makeWindow: { MainWindow(autosaveName: nil) }, downloads: .savePanel,
                pasteboard: pasteboard, notifies: false, openExternally: { _ in },
                retries: { _ in false }))
        let home = URL(string: "http://127.0.0.1:1/")!
        controller.page.load(home)
        var isLoaded = false
        controller.page.onLoad = { isLoaded = true }
        controller.page.webView.loadHTMLString("", baseURL: home)
        try await wait(for: "the page") { isLoaded }
        let copy = { (call: String) in
            _ = try await controller.page.webView.callAsyncJavaScript(
                "await window.host.copyText(\(call))", contentWorld: .page)
        }
        try await copy("'plain', '<b>rich</b>'")
        #expect(pasteboard.string(forType: .string) == "plain")
        #expect(pasteboard.string(forType: .html) == "<b>rich</b>")
        try await copy("'plain'")
        #expect(pasteboard.string(forType: .string) == "plain")
        #expect(pasteboard.string(forType: .html) == nil)
    }

    @Test func aRequestedSessionWaitsForItsListener() async throws {
        _ = try await evaluate(
            """
            window.host.receive.open("first");
            window.host.receive.open("second");
            window.opened = [];
            const stop = window.host.onOpenSession((id) => window.opened.push(id));
            stop();
            window.host.onOpenSession((id) => window.opened.push(id));
            """)
        page.send(.open(sessionId: "third"))
        var opened: [String]?
        try await wait(for: "every session") {
            opened = try await evaluate("return window.opened") as? [String]
            return opened?.last == "third"
        }
        #expect(opened == ["second", "third"])
    }

    @Test func aNewDocumentForgetsTheRegionsOfThePrevious() async throws {
        page.webView.regions = ChromeRegions(guardsMeasured: true)
        var isLoaded = false
        page.onLoad = { isLoaded = true }
        page.webView.loadHTMLString("", baseURL: URL(string: "http://127.0.0.1:1/")!)
        try await wait(for: "another page") { isLoaded }
        #expect(!page.webView.regions.guardsMeasured)
    }

    @Test func anUnknownMessageIsRejected() async {
        await #expect(throws: (any Error).self) {
            _ = try await evaluate(
                "await window.webkit.messageHandlers.chaldea.postMessage({ type: 'other' })")
        }
    }

    @Test func signalsReachThePage() async throws {
        _ = try await evaluate(
            """
            window.seen = [];
            window.host.onMenuCommand((command) => window.seen.push(command));
            for (const type of ["wake", "window-focus"]) {
              window.addEventListener(`chaldea:${type}`, () =>
                window.seen.push(type, window.host.isWindowFocused()));
            }
            """)
        let signals: [HostSignal] = [
            .command(.newSession), .focus(false), .focus(true), .wake, .fullscreen(true),
        ]
        for signal in signals {
            page.send(signal)
        }
        var seen: [String] = []
        try await wait(for: "every signal") {
            seen = try #require(
                try await evaluate(
                    """
                    const { fullscreen } = document.documentElement.dataset;
                    return [...window.seen, ...(fullscreen ? [fullscreen] : [])].map(String);
                    """) as? [String])
            return seen.count >= 8
        }
        #expect(
            seen == [
                "new-session", "window-focus", "false", "window-focus", "true", "wake", "true",
                "true",
            ])
    }

    @Test func aMovedPageKeepsItsRoute() throws {
        let home = try #require(URL(string: "http://127.0.0.1:2/_cap_new/"))
        let address = { (current: String?) in
            WorkbenchPage.address(of: current.flatMap(URL.init), on: home).absoluteString
        }
        #expect(
            address("http://127.0.0.1:1/_cap_old/#/sessions/a%2Fb")
                == "http://127.0.0.1:2/_cap_new/#/sessions/a%2Fb")
        #expect(address("http://127.0.0.1:1/_cap_old/") == home.absoluteString)
        #expect(address(nil) == home.absoluteString)
    }

    @Test func onlyTheDaemonStaysInTheWindow() throws {
        let home = URL(string: "http://127.0.0.1:4000/_cap_example/")
        let destination = { (url: String, frame: Frame, followsLink: Bool) in
            WorkbenchPage.destination(
                of: URL(string: url)!, home: home, mainFrame: frame == .main,
                newWindow: frame == .new, followsLink: followsLink)
        }
        let inside = "http://127.0.0.1:4000/_cap_example/widgets/a"
        for followsLink in [true, false] {
            #expect(destination(inside, .main, followsLink) == .page)
            #expect(destination(inside, .sub, followsLink) == .page)
            #expect(destination(inside, .new, followsLink) == .browser)
            for url in ["http://127.0.0.1:4001/", "https://example.com/", "mailto:a@example.com"] {
                #expect(destination(url, .main, followsLink) == .browser)
                #expect(destination(url, .new, followsLink) == .browser)
                #expect(destination(url, .sub, followsLink) == (followsLink ? .browser : .nowhere))
            }
            for frame in [Frame.main, .sub, .new] {
                #expect(destination("file:///etc/hosts", frame, followsLink) == .nowhere)
            }
        }
        for url in ["about:blank", "about:srcdoc"] {
            #expect(destination(url, .sub, false) == .page)
            #expect(destination(url, .sub, true) == .nowhere)
            #expect(destination(url, .main, false) == .nowhere)
        }
        #expect(destination("data:text/html,a", .sub, false) == .nowhere)
    }
}

@MainActor
struct AttentionCenterTests {
    private final class Poster: AlertPoster {
        var titles: [String] = []
        func post(_ alert: Attention.Alert) { titles.append(alert.title) }
    }

    @Test func alertsArePostedOnlyWhileNobodyWatches() {
        _ = NSApplication.shared
        let poster = Poster()
        var watched = true
        let center = AttentionCenter(poster: poster, isWatched: { watched })
        let attention = Attention(
            count: 3,
            alert: .init(sessionId: "a", title: "Title", status: .approval))
        center.update(attention)
        #expect(poster.titles.isEmpty)
        #expect(NSApp.dockTile.badgeLabel == "3")
        watched = false
        center.update(attention)
        center.update(Attention(count: 0))
        #expect(poster.titles == ["Title"])
        #expect(NSApp.dockTile.badgeLabel == nil)
    }

    @Test func notificationsNeedAnAppBundle() {
        #expect(UserNotificationPoster(onOpen: { _ in }) == nil)
    }
}
