import AppKit

public enum Shell {
    @MainActor
    public static func run(arguments: [String]) -> Never {
        switch arguments.first {
        case SelfTestAgent.argument:
            SelfTestAgent.serve()
        case SelfTest.argument:
            SelfTest.run()
        default:
            launch(ShellController(options: ShellOptions()))
        }
    }

    @MainActor
    static func launch(_ delegate: any NSApplicationDelegate) -> Never {
        let application = NSApplication.shared
        application.setActivationPolicy(.regular)
        application.delegate = delegate
        withExtendedLifetime(delegate) { application.run() }
        exit(EXIT_SUCCESS)
    }
}
