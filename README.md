# Chaldea

<p align="center">
  <img src="docs/assets/banner.jpg" alt="Chaldea" width="100%">
</p>

**A workspace for coding agents that follows you from macOS to Android.**

Chaldea runs a local Go daemon that hosts [ACP](https://agentclientprotocol.com)-compatible coding agents across local and SSH hosts, paired with native macOS and foldable Android apps, split panes, file previews, and an embedded terminal.

<p align="center">
  <img src="docs/assets/desktop.png" alt="Chaldea desktop workspace showing multi-agent sessions, chat with tool steps, and split file preview" width="100%">
</p>

<table>
  <tr>
    <td width="66%" align="center">
      <img src="docs/assets/mobile-unfolded.png" alt="Chaldea Android unfolded foldable layout with sessions rail and conversation" width="100%">
    </td>
    <td width="34%" align="center">
      <img src="docs/assets/mobile-cover.png" alt="Chaldea Android cover screen with embedded terminal and mobile key bar" width="100%">
    </td>
  </tr>
</table>

## Highlights

- **Multi-agent ACP v1 host** — Run multiple coding agents side by side with unified approvals, questions, model/effort controls, and turn steering/queueing.
- **Split-pane workspace** — Chat, read-only file previews with line highlights and citations, Markdown/HTML artifacts, and an embedded terminal powered by `libghostty-vt`.
- **Built-in MCP server** — Exposes session history search/read, attachment reading, nested subagent spawning, creation of independent sessions, and artifact registration to local and remote agents without remote installation.
- **Local and SSH hosts** — Start sessions and terminals on remote machines over `/usr/bin/ssh` using your existing `~/.ssh/config`.
- **Native macOS & Android shells** — Standalone `Chaldea.app` on macOS, plus an Android app with QR pairing, Android Keystore encryption, and optional Cloudflare Access verification.

## Quick Start

Tools are pinned in [`mise.toml`](mise.toml). The Go binary embeds `web/dist`, so build the Web UI first:

```sh
mise install
pnpm --dir web install --frozen-lockfile
pnpm --dir web run build
CGO_ENABLED=0 go build ./cmd/chaldea
./chaldea
```

On startup, `chaldea` prints a loopback capability URL (`http://127.0.0.1:<port>/_cap_<hex>/`) to stdout and records it in `<data-dir>/daemon.json` until exit.

## Documentation

- [Usage & Configuration](docs/usage.md) — CLI flags, configuration files (`targets.json`, `mcp.json`, `server.json`), macOS/Android apps, mobile pairing, SSH hosts, built-in MCP tools, shortcuts, and data persistence.
- [Development](docs/development.md) — Building the macOS and Android apps, running verification suites, and updating bundled assets.

## License

[MIT](LICENSE).

Bundled third-party components:
- [libghostty-vt](https://ghostty.org) ([MIT](web/src/terminal/ghostty-vt-1.0.1-small.LICENSE))
- [Symbols Nerd Font Mono](https://www.nerdfonts.com) ([MIT](web/src/assets/fonts/SymbolsNerdFontMono.LICENSE))
