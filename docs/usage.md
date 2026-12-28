# Usage & Configuration

## Daemon CLI

| Flag | Environment Variable | Default |
| --- | --- | --- |
| `--listen` | — | `listen` in `server.json`, otherwise `127.0.0.1:0` |
| `--data-dir` | `CHALDEA_DATA_DIR` | `~/.local/share/chaldea` |
| `--config-dir` | `CHALDEA_CONFIG_DIR` | `~/.config/chaldea` |
| `--device-token` | `CHALDEA_DEVICE_TOKEN` | None (rejects Bearer auth) |

`--version` prints the version and `--help` lists all flags.

On startup, `chaldea` prints a loopback capability URL (`http://127.0.0.1:<port>/_cap_<hex>/`) and writes it to `<data-dir>/daemon.json` while running. The capability token rotates on every launch.

## Configuration

Operator configuration is read exclusively from `<config-dir>` (`~/.config/chaldea` by default). All files are optional.

### `targets.json`

Defines stdio ACP v1 agents. `env` entries are merged into the agent process environment; `CHALDEA_DEVICE_TOKEN` and `OSC7577_TOKEN` are stripped from all child processes (agents, `git`, `ssh`, and terminal shells).

```json
{
  "example": {
    "command": "example-agent",
    "args": ["acp"],
    "env": { "MODE": "acp" },
    "hosts": ["local", "devbox"],
    "hostOverrides": {
      "devbox": { "command": "/opt/example/bin/example-agent" }
    }
  }
}
```

- `hosts`: Restricts the target to the listed host IDs (`local` refers to the daemon host). Omit to enable on all hosts.
- `hostOverrides`: Overrides `command`, `args`, or `env` per host (`env` merges on top of the base `env`).

### `mcp.json`

Defines MCP servers passed to every session using the ACP `mcpServers` array schema. HTTP and SSE servers are passed only to agents that advertise support. The server name `chaldea` is reserved for the built-in MCP server.

### `server.json`

Configures the listen address and remote mobile access.

```json
{
  "listen": "127.0.0.1:7420",
  "publicUrl": "https://chaldea.example.com",
  "access": {
    "teamDomain": "example-team",
    "audience": "0123456789abcdef",
    "clientId": "service-token-id.access",
    "clientSecretAgeFile": "cf-access-secret.age"
  },
  "tunnel": {
    "tokenAgeFile": "cf-tunnel-token.age"
  }
}
```

