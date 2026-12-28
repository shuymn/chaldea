import AppKit

@MainActor
package final class TrafficLights {
    package static let centerFromTop: CGFloat = 18
    package static let leading: CGFloat = 12
    private static let kinds: [NSWindow.ButtonType] = [
        .closeButton, .miniaturizeButton, .zoomButton,
    ]
    // Core Animation commits at order 2000000 of the same activities.
    private static let beforeCommit = 1_999_999

    private weak var window: NSWindow?
    private nonisolated(unsafe) var observer: CFRunLoopObserver?

    init(window: NSWindow) {
        self.window = window
        observer = CFRunLoopObserverCreateWithHandler(
            nil, CFRunLoopActivity([.beforeWaiting, .exit]).rawValue, true, Self.beforeCommit
        ) { [weak self] _, _ in
            MainActor.assumeIsolated { self?.pin() }
        }
        CFRunLoopAddObserver(CFRunLoopGetMain(), observer, .commonModes)
    }

    deinit {
        observer.map(CFRunLoopObserverInvalidate)
    }

    static func pitch(buttonWidth: CGFloat) -> CGFloat {
        buttonWidth >= 14 ? 23 : 20
    }

    static func frame(index: Int, size: CGSize, windowHeight: CGFloat) -> CGRect {
        CGRect(
            x: leading + CGFloat(index) * pitch(buttonWidth: size.width),
            y: windowHeight - centerFromTop - size.height / 2,
            width: size.width,
            height: size.height)
    }

    package var frames: [CGRect] {
        buttons.map { $0.convert($0.bounds, to: nil) }
    }

    func pin() {
        guard let window, !window.styleMask.contains(.fullScreen) else { return }
        for (index, button) in buttons.enumerated() {
            guard let container = button.superview else { continue }
            let target = Self.frame(
                index: index, size: button.frame.size, windowHeight: window.frame.height)
            let origin = container.convert(target, from: nil).origin
            if button.frame.origin != origin {
                button.setFrameOrigin(origin)
            }
        }
    }

    private var buttons: [NSButton] {
        Self.kinds.compactMap { window?.standardWindowButton($0) }
    }
}
