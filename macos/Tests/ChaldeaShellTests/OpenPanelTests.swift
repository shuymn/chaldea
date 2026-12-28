import AppKit
import Testing
import WebKit

@testable import ChaldeaShell

@MainActor
struct OpenPanelTests {
    @Test(arguments: [(false, true), (true, false)])
    func thePanelOffersWhatThePageAllows(directories: Bool, multiple: Bool) {
        _ = NSApplication.shared
        let panel = WorkbenchPage.openPanel(
            allowsDirectories: directories, allowsMultipleSelection: multiple)
        #expect(panel.canChooseFiles)
        #expect(panel.canChooseDirectories == directories)
        #expect(panel.allowsMultipleSelection == multiple)
    }

    @Test func webKitFindsTheFilePicker() {
        let selector = #selector(
            WKUIDelegate.webView(_:runOpenPanelWith:initiatedByFrame:completionHandler:))
        #expect(WorkbenchPage.instancesRespond(to: selector))
    }
}
