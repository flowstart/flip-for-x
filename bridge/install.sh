#!/bin/bash
# 安装反转X 本机助手（macOS）：登录后自动在后台运行，挂了自动重启。再跑一次就是更新 / 重启。
set -euo pipefail
DIR="$(cd "$(dirname "$0")" && pwd)"
NODE="$(command -v node || true)"
[ -z "$NODE" ] && { echo "没找到 node，请先安装 Node.js 18 或更新版本"; exit 1; }
LABEL=com.flipforx.bridge
PLIST="$HOME/Library/LaunchAgents/$LABEL.plist"
PORT="${FLIP_BRIDGE_PORT:-47861}"
mkdir -p "$HOME/.flip-bridge" "$HOME/Library/LaunchAgents"
cat > "$PLIST" <<PL
<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0"><dict>
  <key>Label</key><string>$LABEL</string>
  <key>ProgramArguments</key><array><string>$NODE</string><string>$DIR/flip-bridge.mjs</string></array>
  <key>EnvironmentVariables</key><dict>
    <key>PATH</key><string>$(dirname "$NODE"):$HOME/.local/bin:/opt/homebrew/bin:/usr/local/bin:/usr/bin:/bin</string>
    <key>FLIP_BRIDGE_PORT</key><string>$PORT</string>
  </dict>
  <key>RunAtLoad</key><true/>
  <key>KeepAlive</key><true/>
  <key>ThrottleInterval</key><integer>10</integer>
  <key>StandardOutPath</key><string>$HOME/.flip-bridge/bridge.log</string>
  <key>StandardErrorPath</key><string>$HOME/.flip-bridge/bridge.log</string>
</dict></plist>
PL
launchctl bootout "gui/$(id -u)/$LABEL" 2>/dev/null || true
launchctl bootstrap "gui/$(id -u)" "$PLIST"
for i in $(seq 1 20); do
  if curl -fs "http://127.0.0.1:$PORT/status" -o /dev/null; then echo "本机助手已启动：http://127.0.0.1:$PORT"; exit 0; fi
  sleep 0.5
done
echo "没启动起来，看日志：$HOME/.flip-bridge/bridge.log"; exit 1
