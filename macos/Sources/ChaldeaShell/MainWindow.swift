import AppKit

open class MainWindow: NSWindow {
    static let defaultSize = NSSize(width: 1440, height: 900)
    package static let canvas = NSColor(
        srgbRed: 0x1B / 255.0, green: 0x1B / 255.0, blue: 0x1B / 255.0, alpha: 1)

    package private(set) lazy var trafficLights = TrafficLights(window: self)

    public init(autosaveName: String?) {
        super.init(
            contentRect: NSRect(origin: .zero, size: Self.defaultSize),
            styleMask: [.titled, .closable, .miniaturizable, .resizable, .fullSizeContentView],
            backing: .buffered,
            defer: false)
        title = "Chaldea"
        titlebarAppearsTransparent = true
        titleVisibility = .hidden
        titlebarSeparatorStyle = .none
        appearance = NSAppearance(named: .darkAqua)
        backgroundColor = Self.canvas
        isMovableByWindowBackground = false
        isReleasedWhenClosed = false
        collectionBehavior.insert(.fullScreenPrimary)
        minSize = NSSize(width: 640, height: 480)
        if let autosaveName {
            if !setFrameUsingName(autosaveName) {
                center()
            }
            setFrameAutosaveName(autosaveName)
        } else {
            center()
        }
        trafficLights.pin()
    }
}
