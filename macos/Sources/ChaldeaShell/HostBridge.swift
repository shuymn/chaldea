import Foundation

enum ShellCommand: String {
    case newSession = "new-session"
    case toggleSidebar = "toggle-sidebar"
    case newTerminal = "new-terminal"
    case openSettings = "open-settings"
    case closeTab = "close-tab"
    case find
    case findNext = "find-next"
    case findPrevious = "find-previous"
    case useSelectionForFind = "use-selection-for-find"

    var repeats: Bool { self == .findNext || self == .findPrevious }
}

struct Attention: Decodable, Equatable {
    struct Alert: Decodable, Equatable {
        enum Status: String, Decodable {
            case approval, input, failed
        }

        var sessionId: String
        var title: String
        var status: Status
    }

    var count: Int
    var alert: Alert?
}

enum HostMessage: Equatable {
    case copyText(String, html: String? = nil)
    case menuState(canCloseTab: Bool)
    case chromeRegions(ChromeRegions)
    case attention(Attention)
    case daemonDisconnected

    init(body: Any) throws {
        let content = try JSONSerialization.data(withJSONObject: body, options: .fragmentsAllowed)
        self = try JSONDecoder().decode(HostMessage.self, from: content)
    }
}

extension HostMessage: Decodable {
    private struct CopyText: Decodable {
        var text: String
        var html: String?
    }
    private struct MenuState: Decodable { var canCloseTab: Bool }
    private enum Kind: String, Decodable {
        case copyText, menuState, chromeRegions, attention, daemonDisconnected
    }
    private enum Keys: CodingKey {
        case type, value
    }

    init(from decoder: any Decoder) throws {
        let container = try decoder.container(keyedBy: Keys.self)
        switch try container.decode(Kind.self, forKey: .type) {
        case .copyText:
            let copied = try container.decode(CopyText.self, forKey: .value)
            self = .copyText(copied.text, html: copied.html)
        case .menuState:
            self = .menuState(
                canCloseTab: try container.decode(MenuState.self, forKey: .value).canCloseTab)
        case .chromeRegions:
            self = .chromeRegions(try container.decode(ChromeRegions.self, forKey: .value))
        case .attention:
            self = .attention(try container.decode(Attention.self, forKey: .value))
        case .daemonDisconnected:
            self = .daemonDisconnected
        }
    }
}

enum HostSignal: Equatable {
    case command(ShellCommand)
    case focus(Bool)
    case fullscreen(Bool)
    case open(sessionId: String)
    case wake

    var name: String {
        switch self {
        case .command: "command"
        case .focus: "focus"
        case .fullscreen: "fullscreen"
        case .open: "open"
        case .wake: "wake"
        }
    }

    var value: Any {
        switch self {
        case .command(let command): command.rawValue
        case .focus(let value), .fullscreen(let value): value
        case .open(let sessionId): sessionId
        case .wake: NSNull()
        }
    }
}

enum HostScript {
    static let handler = "chaldea"
    static let deliver = "window.host?.receive?.[name]?.(value)"
    static let source = """
        (() => {
          const { \(handler) } = window.webkit.messageHandlers;
          const post = (type) => (value) => \(handler).postMessage({ type, value });
          const announce = (name) => window.dispatchEvent(new Event(`chaldea:${name}`));
          const listeners = new Set();
          let focused;
          let openSession;
          let requestedSession;
          window.host = Object.freeze({
            nativeShell: true,
            copyText: (text, html) =>
              post("copyText")(html === undefined ? { text } : { text, html }),
            onMenuCommand(listener) {
              listeners.add(listener);
              return () => listeners.delete(listener);
            },
            onOpenSession(listener) {
              openSession = listener;
              if (requestedSession !== undefined) {
                listener(requestedSession);
                requestedSession = undefined;
              }
              return () => {
                openSession = undefined;
              };
            },
            isWindowFocused: () => focused ?? document.hasFocus(),
            setMenuState: post("menuState"),
            updateChromeRegions: post("chromeRegions"),
            reportAttention: post("attention"),
            daemonDisconnected: () => post("daemonDisconnected")(null),
            receive: Object.freeze({
              command(command) {
                for (const listener of listeners) {
                  listener(command);
                }
              },
              focus(value) {
                focused = value;
                announce("window-focus");
              },
              fullscreen(value) {
                document.documentElement.dataset.fullscreen = String(value);
              },
              open(sessionId) {
                if (openSession) {
                  openSession(sessionId);
                } else {
                  requestedSession = sessionId;
                }
              },
              wake: () => announce("wake"),
            }),
          });
        })();
        """
}
