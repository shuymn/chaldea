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

起動すると、ループバック専用の URL（`http://127.0.0.1:<port>/_cap_<hex>/`）を標準出力に表示し、終了するまでデータディレクトリの `daemon.json` にも保存します。URL 中のトークンは起動ごとに変わります。

| フラグ | 環境変数 | デフォルト |
| --- | --- | --- |
| `--listen` | — | `server.json` の `listen`、なければ `127.0.0.1:0` |
| `--data-dir` | `CHALDEA_DATA_DIR` | `~/.local/share/chaldea` |
| `--config-dir` | `CHALDEA_CONFIG_DIR` | `~/.config/chaldea` |
| `--device-token` | `CHALDEA_DEVICE_TOKEN` | なし（Bearer 認証を拒否） |

`--version` はバージョンを、`--help` はフラグの一覧を表示して終了します。

### macOS アプリ

`Chaldea.app` は、同じ Web UI を macOS のネイティブウィンドウで表示します。macOS 14.4 以降で動作し、ビルドには Swift 6 が必要です。依存パッケージをインストールしてから、次のコマンドでビルドして起動します。

```sh
macos/scripts/bundle-app.sh
open dist/Chaldea.app
```

引数に出力先のディレクトリを指定できます。デフォルトは `dist` です。

起動すると、データディレクトリの `daemon.json` に書かれた URL を確認し、`chaldea` デーモンが動いていればそのデーモンに接続します。動いていなければ、アプリに同梱したデーモンを起動します。接続中のデーモンが終了した場合も、同じ手順で接続し直し、開いていたセッションを表示します。`⌘Q` で終了すると、アプリが起動したデーモンだけを停止し、既存のデーモンは動かしたままにします。ウィンドウを閉じてもアプリとデーモンは動き続け、Dock のアイコンから開き直せます。

デーモンにはログインシェルの環境変数を渡すため、Finder から起動しても `PATH` にあるエージェントを使えます。環境変数の設定は `.zprofile` など、ログインシェルが読み込むファイルに書きます。

| 環境変数 | 用途 |
| --- | --- |
| `CHALDEA_URL` | 指定した URL に接続し、デーモンを起動しない |
| `CHALDEA_DAEMON_BIN` | 同梱したデーモンの代わりに起動するバイナリ |
| `CHALDEA_DEV` | `1` を指定すると、コンテキストメニューから Web インスペクタを開ける |

承認や入力を待つセッションの数を Dock のバッジに表示します。ウィンドウが手前にないときは、待ち始めたセッションと失敗したセッションを通知します。通知を押すと、そのセッションを開きます。

ウィンドウが手前にないときに承認や送信などのボタンを押すと、ウィンドウを手前に出すだけで、操作は実行しません。

### Android アプリ

`android/` は、同じ Web UI を表示する Android アプリです。Android 10 以降で動作します。Java、Gradle、Android CLI は `mise.toml` で固定しています。Android SDK は次のコマンドでインストールします。

```sh
export ANDROID_HOME="$HOME/Library/Android/sdk"
mise exec -- android --no-metrics --sdk="$ANDROID_HOME" sdk install platforms/android-35 build-tools/36.0.0 platform-tools
```

ビルドと端末へのインストールには次のコマンドを使います。

```sh
mise exec -- gradle -p android assembleDebug
"$ANDROID_HOME/platform-tools/adb" install -r android/app/build/outputs/apk/debug/app-debug.apk
```

初回の起動時にペアリング画面を表示します。`Scan code` でデスクトップのペアリングコードを読み取るか、コードの内容（`https://…/#token=…`）を入力欄に貼り付けて `Pair` を押します。接続先は HTTPS に限ります。ただし、ループバックの `http://` は使えます。開発中のデーモンにエミュレータや USB 接続の端末から接続するには、`publicUrl` に `http://127.0.0.1:7420` を指定し、`adb reverse tcp:7420 tcp:7420` を実行します。

接続先の URL、端末のトークン、Cloudflare Access のサービストークンは、Android Keystore の鍵を使って AES-256-GCM で暗号化し、アプリ専用の領域に保存します。クラウドへのバックアップと端末間の移行の対象には含めません。設定画面の `Disconnect` を押すと、保存した内容と鍵を削除します。

