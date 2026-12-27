import Foundation

func readOutput(
    of handle: FileHandle,
    timeout: Duration,
    until isComplete: @escaping @Sendable (Data) -> Bool = { _ in false }
) async -> Data {
    await withCheckedContinuation { continuation in
        DispatchQueue.global().async {
            continuation.resume(
                returning: collect(from: handle, until: .now + timeout, isComplete: isComplete))
        }
    }
}

private func collect(
    from handle: FileHandle,
    until deadline: ContinuousClock.Instant,
    isComplete: (Data) -> Bool
) -> Data {
    var output = Data()
    var buffer = [UInt8](repeating: 0, count: 1 << 16)
    while !isComplete(output) {
        let remaining = (deadline - .now) / .milliseconds(1)
        guard remaining > 0 else { break }
        var descriptor = pollfd(fd: handle.fileDescriptor, events: Int16(POLLIN), revents: 0)
        let ready = poll(&descriptor, 1, Int32(remaining.rounded(.up)))
        if ready < 0, errno == EINTR { continue }
        guard ready > 0 else { break }
        let count = read(handle.fileDescriptor, &buffer, buffer.count)
        guard count > 0 else { break }
        output.append(contentsOf: buffer[..<count])
    }
    return output
}
