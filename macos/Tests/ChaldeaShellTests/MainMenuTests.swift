import AppKit
import Testing

@testable import ChaldeaShell

@MainActor
private final class Target: NSObject, NSMenuItemValidation {
    var commands: [String] = []
    var isEnabled = true

    @objc func perform(command item: NSMenuItem) {
        commands.append(item.representedObject as? String ?? "")
    }

    func validateMenuItem(_ item: NSMenuItem) -> Bool { isEnabled }
}

@MainActor
@Suite(.serialized)
struct MainMenuTests {
    private let target = Target()
    private let menu: NSMenu

    init() {
        let application = NSApplication.shared
        menu = MainMenu(target: target, command: #selector(Target.perform(command:)))
            .install(in: application)
    }

    private func item(_ menuTitle: String, _ title: String) throws -> NSMenuItem {
        let submenu = try #require(menu.items.first { $0.title == menuTitle }?.submenu)
        return try #require(submenu.items.first { $0.title == title })
    }

    @Test func everyShortcutRunsItsCommandOnce() {
        for key in ["n", "j", "w", "b", ",", "f", "g", "e"] {
            #expect(menu.performKeyEquivalent(with: keyPress(key)))
        }
        #expect(menu.performKeyEquivalent(with: keyPress("G", [.command, .shift])))
        #expect(
            target.commands == [
                "new-session", "new-terminal", "close-tab", "toggle-sidebar", "open-settings",
                "find", "find-next", "use-selection-for-find", "find-previous",
            ])
    }

    @Test func aDisabledCommandDoesNotRun() {
        target.isEnabled = false
        _ = menu.performKeyEquivalent(with: keyPress("w"))
        #expect(target.commands.isEmpty)
    }

    @Test func closingTheWindowIsNotClosingATab() throws {
        let closeWindow = try item("File", "Close Window")
        #expect(closeWindow.action == #selector(NSWindow.performClose(_:)))
        #expect(closeWindow.target == nil)
        _ = menu.performKeyEquivalent(with: keyPress("W", [.command, .shift]))
        #expect(target.commands.isEmpty)
    }

    @Test func editingReachesTheResponderChain() throws {
        for (title, action) in [
            ("Undo", "undo:"), ("Redo", "redo:"), ("Cut", "cut:"), ("Copy", "copy:"),
            ("Paste", "paste:"), ("Select All", "selectAll:"),
        ] {
            let item = try item("Edit", title)
            #expect(item.action == Selector((action)) && item.target == nil)
        }
    }

    @Test func theSystemKnowsTheWindowAndHelpMenus() throws {
        #expect(NSApp.windowsMenu === menu.items.first { $0.title == "Window" }?.submenu)
        #expect(NSApp.helpMenu === menu.items.first { $0.title == "Help" }?.submenu)
        let fullScreen = try item("View", "Enter Full Screen")
        #expect(fullScreen.action == #selector(NSWindow.toggleFullScreen(_:)))
        #expect(fullScreen.keyEquivalentModifierMask == [.command, .control])
    }
}
