#!/usr/bin/env bash
set -euo pipefail

# THZH：上吧爱丽丝！ — macOS 无损卸载与还原器
SCRIPT_DIR="$(cd "$(dirname "$0")" && pwd)"
ALICE_ROOT="$(cd "$SCRIPT_DIR/.." && pwd)"
export PATH="/opt/homebrew/bin:/usr/local/bin:$HOME/.volta/bin:$HOME/.nvm/current/bin:$PATH"
NODE_BIN="$(command -v node || echo node)"

echo ""
echo "============================================================"
echo "  THZH：上吧爱丽丝！ — macOS 无损回滚与卸载"
echo "============================================================"
echo ""

if pgrep -x "Antigravity" >/dev/null 2>&1; then
  echo "[TIP] 请先 Cmd+Q 完全退出 Antigravity，再按回车继续无损还原。"
  read -r -p "按回车继续..."
fi

PLIST_PATH="$HOME/Library/LaunchAgents/com.thzh.alice.proxy.plist"
if [[ -f "$PLIST_PATH" ]]; then
  launchctl bootout "gui/$(id -u)" "$PLIST_PATH" >/dev/null 2>&1 || launchctl unload "$PLIST_PATH" >/dev/null 2>&1 || true
  rm -f "$PLIST_PATH"
  echo "[OK] 已移除 LaunchAgent 后台守护服务"
fi

APP_DIR="$HOME/Applications/THZH Alice.app"
if [[ -d "$APP_DIR" ]]; then
  rm -rf "$APP_DIR"
  echo "[OK] 已移除 ~/Applications/THZH Alice.app"
fi

cd "$ALICE_ROOT"
"$NODE_BIN" "src/install.mjs" --rollback --apply || true

echo ""
echo "[OK] 无损卸载与宿主还原已完成！"
read -r -p "按回车键关闭窗口..."
