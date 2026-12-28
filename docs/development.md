# Development

## Prerequisites

- Toolchain versions are pinned in [`mise.toml`](../mise.toml) (`mise install`).
- **macOS app**: macOS 14.4+ and Swift 6.
- **Android app**: Install the Android SDK via the pinned `android-cli`:

```sh
export ANDROID_HOME="$HOME/Library/Android/sdk"
mise exec -- android --no-metrics --sdk="$ANDROID_HOME" sdk install platforms/android-35 build-tools/36.0.0 platform-tools
```

## Building

### Daemon & Web UI

Build steps for the Go daemon with embedded Web UI are in the root [README](../README.md#quick-start).

### macOS App

Install web dependencies first (`pnpm --dir web install --frozen-lockfile`), then build and bundle `Chaldea.app`:

```sh
macos/scripts/bundle-app.sh          # optional output directory argument; defaults to dist/
open dist/Chaldea.app
```

### Android App

```sh
mise exec -- gradle -p android assembleDebug
"$ANDROID_HOME/platform-tools/adb" install -r android/app/build/outputs/apk/debug/app-debug.apk
```

To connect an emulator or USB-attached device to a local development daemon, set `"publicUrl": "http://127.0.0.1:7420"` in `server.json` (with `"listen": "127.0.0.1:7420"`) and forward the port:

```sh
"$ANDROID_HOME/platform-tools/adb" reverse tcp:7420 tcp:7420
```

## Verification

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

- **Reusing a built daemon binary**: Playwright E2E and Android unit tests build `chaldea` into a temporary directory by default. Set `CHALDEA_BIN` to the absolute path of a prebuilt binary to reuse it.
- **macOS integration & bundle self-test**: Set `CHALDEA_DAEMON_BIN` to an absolute binary path when running `swift test` to exercise live daemon start/stop. `ChaldeaSelfTest` runs the bundled daemon from the target `Chaldea.app` in a temporary data directory, verifies menus, terminal, downloads, fullscreen, and crash recovery, and launches `Chaldea.app` to confirm clean daemon shutdown on exit.

## Bundled Assets

- **Terminal engine (`libghostty-vt`)**: Replace `web/src/terminal/ghostty-vt-1.0.1-small.wasm` with the upstream WebAssembly release and update the expected SHA-256 in `web/src/terminal/ghostty-vt.test.ts`. Struct layouts and enum values are resolved at runtime from the binary.
- **Terminal icons**: `web/src/assets/fonts/SymbolsNerdFontMono.woff2` (Nerd Fonts 3.5.1).
- **Managed tunnel (`cloudflared`)**: Update the pinned version and all four platform SHA-256 checksums together in `internal/tunnel/install.go`. Older cached binaries under `<data-dir>/tools/cloudflared/` are not automatically removed.
