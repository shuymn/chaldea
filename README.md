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

`targets.json` は ACP（Agent Client Protocol）v1 を標準入出力で話すエージェントを定義します。`env` はデーモンの環境変数に上書きで追加します。`CHALDEA_DEVICE_TOKEN` は、エージェントや `git` などの子プロセスには引き継ぎません。

```json
{
  "example": { "command": "example-agent", "args": ["acp"], "env": { "MODE": "acp" } }
}
```

`mcp.json` は、すべてのセッションに渡す MCP サーバを ACP の `mcpServers` と同じ形式の配列で定義します。HTTP と SSE の MCP サーバは、対応を宣言したエージェントにだけ渡します。

リポジトリの列挙と worktree の作成に使うコマンドは、`preferences.save` で次のキーに文字列の配列を保存すると変更できます。`{branch}`、`{path}`、`{repository}` は実行時に置き換えます。

| キー | デフォルト |
| --- | --- |
| `repositoryCommand` | `["ghq", "list", "--full-path"]` |
| `worktreeCommand` | `["git", "worktree", "add", "-b", "{branch}", "{path}"]` |

`worktreeCommand` は対象リポジトリで実行し、`{branch}` を必ず含めます。

### データ

会話、下書き、UI 設定、エージェントが提示する設定項目のキャッシュはデータディレクトリの `chaldea.db` に保存します。ストリーミング中の回答は、メッセージの区切りかターンの終了時にまとめて保存します。そのため、デーモンが異常終了すると、まだ区切りに達していない部分は失われます。キャッシュは起動のたびにエージェントへ問い合わせて更新します。1 つのデータディレクトリを複数のデーモンで同時に使うことはできません。

### 検証

```sh
pnpm --dir web run check
go vet ./...
go test -race ./...
pnpm --dir web exec playwright install chromium
pnpm --dir web run test:e2e
```

E2E テストは Go バイナリを一時ディレクトリにビルドします。ビルド済みのバイナリを使う場合は `CHALDEA_BIN` に絶対パスを指定します。

## ライセンス

[Apache License, Version 2.0](LICENSE-APACHE) または [MIT license](LICENSE-MIT) のデュアルライセンスで提供します。
