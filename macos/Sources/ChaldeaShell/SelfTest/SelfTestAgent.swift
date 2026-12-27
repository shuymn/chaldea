import Foundation

enum SelfTestAgent {
    static let argument = "--self-test-agent"
    static let permissionPrompt = "permission"

    private static let sessionId = "self-test"
    private static let permissionId = "permission-1"

    static func serve() -> Never {
        var blockedPrompt: Any?
        while let line = readLine() {
            guard
                let message = try? JSONSerialization.jsonObject(with: Data(line.utf8)),
                let fields = message as? [String: Any], let id = fields["id"]
            else { continue }
            let parameters = fields["params"] as? [String: Any]
            switch fields["method"] as? String {
            case "initialize":
                respond(id, ["protocolVersion": 1, "agentCapabilities": [String: Any]()])
            case "session/new":
                respond(id, ["sessionId": sessionId])
            case "session/prompt":
                let text = promptText(parameters)
                if text == permissionPrompt {
                    blockedPrompt = id
                    askPermission()
                } else {
                    say(text)
                    respond(id, ["stopReason": "end_turn"])
                }
            case nil where id as? String == permissionId:
                say("answered")
                blockedPrompt.map { respond($0, ["stopReason": "end_turn"]) }
                blockedPrompt = nil
            case nil:
                break
            default:
                respond(id, [:])
            }
        }
        exit(EXIT_SUCCESS)
    }

    private static func promptText(_ parameters: [String: Any]?) -> String {
        let blocks = parameters?["prompt"] as? [[String: Any]]
        return blocks?.compactMap { $0["text"] as? String }.joined() ?? ""
    }

    private static func askPermission() {
        send([
            "id": permissionId,
            "method": "session/request_permission",
            "params": [
                "sessionId": sessionId,
                "toolCall": ["toolCallId": "tool-1", "title": "make install", "kind": "execute"],
                "options": [
                    ["optionId": "allow", "name": "Allow", "kind": "allow_once"],
                    ["optionId": "deny", "name": "Deny", "kind": "reject_once"],
                ],
            ],
        ])
    }

    private static func say(_ text: String) {
        send([
            "method": "session/update",
            "params": [
                "sessionId": sessionId,
                "update": [
                    "sessionUpdate": "agent_message_chunk",
                    "content": ["type": "text", "text": text],
                ],
            ],
        ])
    }

    private static func respond(_ id: Any, _ result: [String: Any]) {
        send(["id": id, "result": result])
    }

    private static func send(_ message: [String: Any]) {
        let framed = message.merging(["jsonrpc": "2.0"]) { own, _ in own }
        guard let content = try? JSONSerialization.data(withJSONObject: framed) else { return }
        FileHandle.standardOutput.write(content + Data("\n".utf8))
    }
}
