#!/bin/zsh
set -eu
label='app.contextlens.launcher.watch'
domain="gui/$(id -u)"
job="$domain/$label"
dir="$HOME/Library/LaunchAgents"
plist="$dir/$label.plist"
bundle='/Applications/Context Lens.app'
watcher="$bundle/Contents/Helpers/ContextLensWatcher"

is_loaded() { launchctl print "$job" >/dev/null 2>&1; }
case "${1:-status}" in
  on)
    test -x "$watcher" || { echo '请先运行 ./build.sh --install' >&2; exit 1; }
    codesign --verify --strict -R='identifier "app.contextlens.launcher"' "$bundle"
    "$watcher" --status
    mkdir -p "$dir"
    tmp="$(mktemp "$dir/.context-lens.XXXXXX")"
    trap 'rm -f -- "$tmp"' EXIT
    cat >"$tmp" <<PLIST
<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0"><dict>
<key>Label</key><string>$label</string>
<key>ProgramArguments</key><array><string>$watcher</string></array>
<key>LimitLoadToSessionType</key><string>Aqua</string>
<key>RunAtLoad</key><true/>
<key>KeepAlive</key><dict><key>SuccessfulExit</key><false/></dict>
<key>ThrottleInterval</key><integer>30</integer>
<key>ProcessType</key><string>Background</string>
</dict></plist>
PLIST
    plutil -lint "$tmp"
    mv -f "$tmp" "$plist"
    if is_loaded; then launchctl bootout "$job"; fi
    launchctl bootstrap "$domain" "$plist"
    echo '已开启 Context Lens 自动接管。'
    ;;
  off)
    if is_loaded; then launchctl bootout "$job"; fi
    rm -f -- "$plist"
    echo '已关闭自动接管。下次可直接打开原版 ChatGPT。'
    ;;
  status)
    if is_loaded; then
      echo '自动接管已加载'
      launchctl print "$job" | grep -E '^[[:space:]]*(state|pid|runs) ='
    else echo '自动接管未加载'; fi
    if [[ -x "$watcher" ]]; then "$watcher" --status; fi
    ;;
  *) echo "Usage: $0 [on | off | status]" >&2; exit 2 ;;
esac
