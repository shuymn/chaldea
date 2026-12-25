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
