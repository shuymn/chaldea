import Foundation

package struct DaemonEndpoint: Decodable {
    private static let maximumSize = 4096

    package let pid: pid_t
    package let url: URL

    package static func published(in dataDirectory: URL) -> DaemonEndpoint? {
        guard
            let content = content(of: dataDirectory.appendingPathComponent("daemon.json")),
            let endpoint = try? JSONDecoder().decode(DaemonEndpoint.self, from: content),
            isAlive(endpoint.pid), isCapability(endpoint.url)
        else { return nil }
        return endpoint
    }

    static func isCapability(_ url: URL) -> Bool {
        url.scheme == "http" && ["127.0.0.1", "::1"].contains(url.host())
            && url.path().wholeMatch(of: /\/_cap_[0-9a-f]{32}\//) != nil
    }

    private static func isAlive(_ pid: pid_t) -> Bool {
        pid > 0 && (kill(pid, 0) == 0 || errno == EPERM)
    }

    private static func content(of file: URL) -> Data? {
        let descriptor = open(file.path, O_RDONLY | O_NOFOLLOW | O_NONBLOCK | O_CLOEXEC)
        guard descriptor >= 0 else { return nil }
        let handle = FileHandle(fileDescriptor: descriptor, closeOnDealloc: true)
        var status = stat()
        guard fstat(descriptor, &status) == 0, status.st_mode & S_IFMT == S_IFREG,
            status.st_size <= maximumSize
        else { return nil }
        return try? handle.read(upToCount: maximumSize)
    }
}

package enum DaemonHealth {
    private static let timeout: TimeInterval = 2
    private static let maximumSize = 1024

    private struct Answer: Decodable {
        let ok: Bool
    }

    package static func answers(_ url: URL) async -> Bool {
        let configuration = URLSessionConfiguration.ephemeral
        configuration.timeoutIntervalForRequest = timeout
        configuration.timeoutIntervalForResource = timeout
        configuration.connectionProxyDictionary = [:]
        let session = URLSession(configuration: configuration)
        defer { session.invalidateAndCancel() }
        do {
            let (bytes, response) = try await session.bytes(
                from: url.appendingPathComponent("api/health"), delegate: RedirectRefusal())
            guard
                let response = response as? HTTPURLResponse, response.statusCode == 200,
                let type = response.value(forHTTPHeaderField: "Content-Type"),
                type.lowercased().hasPrefix("application/json")
            else { return false }
            var content = Data()
            for try await byte in bytes {
                guard content.count < maximumSize else { return false }
                content.append(byte)
            }
            return try JSONDecoder().decode(Answer.self, from: content).ok
        } catch {
            return false
        }
    }
}

private final class RedirectRefusal: NSObject, URLSessionTaskDelegate {
    func urlSession(
        _ session: URLSession, task: URLSessionTask,
        willPerformHTTPRedirection response: HTTPURLResponse, newRequest request: URLRequest
    ) async -> URLRequest? {
        nil
    }
}