WebView は、アプリ内のプロキシを経由してデーモンに接続します。プロキシは `127.0.0.1` の空きポートで待ち受け、WebView からのリクエストに端末のトークンと Cloudflare Access のヘッダを付けて中継します。端末内の別のアプリからの接続を防ぐため、起動ごとに変わるトークンを含む URL と、一致する `Origin` ヘッダを要求します。Web UI がこれらの認証情報を扱うことはありません。

### 設定

オペレータ設定は設定ディレクトリの次のファイルだけから読み込みます。いずれも省略できます。

`targets.json` は、標準入出力で ACP（Agent Client Protocol）v1 を使うエージェントを定義します。`env` はエージェントの環境変数に上書きで追加します。`CHALDEA_DEVICE_TOKEN` と `OSC7577_TOKEN` は、エージェント、`git`、`ssh`、ターミナルのシェルなどの子プロセスには引き継ぎません。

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

`server.json` は、待ち受けるアドレスとスマートフォンからの接続を設定します。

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

| 項目 | 用途 |
| --- | --- |
| `listen` | 待ち受けるアドレス。`--listen` を指定すると、そちらを優先する |
| `publicUrl` | スマートフォンから接続する URL。`https://` で始める。ループバック（`127.0.0.1`、`[::1]`、`localhost`）に限り `http://` も使える。クエリ、フラグメント、ユーザー情報は指定できない |
| `access` | Cloudflare Access 経由の接続で、Bearer トークンに加えて検証する JWT の発行元。省略すると検証しない |
| `access.teamDomain` | チーム名、または `https://` で始まる発行元の URL |
| `access.audience` | Access アプリケーションの AUD タグ |
| `access.clientId` | スマートフォンに渡すサービストークンの ID |
| `access.clientSecretAgeFile`、`access.clientSecretAge` | [age](https://age-encryption.org) で暗号化したサービストークンのシークレット。前者はファイル、後者は ASCII アーマー形式の文字列で、どちらか一方を指定する。相対パスは設定ディレクトリを基準に解決する |
| `access.ageKeyFile` | 復号に使う age の秘密鍵。デフォルトは `CHALDEA_AGE_KEY_FILE`、なければ `~/.config/age/key.txt` |
| `tunnel` | デーモンが実行する Cloudflare Tunnel。`https://` の `publicUrl` が必要。省略すると実行しない |
| `tunnel.tokenAgeFile`、`tunnel.tokenAge` | age で暗号化したトンネルのトークン。指定方法は `access.clientSecretAgeFile`、`access.clientSecretAge` と同じで、どちらか一方が必要 |
| `tunnel.ageKeyFile` | 復号に使う age の秘密鍵。デフォルトは `access.ageKeyFile` と同じ |

シークレットとトークンは平文では指定できません。`clientSecret` や `token` を書くと、デーモンは起動しません。暗号化したシークレットはペアリングコードを表示するときにだけ、トークンはデーモンの起動時に復号します。

### Cloudflare Tunnel

`tunnel` を設定すると、デーモンは `cloudflared` を子プロセスとして実行し、デーモンの終了時に停止します。デーモンが異常終了した場合も、`cloudflared` は残りません。`cloudflared` のインストールや LaunchAgent の登録は不要です。

トンネル、DNS レコード、Access アプリケーションは Cloudflare 側であらかじめ作成します。トンネルの ingress（公開ホスト名の転送先）には、`listen` に指定した固定ポートの URL（例: `http://127.0.0.1:7420`）を指定します。`listen` を省略するとポートが起動ごとに変わるため、トンネル経由では接続できません。

初回の起動時に、バージョンを固定した `cloudflared` を GitHub Releases からダウンロードし、SHA-256 を検証してから、データディレクトリの `tools/cloudflared/<バージョン>/<OS>-<アーキテクチャ>/cloudflared` に保存します。対応する環境は macOS と Linux の arm64 と amd64 です。`PATH` にある `cloudflared` は使いません。

ダウンロードの失敗、`cloudflared` の終了、Cloudflare との切断が続いた場合は、1 秒から 60 秒まで間隔を延ばしながら再試行します。トークンの復号に失敗した場合は、再試行しません。いずれの場合もエラーをログに出力し、デーモンとデスクトップの画面は動き続けます。

`cloudflared` を更新するときは、`internal/tunnel/install.go` のバージョンと、4 つの配布ファイルの SHA-256 を同時に更新します。以前のバージョンのバイナリは自動では削除しません。

### スマートフォンとのペアリング

設定画面の General にある `Pair mobile` を押すと、ペアリングコード（QR コード）を表示します。コードは 10 分間有効で、1 回だけ使えます。コードを発行できるのは、デーモンが動くホストで開いた画面だけです。

ペアリングできる端末は 1 台です。別の端末をペアリングするか `Unpair` を押すと、それまでの端末の接続をすぐに切断します。デーモンは端末のトークンを保存せず、SHA-256 のハッシュだけを `chaldea.db` に保存します。

Android アプリは、コードのフラグメントにある `token` を `POST /api/pair` に Bearer トークンとして送り、応答の `deviceToken` を以降の Bearer トークンに使います。`access.clientId` を設定した場合は、フラグメントに `cfId` と `cfSecret` も含まれます。

### 画面

幅が 1200px 未満のブラウザでは、折りたたみスマートフォン向けの画面に切り替わります。768px 未満ではセッションの一覧と会話を 1 画面ずつ、768px 以上では一覧と会話を並べて表示します。右上のボタンで開く `Workspace` に、チャット、ターミナル、サブエージェント、成果物をまとめます。ターミナルの下端には `Ctrl` や矢印などのキーが並び、`Ctrl` と `Alt` は次に押したキーに 1 回だけ適用されます。`Chaldea.app` では、ウィンドウの幅にかかわらずデスクトップ向けの画面を表示します。開いているセッションとタブ、一覧の絞り込みと開閉は、デスクトップ向けの画面とは別に保存します。会話、下書き、ターミナルなどは両方の画面で共有します。以下はデスクトップ向けの画面の説明です。

左下の歯車ボタンか `⌘,` で開く設定画面は、ワークスペース全体を覆います。背後のターミナルとウィジェットは動き続けます。`⌘W` か歯車ボタンを押すか、サイドバーでセッションを選ぶと閉じます。

`⌘F` は、フォーカスのあるペインで会話、ファイル、Markdown の成果物、ターミナルのスクロールバックを検索します。`Enter` か `⌘G` で次の一致、`Shift+Enter` か `⇧⌘G` で前の一致へ移動し、`Escape` で閉じます。`⌘E` は選択した文字列を検索します。Linux では `Ctrl+F`、`Ctrl+G`、`Ctrl+Shift+G` を使い、ターミナルでは `Ctrl+Shift+F` で検索を開きます。設定画面では、設定の検索欄に移動します。

`⌘W` は、表示中のタブか空のペインを閉じます。セッション本体の `Chat` は閉じません。画面分割したセッションは、セッション名のタブの `×` で閉じます。

入力欄には画像を貼り付けるか、ドラッグ＆ドロップか `+` ボタンで添付できます。長辺が 2000 px か容量が 3.5 MiB を超える画像と、PNG、JPEG、WebP 以外の画像は、送信前にブラウザで縮小または変換します。アップロードに失敗した画像は、押すと再試行します。画像への対応を ACP で宣言していないエージェントに送ると、ターンは失敗します。

ターンの実行中に `Enter` で送ったメッセージは、設定に従って実行中のターンに割り込むか（`Steer`）、送信待ちのキューに入ります（`Queue`）。折りたたみスマートフォン向けの画面で選んだ方法はその画面だけに適用し、選ぶまではデスクトップの設定に従います。`⌘↵`（Linux では `Ctrl+Enter`）を押すと、もう一方の方法で送ります。

セッションの `+` メニューから、次のタブを開けます。

| タブ | 内容 |
| --- | --- |
| Side chats | 本題と並行して進めるサイドチャットの一覧。完了したサイドチャットは Settled に移せる |
| Subagents | エージェントが起動したサブエージェントの一覧 |
| Artifacts | セッションとその子セッションが登録したウィジェットと Markdown の一覧 |

閉じたサイドチャット、サブエージェント、成果物は、それぞれの一覧から開き直せます。

サイドチャットは、本題と同じエージェントなら、モデルや権限モードなどの設定を引き継ぎます。エージェントが ACP の `session/fork` に対応していれば、最初のメッセージで本題のセッションを分岐します。対応していない場合や別のエージェントに切り替えた場合は、本題の要約を最初のメッセージに添えて渡します。メッセージを送らずに離れたサイドチャットは、もう一方の画面で開いていなければ破棄します。

ターミナルに表示された `http://` と `https://` の URL、OSC 8 のハイパーリンクは、`⌘` か `Ctrl` を押しながらクリックすると開きます。

親エージェントが動かす閲覧専用のサブエージェントから引用すると、書き込みできる最も近い親のセッションの入力欄に入ります。引用を押すと、元のサブエージェントに戻ります。

### ファイル

回答の Markdown に書かれたファイルへのリンクを押すと、会話の横に閲覧専用のファイルタブを開きます。相対パスはセッションの作業ディレクトリ、`~/` はそのホストのホームディレクトリを基準に解決し、`#L18`、`#L18-L32`、`:18` を付けたリンクは、その行や範囲をハイライトします。SSH ホストのセッションでは、リモートのファイルを開きます。

| 種類 | 表示 |
| --- | --- |
| Markdown | レンダリングした文書。上端のバーのボタンでソース表示と切り替える。行を指定したリンクはソースを開く |
| 1 MiB 以下の UTF-8 テキスト | 行番号とシンタックスハイライトを付けたソース |
| 画像 | 画像 |
| その他 | ファイル名とサイズだけ |

選択した範囲は引用できます。上端のバーのパスを押すとファイルのパスを、コピーボタンを押すとテキストの内容をコピーします。どのファイルも保存できます。ダウンロードボタンは、プレビューできるファイルでは上端のバー、できないファイルではタブの中央にあります。

### ホスト

デーモンが動くホスト（`id` は空文字列）と SSH ホストは、同じ項目を設定できます。設定画面ではホストごとのページで変更します。エージェントに接続できない場合は、そのエージェントの欄にエラーを表示します。`host.save` は、指定した項目だけを変更します。

| 項目 | 用途 | デフォルト |
| --- | --- | --- |
| `scratchDir` | リポジトリを選ばないセッションの作業ディレクトリ | デーモンのホストは `<データディレクトリ>/scratch`、SSH ホストは `~/.chaldea/scratch` |
| `repositoryCommand` | リポジトリの列挙 | `["ghq", "list", "--full-path"]` |
| `worktreeCommand` | worktree の作成 | `["git", "worktree", "add", "-b", "{branch}", "{path}"]` |
| `defaultTarget` | エージェントを指定せずに作ったセッションのエージェント | そのホストで有効な最初のエージェント |
| `defaultConfig` | 設定を指定せずに作ったセッションのデフォルト値。`{"targets": {"<エージェント>": {"configOptions": {…}, "modeId": "…"}}}` の形式で、エージェントごとに保存する。`host.save` は、指定したエージェントのデフォルト値だけを変更する | 各エージェントのデフォルト値 |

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
| `attachment_read` | 送信済みのメッセージの添付を `attachmentId` で指定して読む |
| `subagent_spawn` | 同じ作業ディレクトリでサブエージェントを起動し、回答を受け取る。`target` でエージェント、`model` でモデル、`effort` で推論の強度を指定できる。ネストは 3 階層まで |
| `artifact_upsert` | ウィジェットまたは Markdown の成果物を登録する。同じファイル、またはファイルを指定しない同じタイトルの成果物は上書きする |

MCP サーバはループバックだけで待ち受け、エージェントの起動ごとに発行するトークンで認証します。

履歴の検索と閲覧、添付の閲覧、Markdown の成果物の登録、呼び出し元と同じエージェントでのサブエージェントの起動は、確認なしで許可します。ウィジェットの登録と、別のエージェントでのサブエージェントの起動は、エージェントが許可を求めた場合に承認カードを表示します。サブエージェントは、呼び出し元と同じエージェントならモデルや権限モードなどの設定を引き継ぎ、別のエージェントなら、ホストに設定したそのエージェントのデフォルト値を使います。ただし、呼び出し元の権限モードが読み取り専用、計画、確認ありなどに制限されている場合、確認なしで実行する権限モードは適用せず、制限のある権限モードで起動します。`model` と `effort` には ID か表示名を指定します。候補を特定できない場合は、選べる値を示すエラーを返します。セッションを停止すると、起動したサブエージェントも停止します。

SSH ホストには `ssh -R` でポートを転送するため、リモートに `chaldea` をインストールする必要はありません。`sshd` がポート転送を拒否した場合は警告をログに出力し、`chaldea` を渡さずにセッションを開始します。

### データ

会話、下書き、送信待ちのキュー、添付した画像の情報、ホストの設定、UI 設定、エージェントが提示する設定項目のキャッシュはデータディレクトリの `chaldea.db` に保存します。ストリーミング中の回答は、メッセージの区切りかターンの終了時にまとめて保存します。そのため、デーモンが異常終了すると、まだ区切りに達していない部分は失われます。デーモンが正常に終了すると、本題のチャットとサイドチャットで実行中のターンは、それまでの出力を保存し、次の起動時に 1 回だけ自動で再開します。デーモンが異常終了した場合と、再開したターンが再び中断された場合、そのターンは失敗になります。キャッシュは、エージェントのセッションを開始したときに更新します。エージェントが以前のセッションを復元できない場合は、会話の要約を次のメッセージに添えて新しいセッションに引き継ぎます。登録したウィジェットは `widgets`、Markdown の成果物は `artifacts` に複製して保存します。添付した画像の本体は `attachments` に保存し、自動では削除しません。SSH ホストのセッションでも、画像はデーモンのホストだけに保存します。ターミナルは直近 256 KiB の出力とともにデーモンのメモリに保持し、デーモンの終了時に子プロセスごと終了します。シェルが終了コード 0 で終了したターミナルは自動で閉じ、それ以外は出力を残します。1 つのデータディレクトリを複数のデーモンで同時に使うことはできません。

### 検証

```sh
pnpm --dir web run check
go vet ./...
go test -race ./...
pnpm --dir web exec playwright install chromium
pnpm --dir web run test:e2e
swift test --package-path macos
swift run --package-path macos ChaldeaSelfTest dist/Chaldea.app
mise exec -- gradle -p android assembleDebug lintDebug testDebugUnitTest
```

E2E テストと Android のテストは Go バイナリを一時ディレクトリにビルドします。ビルド済みのバイナリを使う場合は `CHALDEA_BIN` に絶対パスを指定します。

`swift test` で実際のデーモンの起動と停止も確認する場合は、`CHALDEA_DAEMON_BIN` にバイナリの絶対パスを指定します。`ChaldeaSelfTest` は、指定した `Chaldea.app` に同梱したデーモンを一時的なデータディレクトリで起動し、メニュー、ターミナル、ダウンロード、フルスクリーン、デーモンの異常終了からの復旧などを確認します。最後に `Chaldea.app` 自体を起動し、終了時にデーモンも停止することを確認します。

### ターミナルエンジン

ターミナルは [libghostty-vt](https://ghostty.org) 1.0.1 の公式 WebAssembly バイナリ `web/src/terminal/ghostty-vt-1.0.1-small.wasm` で VT シーケンスを解釈し、表示範囲の行だけを DOM に描画します。構造体のレイアウトと列挙値は、バイナリが `ghostty_type_json` で返す定義から実行時に解決します。バイナリを更新するときは、配布元のファイルと置き換え、`ghostty-vt.test.ts` の SHA-256 も更新します。

Nerd Font のアイコンは、同梱する [Nerd Fonts](https://www.nerdfonts.com) 3.5.1 の Symbols Nerd Font Mono（`web/src/assets/fonts/SymbolsNerdFontMono.woff2`）で表示します。

## ライセンス

[Apache License, Version 2.0](LICENSE-APACHE) または [MIT license](LICENSE-MIT) のデュアルライセンスで提供します。同梱する libghostty-vt は [MIT license](web/src/terminal/ghostty-vt-1.0.1-small.LICENSE)、Symbols Nerd Font Mono は [MIT license](web/src/assets/fonts/SymbolsNerdFontMono.LICENSE) です。
