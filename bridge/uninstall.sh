#!/bin/bash
# 卸载反转X 本机助手（macOS）。用量记录留在 ~/.flip-bridge，不需要可以手动删掉。
LABEL=com.flipforx.bridge
launchctl bootout "gui/$(id -u)/$LABEL" 2>/dev/null || true
rm -f "$HOME/Library/LaunchAgents/$LABEL.plist"
echo "已卸载"
