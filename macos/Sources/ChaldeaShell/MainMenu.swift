import AppKit

@MainActor
struct MainMenu {
    unowned let target: AnyObject
    let command: Selector

    @discardableResult
    func install(in application: NSApplication) -> NSMenu {
        let windows = windowMenu()
        let help = NSMenu(title: "Help")
        let main = NSMenu()
        for menu in [applicationMenu(), fileMenu(), editMenu(), viewMenu(), windows, help] {
            let item = NSMenuItem(title: menu.title, action: nil, keyEquivalent: "")
            item.submenu = menu
            main.addItem(item)
        }
        application.mainMenu = main
        application.windowsMenu = windows
        application.helpMenu = help
        return main
    }

    private func applicationMenu() -> NSMenu {
        menu(
            "Chaldea",
            [
                item("About Chaldea", #selector(NSApplication.orderFrontStandardAboutPanel(_:))),
                .separator(),
                shell("Settings…", .openSettings, ","),
                .separator(),
                item("Hide Chaldea", #selector(NSApplication.hide(_:)), "h"),
                item(
                    "Hide Others", #selector(NSApplication.hideOtherApplications(_:)), "h",
                    [.command, .option]),
                item("Show All", #selector(NSApplication.unhideAllApplications(_:))),
                .separator(),
                item("Quit Chaldea", #selector(NSApplication.terminate(_:)), "q"),
            ])
    }

    private func fileMenu() -> NSMenu {
        menu(
            "File",
            [
                shell("New Session", .newSession, "n"),
                shell("New Terminal", .newTerminal, "j"),
                .separator(),
                shell("Close Tab", .closeTab, "w"),
                item("Close Window", #selector(NSWindow.performClose(_:)), "W", [.command, .shift]),
            ])
    }

    private func editMenu() -> NSMenu {
        menu(
            "Edit",
            [
                item("Undo", Selector(("undo:")), "z"),
                item("Redo", Selector(("redo:")), "Z", [.command, .shift]),
                .separator(),
                item("Cut", #selector(NSText.cut(_:)), "x"),
                item("Copy", #selector(NSText.copy(_:)), "c"),
                item("Paste", #selector(NSText.paste(_:)), "v"),
                item("Select All", #selector(NSText.selectAll(_:)), "a"),
                .separator(),
                shell("Find…", .find, "f"),
                shell("Find Next", .findNext, "g"),
                shell("Find Previous", .findPrevious, "G", [.command, .shift]),
                shell("Use Selection for Find", .useSelectionForFind, "e"),
            ])
    }

    private func viewMenu() -> NSMenu {
        menu(
            "View",
            [
                shell("Toggle Sidebar", .toggleSidebar, "b"),
                .separator(),
                item(
                    "Enter Full Screen", #selector(NSWindow.toggleFullScreen(_:)), "f",
                    [.command, .control]),
            ])
    }

    private func windowMenu() -> NSMenu {
        menu(
            "Window",
            [
                item("Minimize", #selector(NSWindow.performMiniaturize(_:)), "m"),
                item("Zoom", #selector(NSWindow.performZoom(_:))),
                .separator(),
                item("Bring All to Front", #selector(NSApplication.arrangeInFront(_:))),
            ])
    }

    private func menu(_ title: String, _ items: [NSMenuItem]) -> NSMenu {
        let menu = NSMenu(title: title)
        menu.items = items
        return menu
    }

    private func item(
        _ title: String, _ action: Selector, _ key: String = "",
        _ modifiers: NSEvent.ModifierFlags = .command
    ) -> NSMenuItem {
        let item = NSMenuItem(title: title, action: action, keyEquivalent: key)
        item.keyEquivalentModifierMask = modifiers
        return item
    }

    private func shell(
        _ title: String, _ shellCommand: ShellCommand, _ key: String,
        _ modifiers: NSEvent.ModifierFlags = .command
    ) -> NSMenuItem {
        let item = item(title, command, key, modifiers)
        item.target = target
        item.representedObject = shellCommand.rawValue
        return item
    }
}
