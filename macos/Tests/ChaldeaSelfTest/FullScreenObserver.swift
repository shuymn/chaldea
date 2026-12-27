import AppKit

@MainActor
final class FullScreenObserver: NSObject, NSWindowDelegate {
    enum State {
        case unchanged, entered, exited, failed
    }

    private nonisolated(unsafe) let base: any NSWindowDelegate
    private(set) var state = State.unchanged

    init(forwardingTo base: any NSWindowDelegate) {
        self.base = base
    }

    func reset() {
        state = .unchanged
    }

    override func responds(to selector: Selector!) -> Bool {
        super.responds(to: selector) || base.responds(to: selector)
    }

    override func forwardingTarget(for selector: Selector!) -> Any? {
        base
    }

    func windowDidEnterFullScreen(_ notification: Notification) {
        state = .entered
    }

    func windowDidExitFullScreen(_ notification: Notification) {
        state = .exited
    }

    func windowDidFailToEnterFullScreen(_ window: NSWindow) {
        state = .failed
        base.windowDidFailToEnterFullScreen?(window)
    }

    func windowDidFailToExitFullScreen(_ window: NSWindow) {
        state = .failed
        base.windowDidFailToExitFullScreen?(window)
    }
}
