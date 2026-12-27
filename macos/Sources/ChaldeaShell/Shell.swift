import AppKit

public enum Shell {
    @MainActor
    public static func run() -> Never {
        launch(ShellController(options: ShellOptions()))
    }

    @MainActor
    package static func launch(_ delegate: any NSApplicationDelegate) -> Never {
        let application = NSApplication.shared
        application.setActivationPolicy(.regular)
        application.delegate = delegate
        withExtendedLifetime(delegate) { application.run() }
        exit(EXIT_SUCCESS)
    }
}
