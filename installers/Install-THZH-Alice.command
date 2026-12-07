#!/usr/bin/env bash
set -euo pipefail

# THZH：上吧爱丽丝！ — macOS 一键开箱全自动安装器（支持 Apple Silicon & Intel）
SCRIPT_DIR="$(cd "$(dirname "$0")" && pwd)"
ALICE_ROOT="$(cd "$SCRIPT_DIR/.." && pwd)"
export PATH="/opt/homebrew/bin:/usr/local/bin:$HOME/.volta/bin:$HOME/.nvm/current/bin:$PATH"

NODE_BIN="$(command -v node || true)"
if [[ -z "$NODE_BIN" ]]; then
  echo "[ERR] 未检测到 Node.js！请先安装 Node.js 18+："
  echo "      brew install node"
  echo "      或访问 https://nodejs.org 下载 macOS LTS 安装包"
  read -r -p "按回车键退出..."
  exit 1
fi

NODE_MAJOR="$("$NODE_BIN" -p "process.versions.node.split('.')[0]")"
if (( NODE_MAJOR < 18 )); then
  echo "[ERR] 当前 Node.js 版本过低 (需要 >= 18): $("$NODE_BIN" -v)"
  read -r -p "按回车键退出..."
  exit 1
fi

ALICE_VER="$("$NODE_BIN" -p "JSON.parse(require('fs').readFileSync('$ALICE_ROOT/package.json','utf8')).version")"
PORT="$("$NODE_BIN" -e "try{const c=JSON.parse(require('fs').readFileSync('$ALICE_ROOT/config.json','utf8'));console.log(c.port||50100)}catch{console.log(50100)}")"

echo ""
echo "============================================================"
echo "  THZH：上吧爱丽丝！ v${ALICE_VER} — macOS 开箱即用一键安装"
echo "  自动接管: Antigravity.app + Codex (Astra 6.2) + 独立应用"
echo "  安装目录: $ALICE_ROOT"
echo "============================================================"
echo ""

REOPEN_AG=0
echo "[1/5] 检测 Antigravity.app 运行状态..."
if pgrep -x "Antigravity" >/dev/null 2>&1; then
  read -r -p "检测到 Antigravity.app 正在运行，是否自动退出完成完整注入并在安装后重开? (Y/n): " CLOSE_AG
  if [[ ! "${CLOSE_AG:-Y}" =~ ^[Nn]$ ]]; then
    echo "[INFO] 正在优雅退出 Antigravity.app..."
    osascript -e 'tell application "Antigravity" to quit' >/dev/null 2>&1 || true
    sleep 2
    pkill -x "Antigravity" >/dev/null 2>&1 || true
    REOPEN_AG=1
  fi
fi

echo ""
echo "[2/5] 全自动双引擎注入（规则锚点 + Antigravity ASAR/签名 + Codex TOML）..."
cd "$ALICE_ROOT"
"$NODE_BIN" "src/install.mjs" --apply || echo "[WARN] 部分注入返回警告，将继续安装独立应用与后台守护服务。"

echo ""
echo "[3/5] 注册 LaunchAgent 后台守护服务并构建 ~/Applications/THZH Alice.app..."
mkdir -p "$HOME/Library/LaunchAgents" "$ALICE_ROOT/logs"
PLIST_PATH="$HOME/Library/LaunchAgents/com.thzh.alice.proxy.plist"
cat > "$PLIST_PATH" <<EOF
<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>Label</key>
  <string>com.thzh.alice.proxy</string>
  <key>ProgramArguments</key>
  <array>
    <string>${NODE_BIN}</string>
    <string>${ALICE_ROOT}/src/proxy.mjs</string>
    <string>--replace</string>
  </array>
  <key>WorkingDirectory</key>
  <string>${ALICE_ROOT}</string>
  <key>RunAtLoad</key>
  <true/>
  <key>KeepAlive</key>
  <true/>
  <key>StandardOutPath</key>
  <string>${ALICE_ROOT}/logs/launchd.out.log</string>
  <key>StandardErrorPath</key>
  <string>${ALICE_ROOT}/logs/launchd.err.log</string>
</dict>
</plist>
EOF

launchctl bootout "gui/$(id -u)" "$PLIST_PATH" >/dev/null 2>&1 || true
launchctl bootstrap "gui/$(id -u)" "$PLIST_PATH" >/dev/null 2>&1 || launchctl load -w "$PLIST_PATH" >/dev/null 2>&1 || true

APP_DIR="$HOME/Applications/THZH Alice.app"
mkdir -p "$APP_DIR/Contents/MacOS" "$APP_DIR/Contents/Resources"
if [[ -f "$ALICE_ROOT/assets/icon.icns" ]]; then
  cp "$ALICE_ROOT/assets/icon.icns" "$APP_DIR/Contents/Resources/AppIcon.icns"
fi
cat > "$APP_DIR/Contents/Info.plist" <<EOF
<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>CFBundleName</key>
  <string>THZH Alice</string>
  <key>CFBundleDisplayName</key>
  <string>THZH：上吧爱丽丝！</string>
  <key>CFBundleIdentifier</key>
  <string>com.thzh.alice.launcher</string>
  <key>CFBundleVersion</key>
  <string>${ALICE_VER}</string>
  <key>CFBundleShortVersionString</key>
  <string>${ALICE_VER}</string>
  <key>CFBundleExecutable</key>
  <string>THZH-Alice</string>
  <key>CFBundleIconFile</key>
  <string>AppIcon</string>
  <key>CFBundlePackageType</key>
  <string>APPL</string>
  <key>LSUIElement</key>
  <true/>
</dict>
</plist>
EOF

cat > "$APP_DIR/Contents/MacOS/THZH-Alice" <<EOF
#!/usr/bin/env bash
export PATH="/opt/homebrew/bin:/usr/local/bin:\$PATH"
if ! curl -sf "http://127.0.0.1:${PORT}/__alice/alive" >/dev/null 2>&1; then
  nohup "${NODE_BIN}" "${ALICE_ROOT}/src/proxy.mjs" >/dev/null 2>&1 &
  sleep 1
fi
open "http://127.0.0.1:${PORT}/"
EOF
chmod +x "$APP_DIR/Contents/MacOS/THZH-Alice"
echo "[OK] 已生成应用入口（含新版旗舰图标）: $APP_DIR"

echo ""
echo "[4/5] 等待守护内核就绪并执行 10 项体检 (Doctor)..."
sleep 2
"$NODE_BIN" "src/doctor.mjs" || true

if (( REOPEN_AG == 1 )); then
  echo ""
  echo "[5/5] 正在为您重新打开 Antigravity.app..."
  open -a "Antigravity" >/dev/null 2>&1 || true
fi

echo ""
echo "============================================================"
echo "  THZH：上吧爱丽丝！ v${ALICE_VER} 已开箱就绪！"
echo "  - 独立 Web 控制台: http://127.0.0.1:${PORT}/"
echo "  - 独立应用入口:    ~/Applications/THZH Alice.app"
echo "  - Codex / Astra:   已自动接入统一网关 :${PORT}"
echo "  - IDE 内快捷键:    Option+J (⌥J) 呼出爱丽丝指挥舱"
echo "============================================================"
open "http://127.0.0.1:${PORT}/" >/dev/null 2>&1 || true
read -r -p "按回车键关闭窗口..."
