#!/bin/zsh
set -eu
cd "$(dirname "$0")"
app='Context Lens.app'
installed="/Applications/$app"
mode="${1:---auto}"
if (( $# > 1 )) || [[ "$mode" != --auto && "$mode" != --install && "$mode" != --build-only ]]; then
  echo "Usage: $0 [--build-only | --install]" >&2
  exit 2
fi

# Optional per-checkout builder. Exported source trees use the standard build below.
if [[ -d .git ]] && driver="$(git config --local --get contextlens.buildDriver)"; then
  exec /usr/bin/python3 "$driver" "$mode"
fi

# Only discard the staging directories made by this invocation.
dir="$(mktemp -d "$PWD/.context-lens.XXXXXX")"
stage=''
cleanup() {
  if [[ -n "$stage" ]]; then rm -rf -- "$stage"; fi
  rm -rf -- "$dir"
}
trap cleanup EXIT

verify_bundle() {
  codesign --verify --strict -R='identifier "app.contextlens.launcher"' "$1"
}

publish_bundle() {
  local source="$1" target="$2"
  verify_bundle "$source"
  if [[ -L "$target" ]]; then
    echo "拒绝覆盖符号链接：$target" >&2
    return 1
  elif [[ -e "$target" ]]; then
    # Do not overwrite an unrelated application with the same filename.
    verify_bundle "$target"
    "$dir/replace" swap "$source" "$target"
  else
    "$dir/replace" create "$source" "$target"
  fi
}

out="$dir/$app/Contents"
mkdir -p "$out/Helpers" "$out/MacOS" "$out/Resources" "$dir/Lens.iconset"
clang -Wall -Wextra src/replace.c -o "$dir/replace"
clang -fobjc-arc -O2 -framework Cocoa src/main.m -o "$out/MacOS/ContextLens"
clang -fobjc-arc -O2 -Wall -Wextra -framework Cocoa src/watch.m -o "$out/Helpers/ContextLensWatcher"
codesign --force --sign - "$out/Helpers/ContextLensWatcher"
cp src/Info.plist "$out/"
cp src/{panel.js,bridge.cjs,usage.cjs} "$out/Resources/"
for script in "$out"/Resources/*.{js,cjs}; do
  /Applications/ChatGPT.app/Contents/Resources/node --check "$script"
done
# Only ship the input assistant's runtime files.
mkdir "$out/Resources/input"
cp src/input/{accounting.cjs,channel.cjs,codex.cjs,composer.css,composer.js,desktop.cjs,editor.js,prompts.cjs,sampler.cjs} "$out/Resources/input/"
node='/Applications/ChatGPT.app/Contents/Resources/node'
for script in "$out"/Resources/input/*.{js,cjs}; do "$node" --check "$script"; done
"$node" --no-warnings --test test/input.cjs test/input-sampling.cjs test/input-accounting.cjs
swift -module-cache-path "$dir/ModuleCache" src/icon.swift "$dir/Lens.iconset"
iconutil -c icns "$dir/Lens.iconset" -o "$out/Resources/Lens.icns"
codesign --force --sign - "$dir/$app"
publish_bundle "$dir/$app" "$PWD/$app"
echo "已构建 $PWD/$app"

if [[ "$mode" == --build-only ]]; then exit 0; fi
if [[ "$mode" == --auto && ! -e "$installed" && ! -L "$installed" ]]; then
  echo "首次安装可运行 ./build.sh --install"
  exit 0
fi
stage="$(mktemp -d /Applications/.context-lens.XXXXXX)"
ditto "$app" "$stage/$app"
diff -qr "$app" "$stage/$app"
publish_bundle "$stage/$app" "$installed"
verify_bundle "$installed"
echo "已同步 $installed，下一次通过 Context Lens 启动 ChatGPT 时生效。"
