import AppKit
import WebKit

@MainActor
package final class Downloads: NSObject, WKDownloadDelegate {
    package enum Destination {
        case savePanel
        case directory(URL)
    }

    private struct Transfer {
        let staged: URL
        let destination: URL
    }

    private let destination: Destination
    private weak var window: NSWindow?
    private var transfers: [ObjectIdentifier: Transfer] = [:]
    package private(set) var finished: [URL] = []

    init(destination: Destination, window: NSWindow?) {
        self.destination = destination
        self.window = window
    }

    package func download(
        _ download: WKDownload,
        decideDestinationUsing response: URLResponse,
        suggestedFilename: String
    ) async -> URL? {
        guard let chosen = await choose(suggestedFilename) else { return nil }
        do {
            let staging = try FileManager.default.url(
                for: .itemReplacementDirectory, in: .userDomainMask,
                appropriateFor: chosen, create: true)
            let staged = staging.appendingPathComponent(chosen.lastPathComponent)
            transfers[ObjectIdentifier(download)] = Transfer(staged: staged, destination: chosen)
            return staged
        } catch {
            report(error)
            return nil
        }
    }

    package func downloadDidFinish(_ download: WKDownload) {
        guard let transfer = transfers.removeValue(forKey: ObjectIdentifier(download)) else { return }
        defer { discard(transfer) }
        do {
            _ = try FileManager.default.replaceItemAt(transfer.destination, withItemAt: transfer.staged)
            finished.append(transfer.destination)
        } catch {
            report(error)
        }
    }

    package func download(_ download: WKDownload, didFailWithError error: any Error, resumeData: Data?) {
        guard let transfer = transfers.removeValue(forKey: ObjectIdentifier(download)) else { return }
        discard(transfer)
        report(error)
    }

    private func discard(_ transfer: Transfer) {
        try? FileManager.default.removeItem(at: transfer.staged.deletingLastPathComponent())
    }

    private func choose(_ name: String) async -> URL? {
        switch destination {
        case .directory(let directory):
            return directory.appendingPathComponent(name)
        case .savePanel:
            let panel = NSSavePanel()
            panel.nameFieldStringValue = name
            panel.canCreateDirectories = true
            let response =
                if let window { await panel.beginSheetModal(for: window) } else { await panel.begin() }
            return response == .OK ? panel.url : nil
        }
    }

    private func report(_ error: any Error) {
        guard case .savePanel = destination, let window else {
            NSLog("download failed: %@", error.localizedDescription)
            return
        }
        NSAlert(error: error).beginSheetModal(for: window)
    }
}
