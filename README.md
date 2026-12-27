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

`hosts` を指定すると、そのホストだけでターゲットを使えます。省略するとすべてのホストで使えます。`hostOverrides` では、ホストごとに `command`、`args`、`env` を上書きできます。`env` は元の値に追加します。ホストは SSH ホストの ID で指定し、デーモンが動くホストは `local` で指定します。

```json
{
  "example": {
    "command": "example-agent",
    "args": ["acp"],
    "hosts": ["local", "devbox"],
    "hostOverrides": { "devbox": { "command": "/opt/example/bin/example-agent" } }
  }
}
```

`mcp.json` は、すべてのセッションに渡す MCP サーバを ACP の `mcpServers` と同じ形式の配列で定義します。HTTP と SSE の MCP サーバは、対応を宣言したエージェントにだけ渡します。サーバ名 `chaldea` は組み込みの MCP サーバが使うため、指定できません。

### 画面

左下の歯車ボタンか `⌘,` で開く設定画面は、ワークスペース全体を覆います。背後のターミナルとウィジェットは動き続けます。`⌘W` を押すか、サイドバーでセッションを選ぶと閉じます。

セッションの `+` メニューから、次のタブを開けます。

| タブ | 内容 |
| --- | --- |
| Side chats | 本題と並行して進めるサイドチャットの一覧。完了したサイドチャットは Settled に移せる |
| Subagents | エージェントが起動したサブエージェントの一覧 |

`+` メニューの Closed tabs には、閉じたタブのうち、完了もアーカイブもしていないサイドチャットと、成果物だけが残ります。

サイドチャットは、本題と同じエージェントなら、モデルや権限モードなどの設定を引き継ぎます。エージェントが ACP の `session/fork` に対応していれば、最初のメッセージで本題のセッションを分岐します。対応していない場合や別のエージェントに切り替えた場合は、本題の要約を最初のメッセージに添えて渡します。メッセージを送らずに離れたサイドチャットは破棄します。

ターミナルに表示された `http://` と `https://` の URL、OSC 8 のハイパーリンクは、`⌘` か `Ctrl` を押しながらクリックすると開きます。

親エージェントが動かす閲覧専用のサブエージェントから引用すると、書き込みできる最も近い親のセッションの入力欄に入ります。引用を押すと、元のサブエージェントに戻ります。

### ファイル

回答の Markdown に書かれたファイルへのリンクを押すと、会話の横に閲覧専用のファイルタブを開きます。相対パスはセッションの作業ディレクトリ、`~/` はそのホストのホームディレクトリを基準に解決し、`#L18` や `:18` を付けたリンクはその行を表示します。SSH ホストのセッションでは、リモートのファイルを開きます。

| 種類 | 表示 |
| --- | --- |
| Markdown | 整形した文書 |
| 1 MiB 以下の UTF-8 テキスト | 行番号と構文の色分けを付けたソース |
| 画像 | 画像 |
| その他 | ファイル名とサイズだけ |

選択した範囲は引用できます。どのファイルも、タブの下端の `Download` で保存できます。

### ホスト

デーモンが動くホスト（`id` は空文字列）と SSH ホストは、同じ項目を設定できます。設定画面ではホストごとのページで変更します。エージェントに接続できない場合は、そのエージェントの欄にエラーを表示します。`host.save` は、指定した項目だけを変更します。

| 項目 | 用途 | デフォルト |
| --- | --- | --- |
| `scratchDir` | リポジトリを選ばないセッションの作業ディレクトリ | デーモンのホストは `<データディレクトリ>/scratch`、SSH ホストは `~/.chaldea/scratch` |
| `repositoryCommand` | リポジトリの列挙 | `["ghq", "list", "--full-path"]` |
| `worktreeCommand` | worktree の作成 | `["git", "worktree", "add", "-b", "{branch}", "{path}"]` |
| `defaultTarget` | エージェントを指定せずに作ったセッションのエージェント | そのホストで有効な最初のエージェント |
| `defaultConfig` | 設定を指定せずに作ったセッションの初期値。`{"targets": {"<エージェント>": {"configOptions": {…}, "modeId": "…"}}}` の形式で、エージェントごとに保存する。`host.save` は、指定したエージェントの初期値だけを変更する | 各エージェントの初期値 |

`worktreeCommand` は対象リポジトリで実行し、`{branch}` を必ず含めます。`{branch}`、`{path}`、`{repository}` は実行時に置き換えます。`preferences.save` で保存した `repositoryCommand` と `worktreeCommand` は、コマンドを設定していないすべてのホストに適用します。

### SSH ホスト

設定画面の Hosts にある `+` か `host.save` で SSH の接続先を登録すると、リモートのリポジトリでセッションとターミナルを使えます。接続には `/usr/bin/ssh` を使い、鍵、`ProxyJump`、`ControlMaster` などの設定は `~/.ssh/config` に従います。ただし、組み込みの MCP サーバへの転送を伴うエージェントの起動では、`ControlMaster` による接続の共有を使いません。エージェントの起動とリポジトリの列挙は `BatchMode=yes` で実行するため、パスワードやパスフレーズの入力が必要な接続先は使えません。