| Field | Purpose |
| --- | --- |
| `listen` | Listen address; overridden by `--listen`. |
| `publicUrl` | Remote URL for mobile clients. Must use `https://`, except loopback (`127.0.0.1`, `[::1]`, `localhost`) where `http://` is allowed. Userinfo, queries, and fragments are rejected. |
| `access` | Optional Cloudflare Access JWT verification on Bearer-authenticated requests. |
| `access.teamDomain` | Cloudflare Access team name or `https://` issuer URL. |
| `access.audience` | Cloudflare Access application AUD tag. |
| `access.clientId` | Service token ID delivered to the paired mobile client. |
| `access.clientSecretAgeFile`, `access.clientSecretAge` | [age](https://age-encryption.org)-encrypted service token secret (file path relative to `<config-dir>`, or inline ASCII-armored text). Mutually exclusive; plaintext `clientSecret` is rejected on startup and decrypted only when displaying a pairing code. |
| `access.ageKeyFile` | age identity file used for decryption. Defaults to `CHALDEA_AGE_KEY_FILE`, then `~/.config/age/key.txt`. |
| `tunnel` | Optional daemon-managed Cloudflare Tunnel. Requires an `https://` `publicUrl`. |
| `tunnel.tokenAgeFile`, `tunnel.tokenAge` | age-encrypted tunnel token (file path relative to `<config-dir>`, or inline ASCII-armored text). Mutually exclusive and required when `tunnel` is set; plaintext `token` is rejected on startup and decrypted when the daemon starts. |
| `tunnel.ageKeyFile` | age identity file used for decryption. Same defaults as `access.ageKeyFile`. |

#### Cloudflare Tunnel

When `tunnel` is configured, the daemon supervises `cloudflared` as a child process and stops it on exit (including when the daemon terminates abnormally). No separate `cloudflared` installation or LaunchAgent is required.

- **Cloudflare setup**: Create the tunnel, DNS record, and Access application in Cloudflare beforehand, and point the tunnel ingress at the fixed port configured in `listen` (e.g. `http://127.0.0.1:7420`). Omitting `listen` picks a random port on each launch and cannot be reached through the tunnel.
- **Binary management**: On first launch, the daemon downloads a pinned `cloudflared` release from GitHub Releases, verifies its SHA-256 checksum, and caches it at `<data-dir>/tools/cloudflared/<version>/<os>-<arch>/cloudflared` (macOS and Linux, `arm64` and `amd64`). Any `cloudflared` on `PATH` is ignored.
- **Failure handling**: Download failures, process exits, and sustained disconnections from Cloudflare retry with exponential backoff from `1s` to `60s`. Token decryption failures do not retry. All tunnel errors are logged while the daemon and desktop UI continue running.

## macOS App

`Chaldea.app` wraps the Web UI in a native macOS window (macOS 14.4+) and always renders the desktop layout regardless of window width.

- **Daemon lifecycle**: Connects to an existing daemon listed in `<data-dir>/daemon.json`, or launches the bundled daemon if none is running. Reconnects automatically if the daemon exits. Quitting with `⌘Q` stops only a daemon started by the app; closing the window keeps both app and daemon running.
- **Environment**: Captures login-shell environment variables (e.g. `.zprofile`) before launching the daemon so Finder-launched instances inherit your `PATH`.
- **Attention & safety**: Displays the count of sessions awaiting approval or input on the Dock badge, posts notifications for newly waiting or failed sessions while inactive, and absorbs clicks on action buttons while the window is unfocused (bringing the window forward without triggering the action).

| Environment Variable | Purpose |
| --- | --- |
| `CHALDEA_URL` | Connect to an explicit URL without spawning a daemon. |
| `CHALDEA_DAEMON_BIN` | Override the bundled daemon binary path. |
| `CHALDEA_DATA_DIR` | Data directory checked for `daemon.json` and passed to the spawned daemon. |
| `CHALDEA_DEV` | Set to `1` to enable the Web Inspector in the context menu. |

## Android App & Mobile Pairing

The Android app (Android 10+) pairs with a daemon via **Settings → General → Pair mobile** on the daemon host.

- **Pairing codes**: QR codes (and copyable `https://…/#token=…` links) are valid for 10 minutes, single-use, and can only be issued from a session on the daemon host.
- **Single paired device**: Pairing a new device or selecting **Unpair** immediately disconnects the previous device. The daemon stores only the SHA-256 hash of the device token in `chaldea.db`.
- **Credential isolation**: On Android, the daemon URL, device token, and optional Cloudflare Access service token are encrypted with Android Keystore (AES-256-GCM), excluded from cloud backup and device transfers, and injected by an in-app loopback proxy so credentials never enter the WebView. Selecting **Disconnect** deletes both stored data and keys.

## Hosts & SSH

Host settings apply identically to the local daemon host and any SSH host registered under **Settings → Hosts**.

| Setting | Purpose | Default |
| --- | --- | --- |
| `scratchDir` | Working directory for sessions without a repository. | `<data-dir>/scratch` (local), `~/.chaldea/scratch` (SSH) |
| `repositoryCommand` | Command listing repository paths. | `["ghq", "list", "--full-path"]` |
| `worktreeCommand` | Command creating a worktree inside the target repository; must contain `{branch}`. Supports `{branch}`, `{path}`, and `{repository}` placeholders. | `["git", "worktree", "add", "-b", "{branch}", "{path}"]` |
| `defaultTarget` | Default agent for new sessions on that host. | First enabled target on that host |
| `defaultConfig` | Per-target default `configOptions` and `modeId`. | Agent defaults |

SSH host specifics:

- Uses `/usr/bin/ssh` and honors `~/.ssh/config` (`IdentityFile`, `ProxyJump`, `ControlMaster`, etc.), except that `ControlMaster` connection sharing is disabled when launching an agent with MCP port forwarding.
- Agent launch and repository listing run with `BatchMode=yes`, so interactive password or passphrase prompts are not supported.
- New remote worktrees are created under `~/.chaldea/worktrees`.
- Commands in `targets.json`, `repositoryCommand`, and `worktreeCommand` resolve against the remote non-login shell `PATH`.
- `targets.json` `env` entries are passed on the `ssh` command line and are visible in process listings on both hosts while running.

## Built-in MCP Server (`chaldea`)

Agents that advertise HTTP MCP support receive a built-in loopback MCP server named `chaldea`, authenticated with a per-launch token. For SSH hosts, the daemon forwards the server via `ssh -R` (no remote installation required); if `sshd` refuses forwarding, a warning is logged and the session starts without `chaldea`.

| Tool | Purpose |
| --- | --- |
| `history_search` | Search recorded history in this session, another session, or across all sessions. |
| `history_read` | Read recorded turns verbatim. |
| `attachment_read` | Read a recorded message attachment by `attachmentId`. |
| `subagent_spawn` | Spawn a subagent in the same working directory (`target`, `model`, `effort` accept IDs or display names; up to 3 nesting levels). |
| `session_create` | Create an independent main session on the caller's host and return its `chaldea://sessions/<id>` link. See [Creating sessions](#creating-sessions). |
| `artifact_upsert` | Register or update an HTML widget or Markdown artifact (upserts by file path, or by title when no path is given). |

Approval and inheritance rules:

- `history_search`, `history_read`, `attachment_read`, Markdown `artifact_upsert`, and same-target `subagent_spawn` are auto-approved.
- HTML widget registration, `session_create`, and cross-target `subagent_spawn` show an approval card when the agent requests permission.
- Same-target subagents inherit the caller's model and permission mode; cross-target subagents use the host's configured defaults for that target. Created sessions follow the same rule unless `model`, `effort`, or `mode` is given.
- Permission modes rank as plan < supervised (`default`, `ask`, `read-only`) < accept edits < auto (`auto`, `workspace-write`, `code`) < full access. Cross-target subagents and created sessions never start above the caller's rank; an unknown mode counts as supervised for the caller and is never chosen for the new session. The call fails if the target offers no permitted mode.
- A caller in plan mode can start supervised subagents on targets without a plan mode, but can create only plan sessions, and no worktrees.
- Stopping a session stops its spawned subagents, but not the sessions it created.

### Creating sessions

`session_create` takes only optional arguments:

- **Message**: `prompt` starts the first turn without waiting for its answer; without it the session stays idle. `title` names the session.
- **Workspace**: The session shares the caller's working directory by default. `newWorktree` creates a worktree of the caller's repository (also when the caller runs in a linked worktree), `worktree` selects an existing one, and `repository` selects another repository. `additionalDirectories` replaces the directories inherited within the same repository.
- **Context**: `handoff` passes on the caller's conversation with the first message. It forks the agent session when the target, host, and working directory match and the caller is idle; otherwise it attaches a handoff summary.
- **Agent**: `target`, `model`, `effort`, and `mode` accept IDs, and all but `target` also accept display names.

Subagents cannot create sessions. Neither can a session whose latest turn was started by `session_create`; it can once the operator starts a turn there.

## Workspace Behavior & Shortcuts

| Shortcut (macOS / Linux) | Action |
| --- | --- |
| `⌘,` | Toggle Settings overlay (background terminals and widgets keep running). |
| `⌘F` / `Ctrl+F` (`Ctrl+Shift+F` in Linux terminals) | Find in focused pane (chat, file, Markdown artifact, terminal scrollback) or focus Settings search. |
| `Enter` / `⌘G` (`Ctrl+G`), `Shift+Enter` / `⇧⌘G` (`Ctrl+Shift+G`) | Next / previous find match (`Escape` closes find). |
| `⌘E` | Search for current text selection. |
| `⌘W` | Close active tab or empty pane (never closes the session's main `Chat` tab). |
| `Enter` / `⌘↵` (`Ctrl+Enter` on Linux) | While a turn is running, send using the configured mode (`Steer` or `Queue`), or the opposite mode with the modifier. |
| `⌘`+click / `Ctrl`+click | Open `http://`, `https://`, or OSC 8 hyperlinks in a terminal. |

Additional behaviors:

- **Responsive mobile layout**: Browser viewports under `1200px` switch to the foldable mobile layout (single-screen below `768px`, side-by-side list + chat at `768px–1199px`). Open sessions, tabs, filters, and disclosure states are stored separately from desktop; conversations, drafts, and terminals are shared. The mobile terminal includes a key bar where `Ctrl` and `Alt` latch for the next key press.
- **Image attachments**: Images exceeding `2000 px` on the long edge, exceeding `3.5 MiB`, or outside PNG/JPEG/WebP are resized or converted in the browser before upload. Sending an image to an agent that does not advertise ACP image support fails the turn.
- **File links**: Markdown links in answers open read-only preview tabs beside the chat. Relative paths resolve from the session working directory, `~/` from the host home directory, and `#L18`, `#L18-L32`, or `:18` suffixes highlight those lines (opening Markdown files in source view). `chaldea://sessions/<id>` links open that session. Preview renders Markdown, UTF-8 text up to `1 MiB`, and images; other files offer download only.
- **Side chats & subagents**: Side chats inherit settings when using the same target, fork via ACP `session/fork` when supported and the parent is idle (otherwise attach a handoff summary), and are discarded if left without sending a message (unless open in the other layout). Citing text from a read-only subagent inserts the quote into the nearest writable ancestor session.

## Data & Persistence

All persistent state lives under `<data-dir>` (`~/.local/share/chaldea` by default), protected by an exclusive single-daemon lock:

- `chaldea.db`: Sessions, messages, drafts, send queues, attachment metadata, host settings, UI preferences, and cached agent configuration options.
- `widgets/`, `artifacts/`: Copies of registered HTML widgets and Markdown artifacts.
- `attachments/`: Uploaded image files (stored on the daemon host even for SSH sessions; not automatically pruned).
- `tools/cloudflared/`: Cached pinned `cloudflared` binaries downloaded when `tunnel` is configured (older versions are not automatically removed).
- **Restart, crash & restore boundaries**: Streaming replies are committed at message boundaries or turn completion. On graceful daemon shutdown, running turns in main chats, side chats, and standalone spawned subagents (whose parent chat and any ancestor subagents have no unfinished turn) save their output so far and automatically resume once on the next startup. Spawned subagents running under an interrupted parent turn stop instead of resuming concurrently, and their `sessionId`s are included in the resuming parent turn's prompt so the parent can inspect their progress with `history_read`. If the daemon crashes, or if a resumed turn is interrupted again, the turn fails and any uncommitted streaming tail chunk is lost. If an agent cannot restore a prior ACP session, Chaldea injects a conversation handoff summary into the next turn.
- **Terminals**: Kept in daemon memory with the latest `256 KiB` of output and terminated with their child processes on daemon exit. Terminals whose shell exits with status `0` close automatically; non-zero exits stay open to preserve output.
