#!/bin/zsh
set -eu
cd "$(dirname "$0")"
app='Context Lens.app'
out="$app/Contents"
dir="$(mktemp -d)"
trap 'rm -rf -- "$dir"' EXIT
mkdir -p "$out/MacOS" "$out/Resources" "$dir/Lens.iconset"
clang -fobjc-arc -O2 -framework Cocoa src/main.m -o "$out/MacOS/ContextLens"
cp src/Info.plist "$out/"
cp src/{panel.js,bridge.cjs,usage.cjs} "$out/Resources/"
swift -module-cache-path "$dir/ModuleCache" src/icon.swift "$dir/Lens.iconset"
iconutil -c icns "$dir/Lens.iconset" -o "$out/Resources/Lens.icns"
codesign --force --sign - "$app"
codesign --verify --strict "$app"