- 新しい worktree は、リモートの `~/.chaldea/worktrees` に作成します。
- `targets.json` の `command` と `repositoryCommand` などのコマンドは、リモートの非ログインシェルの `PATH` で解決します。
- `targets.json` の `env` は `ssh` のコマンドラインで渡すため、実行中は両方のホストのプロセス一覧に表示されます。

### エージェント向けの MCP ツール

デーモンは、HTTP の MCP に対応したエージェントに組み込みの MCP サーバ `chaldea` を渡します。

| ツール | 用途 |
| --- | --- |
| `history_search` | 会話の履歴を検索する |
| `history_read` | 会話の履歴をターン単位で読む |
| `subagent_spawn` | 同じ作業ディレクトリでサブエージェントを起動し、回答を受け取る。`target` でエージェント、`model` でモデル、`effort` で推論の強度を指定できる。入れ子は 3 階層まで |
| `artifact_upsert` | ウィジェットまたは Markdown の成果物を登録する。同じファイル、またはファイルを指定しない同じ題名の成果物は上書きする |

MCP サーバはループバックだけで待ち受け、エージェントの起動ごとに発行するトークンで認証します。

履歴の検索と閲覧、Markdown の成果物の登録、呼び出し元と同じエージェントでのサブエージェントの起動は、確認なしで許可します。ウィジェットの登録と、別のエージェントでのサブエージェントの起動は、エージェントが許可を求めた場合に承認カードを表示します。サブエージェントは、呼び出し元と同じエージェントならモデルや権限モードなどの設定を引き継ぎ、別のエージェントなら、そのエージェントのホストの初期値を使います。ただし、呼び出し元の権限モードが読み取り専用、計画、確認ありなどに制限されている場合、確認なしで実行する権限モードは適用せず、制限のある権限モードで起動します。`model` と `effort` には ID か表示名を指定します。候補を特定できない場合は、選べる値を示すエラーを返します。セッションを停止すると、起動したサブエージェントも停止します。

SSH ホストには `ssh -R` でポートを転送するため、リモートに `chaldea` をインストールする必要はありません。`sshd` がポート転送を拒否した場合は警告をログに出力し、`chaldea` を渡さずにセッションを開始します。

### コマンドライン

デーモンは、所有者だけが接続できる Unix ドメインソケット `chaldea.sock` をデータディレクトリに作成します。サブコマンドを付けて `chaldea` を実行すると、このソケットを通じてデーモンを操作します。

```sh
chaldea sessions
chaldea transcript <session-id> --turns 5
chaldea send <session-id> "テストも追加して" --queue
chaldea search "resize" --session <session-id>
chaldea help
```

ソケットは `--socket`、`CHALDEA_SOCKET`、データディレクトリの順に探します。`--json` を付けると JSON を出力します。デーモンと同じホストで動くエージェントとターミナルには、`CHALDEA_SOCKET` と `CHALDEA_SESSION_ID` を設定し、実行中の `chaldea` へのシンボリックリンクを置いた `<データディレクトリ>/bin` を `PATH` の先頭に追加します。

### データ

会話、下書き、送信待ちのキュー、ホストの設定、UI 設定、エージェントが提示する設定項目のキャッシュはデータディレクトリの `chaldea.db` に保存します。ストリーミング中の回答は、メッセージの区切りかターンの終了時にまとめて保存します。そのため、デーモンが異常終了すると、まだ区切りに達していない部分は失われます。キャッシュは、エージェントのセッションを開始したときに更新します。エージェントが以前のセッションを復元できない場合は、会話の要約を次のメッセージに添えて新しいセッションに引き継ぎます。登録したウィジェットは `widgets`、Markdown の成果物は `artifacts` に複製して保存します。ターミナルは直近 256 KiB の出力とともにデーモンのメモリに保持し、デーモンの終了時に子プロセスごと終了します。シェルが終了コード 0 で終了したターミナルは自動で閉じ、それ以外は出力を残します。1 つのデータディレクトリを複数のデーモンで同時に使うことはできません。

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

Nerd Font のアイコンは、同梱する [Nerd Fonts](https://www.nerdfonts.com) 3.5.1 の Symbols Nerd Font Mono（`web/src/assets/fonts/SymbolsNerdFontMono.woff2`）で表示します。

## ライセンス

[Apache License, Version 2.0](LICENSE-APACHE) または [MIT license](LICENSE-MIT) のデュアルライセンスで提供します。同梱する libghostty-vt は [MIT license](web/src/terminal/ghostty-vt-1.0.1-small.LICENSE)、Symbols Nerd Font Mono は [MIT license](web/src/assets/fonts/SymbolsNerdFontMono.LICENSE) です。
