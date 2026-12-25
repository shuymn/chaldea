# Chaldea

単一オペレータ向けのコーディングエージェントワークスペース（macOS / Android）。

## 開発

ツールは `mise.toml` で固定しています。Go バイナリは `web/dist` を埋め込むため、先に Web UI をビルドします。

```sh
mise install
pnpm --dir web install --frozen-lockfile
pnpm --dir web run build
CGO_ENABLED=0 go build ./cmd/chaldea
./chaldea
```

起動すると、ループバック専用の URL（`http://127.0.0.1:<port>/_cap_<hex>/`）を標準出力に表示します。URL 中のトークンは起動ごとに変わります。

| フラグ | 環境変数 | デフォルト |
| --- | --- | --- |
| `--listen` | — | `127.0.0.1:0` |
| `--data-dir` | `CHALDEA_DATA_DIR` | `~/.local/share/chaldea` |
| `--config-dir` | `CHALDEA_CONFIG_DIR` | `~/.config/chaldea` |
| `--device-token` | `CHALDEA_DEVICE_TOKEN` | なし（Bearer 認証を拒否） |

### 設定

オペレータ設定は設定ディレクトリの次のファイルだけから読み込みます。どちらも省略できます。

`targets.json` は ACP（Agent Client Protocol）v1 を標準入出力で話すエージェントを定義します。`env` はエージェントの環境変数に上書きで追加します。`CHALDEA_DEVICE_TOKEN` は、エージェント、`git`、`ssh`、ターミナルのシェルなどの子プロセスには引き継ぎません。

```json
{
  "example": { "command": "example-agent", "args": ["acp"], "env": { "MODE": "acp" } }
}
```

`mcp.json` は、すべてのセッションに渡す MCP サーバを ACP の `mcpServers` と同じ形式の配列で定義します。HTTP と SSE の MCP サーバは、対応を宣言したエージェントにだけ渡します。

リポジトリの列挙と worktree の作成に使うコマンドは、設定タブの General か、`preferences.save` で次のキーに文字列の配列を保存すると変更できます。`{branch}`、`{path}`、`{repository}` は実行時に置き換えます。

| キー | デフォルト |
| --- | --- |
| `repositoryCommand` | `["ghq", "list", "--full-path"]` |
| `worktreeCommand` | `["git", "worktree", "add", "-b", "{branch}", "{path}"]` |

`worktreeCommand` は対象リポジトリで実行し、`{branch}` を必ず含めます。

### SSH ホスト

設定タブの Hosts か `host.save` で SSH の接続先を登録すると、リモートのリポジトリでセッションとターミナルを使えます。接続には `/usr/bin/ssh` を使い、鍵、`ProxyJump`、`ControlMaster` などの設定は `~/.ssh/config` に従います。エージェントの起動とリポジトリの列挙は `BatchMode=yes` で実行するため、パスワードやパスフレーズの入力が必要な接続先は使えません。

- リモートの作業ディレクトリは、`scratchDir` を省略すると `~/.chaldea/scratch`、新しい worktree は `~/.chaldea/worktrees` です。
- `targets.json` の `command` と `repositoryCommand` などのコマンドは、リモートの非ログインシェルの `PATH` で解決します。
- `targets.json` の `env` は `ssh` のコマンドラインで渡すため、実行中は両方のホストのプロセス一覧に表示されます。

### コマンドライン

デーモンは、所有者だけが接続できる Unix ドメインソケット `chaldea.sock` をデータディレクトリに作成します。サブコマンドを付けて `chaldea` を実行すると、このソケットを通じてデーモンを操作します。1 つのデータディレクトリを使えるデーモンは 1 つだけです。

```sh
chaldea sessions
chaldea transcript <session-id> --turns 5
chaldea send <session-id> "テストも追加して" --queue
chaldea search "resize" --session <session-id>
chaldea help
```

ソケットは `--socket`、`CHALDEA_SOCKET`、データディレクトリの順に探します。`--json` を付けると JSON を出力します。デーモンと同じホストで動くエージェントとターミナルには、`CHALDEA_SOCKET` と `CHALDEA_SESSION_ID` を設定します。

### データ

会話、下書き、送信待ちのキュー、SSH ホスト、UI 設定、エージェントが提示する設定項目のキャッシュはデータディレクトリの `chaldea.db` に保存します。ストリーミング中の回答は、メッセージの区切りかターンの終了時にまとめて保存します。そのため、デーモンが異常終了すると、まだ区切りに達していない部分は失われます。キャッシュは起動のたびにエージェントへ問い合わせて更新します。登録したウィジェットは `widgets`、Markdown の成果物は `artifacts` に複製して保存します。ターミナルは直近 256 KiB の出力とともにデーモンのメモリに保持し、デーモンの終了時に子プロセスごと終了します。1 つのデータディレクトリを複数のデーモンで同時に使うことはできません。

### 検証

```sh
pnpm --dir web run check
go vet ./...
go test -race ./...
pnpm --dir web exec playwright install chromium
pnpm --dir web run test:e2e
```

E2E テストは Go バイナリを一時ディレクトリにビルドします。ビルド済みのバイナリを使う場合は `CHALDEA_BIN` に絶対パスを指定します。

### ターミナルエンジン

ターミナルは [libghostty-vt](https://ghostty.org) 1.0.1 の公式 WebAssembly バイナリ `web/src/terminal/ghostty-vt-1.0.1-small.wasm` で VT シーケンスを解釈し、表示範囲の行だけを DOM に描画します。構造体のレイアウトと列挙値は、バイナリが `ghostty_type_json` で返す定義から実行時に解決します。バイナリを更新するときは、配布元のファイルと置き換え、`ghostty-vt.test.ts` の SHA-256 も更新します。

## ライセンス

[Apache License, Version 2.0](LICENSE-APACHE) または [MIT license](LICENSE-MIT) のデュアルライセンスで提供します。同梱する libghostty-vt は [MIT license](web/src/terminal/ghostty-vt-1.0.1-small.LICENSE) です。
