import AppKit
import WebKit

final class WorkbenchWebView: WKWebView {
    var regions = ChromeRegions()
    var drag: (NSWindow, NSEvent) -> Void = { $0.performDrag(with: $1) }
    private var withholdsPress = false

    override init(frame: CGRect, configuration: WKWebViewConfiguration) {
        super.init(frame: frame, configuration: configuration)
        setValue(false, forKey: "drawsBackground")
    }

    @available(*, unavailable)
    required init?(coder: NSCoder) {
        fatalError("init(coder:) is unavailable")
    }

    // AppKit asks only about a click that activates the window, and asks after it became key.
    override func acceptsFirstMouse(for event: NSEvent?) -> Bool {
        event.map { press(for: $0, isKeyWindow: false) != .activation } ?? true
    }

    // WebKit formats editable text on ⌘B and offers the menu only what the page leaves.
    override func performKeyEquivalent(with event: NSEvent) -> Bool {
        NSApp.mainMenu?.performKeyEquivalent(with: event) == true
            || super.performKeyEquivalent(with: event)
    }

    override func mouseDown(with event: NSEvent) {
        let press = press(for: event, isKeyWindow: window?.isKeyWindow ?? false)
        withholdsPress = press != .content
        switch press {
        case .content:
            super.mouseDown(with: event)
        case .activation:
            NSApp.activate()
            window?.makeKeyAndOrderFront(nil)
        case .drag:
            guard let window else { return }
            if event.clickCount == 2 {
                Self.doubleClick(window)
            } else {
                drag(window, event)
            }
        }
    }

    override func mouseDragged(with event: NSEvent) {
        if !withholdsPress {
            super.mouseDragged(with: event)
        }
    }

    override func mouseUp(with event: NSEvent) {
        if !withholdsPress {
            super.mouseUp(with: event)
        }
        withholdsPress = false
    }

    enum DoubleClickAction: Equatable {
        case minimize, zoom, none

        init(preference: String?) {
            switch preference {
            case "Minimize": self = .minimize
            case "None": self = .none
            default: self = .zoom
            }
        }
    }

    private static func doubleClick(_ window: NSWindow) {
        let preference = UserDefaults.standard.string(forKey: "AppleActionOnDoubleClick")
        switch DoubleClickAction(preference: preference) {
        case .minimize: window.performMiniaturize(nil)
        case .zoom: window.performZoom(nil)
        case .none: break
        }
    }

    private func press(for event: NSEvent, isKeyWindow: Bool) -> ChromeRegions.Press {
        let point = convert(event.locationInWindow, from: nil)
        return regions.press(
            at: isFlipped ? point : CGPoint(x: point.x, y: bounds.height - point.y),
            isKeyWindow: isKeyWindow)
    }
}
