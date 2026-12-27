import AppKit
import UserNotifications

@MainActor
protocol AlertPoster: AnyObject {
    func post(_ alert: Attention.Alert)
}

@MainActor
final class AttentionCenter {
    private let poster: (any AlertPoster)?
    private let isWatched: () -> Bool

    init(poster: (any AlertPoster)?, isWatched: @escaping () -> Bool) {
        self.poster = poster
        self.isWatched = isWatched
    }

    static func badge(for count: Int) -> String? {
        count > 0 ? String(count) : nil
    }

    func update(_ attention: Attention) {
        NSApp.dockTile.badgeLabel = Self.badge(for: attention.count)
        if let alert = attention.alert, !isWatched() {
            poster?.post(alert)
        }
    }
}

@MainActor
final class UserNotificationPoster: NSObject, AlertPoster, UNUserNotificationCenterDelegate {
    private nonisolated static let sessionKey = "mainSessionId"
    private let center: UNUserNotificationCenter
    private let onOpen: (String) -> Void

    // UNUserNotificationCenter.current() raises an exception outside an app bundle.
    init?(bundle: Bundle = .main, onOpen: @escaping (String) -> Void) {
        guard bundle.bundleIdentifier != nil, bundle.bundleURL.pathExtension == "app" else {
            return nil
        }
        center = .current()
        self.onOpen = onOpen
        super.init()
        center.delegate = self
    }

    static func body(for status: Attention.Alert.Status) -> String {
        switch status {
        case .approval: "Waiting for approval"
        case .input: "Waiting for input"
        case .failed: "Failed"
        }
    }

    func post(_ alert: Attention.Alert) {
        let content = UNMutableNotificationContent()
        content.title = alert.title
        content.body = Self.body(for: alert.status)
        content.sound = .default
        content.userInfo = [Self.sessionKey: alert.mainSessionId]
        let request = UNNotificationRequest(
            identifier: alert.sessionId, content: content, trigger: nil)
        Task {
            guard (try? await center.requestAuthorization(options: [.alert, .sound])) == true else {
                return
            }
            try? await center.add(request)
        }
    }

    nonisolated func userNotificationCenter(
        _ center: UNUserNotificationCenter,
        willPresent notification: UNNotification,
        withCompletionHandler completionHandler:
            @escaping (UNNotificationPresentationOptions) -> Void
    ) {
        completionHandler([.banner, .sound])
    }

    nonisolated func userNotificationCenter(
        _ center: UNUserNotificationCenter,
        didReceive response: UNNotificationResponse,
        withCompletionHandler completionHandler: @escaping () -> Void
    ) {
        let userInfo = response.notification.request.content.userInfo
        let sessionId = userInfo[Self.sessionKey] as? String
        completionHandler()
        guard let sessionId else { return }
        Task { @MainActor in self.onOpen(sessionId) }
    }
}
