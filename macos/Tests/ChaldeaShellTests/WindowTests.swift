import AppKit
import Testing

@testable import ChaldeaShell

struct ChromeRegionsTests {
    private let regions = ChromeRegions(
        guardsMeasured: true,
        dragRegions: [.init(x: 0, y: 0, width: 600, height: 36)],
        interactiveRegions: [.init(x: 99, y: -1, width: 82, height: 38)],
        guardedRegions: [.init(x: 500, y: 700, width: 80, height: 24)])

    @Test(arguments: [
        (CGPoint(x: 50, y: 18), true, ChromeRegions.Press.drag),
        (CGPoint(x: 50, y: 18), false, .drag),
        (CGPoint(x: 99, y: 18), true, .content),
        (CGPoint(x: 180.5, y: 0), true, .content),
        (CGPoint(x: 181, y: 0), true, .drag),
        (CGPoint(x: 50, y: 36), true, .content),
        (CGPoint(x: 540, y: 710), true, .content),
        (CGPoint(x: 540, y: 710), false, .activation),
        (CGPoint(x: 400, y: 710), false, .content),
    ])
    func aPressIsResolvedByItsPlace(point: CGPoint, isKey: Bool, expected: ChromeRegions.Press) {
        #expect(regions.press(at: point, isKeyWindow: isKey) == expected)
    }

    @Test func anUnmeasuredPageOnlyActivatesTheWindow() {
        let unmeasured = ChromeRegions()
        #expect(unmeasured.press(at: .zero, isKeyWindow: false) == .activation)
        #expect(unmeasured.press(at: .zero, isKeyWindow: true) == .content)
    }
}

@MainActor
struct TrafficLightGeometryTests {
    @Test(arguments: [12.0, 14.0, 16.0])
    func everySizeIsCenteredClearOfTheSidebarButton(side: Double) {
        let size = CGSize(width: side, height: side)
        let frames = (0..<3).map { TrafficLights.frame(index: $0, size: size, windowHeight: 900) }
        #expect(frames.allSatisfy { 900 - $0.midY == 18 })
        #expect(frames[0].minX == 12)
        if side <= 14 {
            #expect(frames[2].maxX <= 72)
        }
    }

    @Test func thePitchFollowsTheButtonSize() {
        #expect(TrafficLights.pitch(buttonWidth: 12) == 20)
        #expect(TrafficLights.pitch(buttonWidth: 14) == 23)
    }
}

@MainActor
@Suite(.serialized)
struct MainWindowTests {
    private final class KeyWindow: MainWindow {
        var isKey = true
        override var isKeyWindow: Bool { isKey }
    }

    private let window: KeyWindow
    private let page: WorkbenchPage

    init() {
        _ = NSApplication.shared
        window = KeyWindow(autosaveName: nil)
        page = WorkbenchPage(
            window: window, inspectable: false, downloads: .savePanel, openExternally: { _ in })
        window.contentView = page.webView
        page.webView.regions = ChromeRegions(
            guardsMeasured: true,
            dragRegions: [.init(x: 0, y: 0, width: 600, height: 36)],
            interactiveRegions: [.init(x: 99, y: -1, width: 82, height: 38)],
            guardedRegions: [.init(x: 500, y: 700, width: 80, height: 24)])
    }

    private func press(_ x: CGFloat, _ y: CGFloat, clickCount: Int = 1) -> NSEvent {
        NSEvent.mouseEvent(
            with: .leftMouseDown, location: NSPoint(x: x, y: window.frame.height - y),
            modifierFlags: [], timestamp: 0, windowNumber: window.windowNumber, context: nil,
            eventNumber: 0, clickCount: clickCount, pressure: 1)!
    }

    private func runLoopPass() {
        RunLoop.main.run(until: .now + 0.05)
    }

    @Test func theContentReachesTheTopEdge() {
        #expect(window.minSize == NSSize(width: 640, height: 480))
        #expect(window.titlebarAppearsTransparent && window.titleVisibility == .hidden)
        #expect(window.appearance?.name == .darkAqua)
        #expect(!window.isMovableByWindowBackground)
        #expect(page.webView.frame.height == window.frame.height)
        let frameView = window.contentView?.superview
        for x in [90.0, 300.0] {
            let point = NSPoint(x: x, y: window.frame.height - 10)
            #expect(frameView?.hitTest(point)?.isDescendant(of: page.webView) == true)
        }
    }

    @Test func theWebViewIsOpaqueAndHiddenUntilItsPageLoads() throws {
        #expect(page.webView.value(forKey: "drawsBackground") as? Bool == true)
        let color = try #require(page.webView.underPageBackgroundColor.usingColorSpace(.sRGB))
        #expect(color.isClose(to: MainWindow.canvas))
        #expect(page.webView.alphaValue == 0)
    }

    @Test func theTrafficLightsStayInPlace() {
        let change: [() -> Void] = [
            {}, { window.title = "Renamed" },
            { window.setContentSize(NSSize(width: 800, height: 600)) },
            { window.setContentSize(NSSize(width: 1200, height: 700)) },
        ]
        for apply in change {
            apply()
            window.trafficLights.pin()
            let frames = window.trafficLights.frames
            #expect(frames.count == 3)
            #expect(frames.allSatisfy { window.frame.height - $0.midY == 18 })
            #expect(frames[0].minX == 12 && frames[2].maxX <= 72)
        }
    }

    @Test func theRunLoopRestoresMovedTrafficLights() throws {
        window.orderFrontRegardless()
        defer { window.close() }
        _ = window.trafficLights
        let button = try #require(window.standardWindowButton(.closeButton))
        button.setFrameOrigin(.zero)
        runLoopPass()
        #expect(window.trafficLights.frames.allSatisfy { window.frame.height - $0.midY == 18 })
    }

    @Test func aShortPressOnTheBarStartsADrag() {
        var drags = 0
        page.webView.drag = { _, _ in drags += 1 }
        page.webView.mouseDown(with: press(50, 18))
        #expect(drags == 1)
        page.webView.mouseDown(with: press(120, 18))
        #expect(drags == 1)
    }

    @Test func anActivatingClickSkipsOnlyGuardedActions() {
        #expect(!page.webView.acceptsFirstMouse(for: press(540, 710)))
        #expect(page.webView.acceptsFirstMouse(for: press(100, 300)))
        #expect(page.webView.acceptsFirstMouse(for: press(120, 18)))
    }

    @Test func theSystemPreferenceDecidesADoubleClick() {
        #expect(WorkbenchWebView.DoubleClickAction(preference: "Minimize") == .minimize)
        #expect(WorkbenchWebView.DoubleClickAction(preference: "None") == .none)
        #expect(WorkbenchWebView.DoubleClickAction(preference: "Maximize") == .zoom)
        #expect(WorkbenchWebView.DoubleClickAction(preference: nil) == .zoom)
    }
}
