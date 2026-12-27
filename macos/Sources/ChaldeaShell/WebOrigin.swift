import WebKit

struct WebOrigin: Equatable {
    private let scheme: String
    private let host: String
    private let port: Int

    init(_ url: URL) {
        self.init(scheme: url.scheme, host: url.host(), port: url.port)
    }

    @MainActor
    init(_ origin: WKSecurityOrigin) {
        self.init(scheme: origin.protocol, host: origin.host, port: origin.port)
    }

    private init(scheme: String?, host: String?, port: Int?) {
        let scheme = scheme?.lowercased() ?? ""
        let known = ["http": 80, "https": 443]
        self.scheme = scheme
        self.host = host?.lowercased().trimmingCharacters(in: ["[", "]"]) ?? ""
        self.port = port.flatMap { $0 == 0 ? nil : $0 } ?? known[scheme] ?? 0
    }
}
