import AppKit
import Testing
import WebKit

@testable import ChaldeaShell

@MainActor
@Suite(.serialized)
struct HostBridgeTests {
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
        let (loaded, continuation) = AsyncStream<Void>.makeStream()
        page.onLoad = { continuation.finish() }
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
        for await _ in loaded {}
    }

    private func evaluate(_ body: String) async throws -> Any? {
        try await page.webView.callAsyncJavaScript(body, contentWorld: .page)
    }

    @Test func theHostExistsBeforeThePageRuns() async throws {
        #expect(try await evaluate("return window.early") as? Bool == true)
    }

    @Test func aWidgetCannotReachTheHost() async throws {
        let answer = try await evaluate(
            """
            while (window.nested === undefined) {
              await new Promise((resolve) => setTimeout(resolve, 10));
            }
            return window.nested;
            """)
        #expect(answer as? String == "refused undefined")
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
            });
            await window.host.reportAttention({ count: 2 });
            await window.host.reportAttention({
              count: 1,
              alert: { sessionId: "a", mainSessionId: "b", title: "Title", status: "failed" },
            });
            await window.host.copyText("copied");
            """)
        let box = ChromeRegions.Box(x: 1.5, y: 0, width: 10, height: 36)
        #expect(
            messages == [
                .menuState(canCloseTab: true),
                .chromeRegions(ChromeRegions(dragRegions: [box], guardedRegions: [box])),
                .attention(Attention(count: 2)),
                .attention(
                    Attention(
                        count: 1,
                        alert: .init(
                            sessionId: "a", mainSessionId: "b", title: "Title", status: .failed))),
                .copyText("copied"),
            ])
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
        for _ in 0..<100 where seen.count < 8 {
            try await Task.sleep(for: .milliseconds(20))
            seen = try #require(
                try await evaluate(
                    """
                    const { fullscreen } = document.documentElement.dataset;
                    return [...window.seen, ...(fullscreen ? [fullscreen] : [])].map(String);
                    """) as? [String])
        }
        #expect(
            seen == [
                "new-session", "window-focus", "false", "window-focus", "true", "wake", "true",
                "true",
            ])
    }

    @Test func onlyTheDaemonStaysInTheWindow() throws {
        let home = URL(string: "http://127.0.0.1:4000/_cap_example/")
        let destination = { (url: String, mainFrame: Bool, newWindow: Bool) in
            WorkbenchPage.destination(
                of: URL(string: url)!, home: home, mainFrame: mainFrame, newWindow: newWindow)
        }
        #expect(destination("http://127.0.0.1:4000/_cap_example/#/", true, false) == .page)
        #expect(destination("http://127.0.0.1:4001/", true, false) == .browser)
        #expect(destination("https://example.com/", true, false) == .browser)
        #expect(destination("mailto:someone@example.com", true, false) == .browser)
        #expect(destination("https://example.com/", true, true) == .browser)
        #expect(destination("file:///etc/hosts", true, false) == .nowhere)
        #expect(destination("file:///etc/hosts", true, true) == .nowhere)
        #expect(destination("about:srcdoc", false, false) == .page)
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
            alert: .init(sessionId: "a", mainSessionId: "a", title: "Title", status: .approval))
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
