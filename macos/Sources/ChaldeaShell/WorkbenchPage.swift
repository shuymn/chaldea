import AppKit
import WebKit

@MainActor
package final class WorkbenchPage: NSObject {
    enum Destination: Equatable {
        case page, browser, nowhere
    }

    package let webView: WorkbenchWebView
    package let downloads: Downloads
    var onMessage: (HostMessage) -> Void = { _ in }
    var onLoad: () -> Void = {}
    private let openExternally: (URL) -> Void
    private var home: URL?
    // WebKit paints white until a document draws, so the canvas of the window shows meanwhile.
    package private(set) var isReady = false {
        didSet { webView.alphaValue = isReady ? 1 : 0 }
    }

    init(
        window: NSWindow,
        inspectable: Bool,
        downloads destination: Downloads.Destination,
        openExternally: @escaping (URL) -> Void
    ) {
        let configuration = WKWebViewConfiguration()
        configuration.websiteDataStore = .nonPersistent()
        configuration.preferences.inactiveSchedulingPolicy = .none
        configuration.preferences.setValue(inspectable, forKey: "developerExtrasEnabled")
        configuration.userContentController.addUserScript(
            WKUserScript(
                source: HostScript.source, injectionTime: .atDocumentStart, forMainFrameOnly: true))
        webView = WorkbenchWebView(frame: window.contentLayoutRect, configuration: configuration)
        webView.isInspectable = inspectable
        webView.alphaValue = 0
        downloads = Downloads(destination: destination, window: window)
        self.openExternally = openExternally
        super.init()
        configuration.userContentController.addScriptMessageHandler(
            WeakReplyHandler(self), contentWorld: .page, name: HostScript.handler)
        webView.navigationDelegate = self
        webView.uiDelegate = self
    }

    func load(_ url: URL) {
        home = url
        isReady = false
        webView.load(URLRequest(url: url))
    }

    func move(to url: URL) {
        load(Self.address(of: webView.url, on: url))
    }

    static func address(of current: URL?, on home: URL) -> URL {
        var components = URLComponents(url: home, resolvingAgainstBaseURL: false)
        components?.percentEncodedFragment = current?.fragment(percentEncoded: true)
        return components?.url ?? home
    }

    func send(_ signal: HostSignal) {
        Task {
            _ = try? await webView.callAsyncJavaScript(
                HostScript.deliver, arguments: ["name": signal.name, "value": signal.value],
                contentWorld: .page)
        }
    }

    static func destination(
        of url: URL, home: URL?, mainFrame: Bool, newWindow: Bool, followsLink: Bool
    ) -> Destination {
        if !newWindow, let home, WebOrigin(url) == WebOrigin(home) {
            return .page
        }
        let embedded = !mainFrame && !newWindow && !followsLink
        if embedded {
            return ["about:blank", "about:srcdoc"].contains(url.absoluteString) ? .page : .nowhere
        }
        return ["http", "https", "mailto"].contains(url.scheme?.lowercased()) ? .browser : .nowhere
    }

    fileprivate func receive(_ message: WKScriptMessage) -> (Any?, String?) {
        let frame = message.frameInfo
        guard frame.isMainFrame, let home, WebOrigin(frame.securityOrigin) == WebOrigin(home) else {
            return (nil, "unavailable in this frame")
        }
        do {
            onMessage(try HostMessage(body: message.body))
            return (nil, nil)
        } catch {
            return (nil, "invalid message")
        }
    }
}

private final class WeakReplyHandler: NSObject, WKScriptMessageHandlerWithReply {
    private weak var page: WorkbenchPage?

    init(_ page: WorkbenchPage) {
        self.page = page
    }

    func userContentController(
        _ userContentController: WKUserContentController,
        didReceive message: WKScriptMessage
    ) async -> (Any?, String?) {
        page?.receive(message) ?? (nil, "the window is closed")
    }
}

extension WorkbenchPage: WKNavigationDelegate, WKUIDelegate {
    package func webView(
        _ webView: WKWebView,
        decidePolicyFor navigationAction: WKNavigationAction
    ) async -> WKNavigationActionPolicy {
        guard let url = navigationAction.request.url else { return .cancel }
        let frame = navigationAction.targetFrame
        switch Self.destination(
            of: url, home: home, mainFrame: frame?.isMainFrame ?? false, newWindow: frame == nil,
            followsLink: navigationAction.navigationType == .linkActivated)
        {
        case .page:
            return navigationAction.shouldPerformDownload ? .download : .allow
        case .browser:
            openExternally(url)
            return .cancel
        case .nowhere:
            return .cancel
        }
    }

    package func webView(
        _ webView: WKWebView, createWebViewWith configuration: WKWebViewConfiguration,
        for navigationAction: WKNavigationAction, windowFeatures: WKWindowFeatures
    ) -> WKWebView? {
        if let url = navigationAction.request.url,
            Self.destination(
                of: url, home: home, mainFrame: false, newWindow: true, followsLink: false)
                == .browser
        {
            openExternally(url)
        }
        return nil
    }

    static func openPanel(allowsDirectories: Bool, allowsMultipleSelection: Bool) -> NSOpenPanel {
        let panel = NSOpenPanel()
        panel.canChooseFiles = true
        panel.canChooseDirectories = allowsDirectories
        panel.allowsMultipleSelection = allowsMultipleSelection
        return panel
    }

    package func webView(
        _ webView: WKWebView, runOpenPanelWith parameters: WKOpenPanelParameters,
        initiatedByFrame frame: WKFrameInfo
    ) async -> [URL]? {
        let panel = Self.openPanel(
            allowsDirectories: parameters.allowsDirectories,
            allowsMultipleSelection: parameters.allowsMultipleSelection)
        let response =
            if let window = webView.window {
                await panel.beginSheetModal(for: window)
            } else {
                await panel.begin()
            }
        return response == .OK ? panel.urls : nil
    }

    package func webView(
        _ webView: WKWebView,
        decidePolicyFor navigationResponse: WKNavigationResponse
    ) async -> WKNavigationResponsePolicy {
        let disposition = (navigationResponse.response as? HTTPURLResponse)?
            .value(forHTTPHeaderField: "Content-Disposition")
        let attached = disposition?.lowercased().hasPrefix("attachment") ?? false
        return attached || !navigationResponse.canShowMIMEType ? .download : .allow
    }

    package func webView(
        _ webView: WKWebView, navigationAction: WKNavigationAction, didBecome download: WKDownload
    ) {
        download.delegate = downloads
    }

    package func webView(
        _ webView: WKWebView, navigationResponse: WKNavigationResponse,
        didBecome download: WKDownload
    ) {
        download.delegate = downloads
    }

    package func webView(_ webView: WKWebView, didCommit navigation: WKNavigation!) {
        self.webView.regions = ChromeRegions()
    }

    package func webView(_ webView: WKWebView, didFinish navigation: WKNavigation!) {
        isReady = true
        onLoad()
    }

    package func webViewWebContentProcessDidTerminate(_ webView: WKWebView) {
        self.webView.regions = ChromeRegions()
        isReady = false
        webView.reload()
    }
}
