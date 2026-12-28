#!/usr/bin/env bash
set -euo pipefail

root=$(cd "$(dirname "${BASH_SOURCE[0]}")/../.." && pwd)
output=${1:-$root/dist}
mkdir -p "$output"
output=$(cd "$output" && pwd)
staging=$(mktemp -d "$output/.bundle.XXXXXX")
trap 'rm -rf "$staging"' EXIT

app=$staging/Chaldea.app
daemon=$app/Contents/Helpers/chaldea
mkdir -p "$app/Contents/MacOS" "$app/Contents/Helpers" "$app/Contents/Resources"

pnpm --dir "$root/web" run build
(cd "$root" && CGO_ENABLED=0 go build -trimpath -o "$daemon" ./cmd/chaldea)
swift build -c release --package-path "$root/macos" --product Chaldea
products=$(swift build -c release --package-path "$root/macos" --show-bin-path)
cp "$products/Chaldea" "$app/Contents/MacOS/Chaldea"

version=$("$daemon" --version)
cp "$root/macos/Resources/Assets.car" "$root/macos/Resources/Chaldea.icns" "$app/Contents/Resources/"
cp "$root/macos/Info.plist" "$app/Contents/Info.plist"
plutil -insert CFBundleShortVersionString -string "$version" "$app/Contents/Info.plist"
plutil -insert CFBundleVersion -string "$version" "$app/Contents/Info.plist"

codesign --force --sign - "$daemon"
codesign --force --sign - "$app"

rm -rf "$output/Chaldea.app"
mv "$app" "$output/Chaldea.app"
echo "$output/Chaldea.app"
