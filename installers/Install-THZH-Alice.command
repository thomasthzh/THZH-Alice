#!/usr/bin/env bash
set -euo pipefail

# THZH：上吧爱丽丝！ v12.0.0 — macOS 一键开箱安装器（支持 Apple Silicon & Intel）
SCRIPT_DIR="$(cd "$(dirname "$0")" && pwd)"
ALICE_ROOT="$(cd "$SCRIPT_DIR/.." && pwd)"
export PATH="/opt/homebrew/bin:/usr/local/bin:$HOME/.volta/bin:$HOME/.nvm/current/bin:$PATH"

echo ""
echo "============================================================"
echo "  THZH：上吧爱丽丝！ v12.0.0 — macOS 开箱即用安装器"
echo "  安装目录: $ALICE_ROOT"
echo "============================================================"
echo ""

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

PORT="$("$NODE_BIN" -e "try{const c=JSON.parse(require('fs').readFileSync('$ALICE_ROOT/config.json','utf8'));console.log(c.port||50100)}catch{console.log(50100)}")"

echo "[1/4] 检查 Antigravity.app 运行状态..."
if pgrep -x "Antigravity" >/dev/null 2>&1; then
  echo "[TIP] 检测到 Antigravity.app 正在运行。"
  echo "      建议先按 Cmd+Q 完全退出 Antigravity，再按回车继续完成补丁注入。"
  read -r -p "按回车继续..."
fi

echo ""
echo "[2/4] 写入无损规则锚点与 Micro-Bootstrap 补丁（自动处理 macOS 签名）..."
cd "$ALICE_ROOT"
"$NODE_BIN" "src/install.mjs" --apply || echo "[WARN] app.asar 注入未完成（可能未安装 Antigravity 或需退出应用），独立 App 与后台服务仍可正常使用。"

echo ""
echo "[3/4] 注册 LaunchAgent 后台守护服务与 ~/Applications/THZH Alice.app..."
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

# 构建原生态轻量 App Bundle（自带 assets/icon.icns 品牌图标，可直接拖进 Dock / 启动台）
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
  <string>12.0.0</string>
  <key>CFBundleShortVersionString</key>
  <string>12.0.0</string>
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
echo "[OK] 已生成应用图标入口: $APP_DIR"

echo ""
echo "[4/4] 运行健康自检 (Doctor)..."
sleep 1
"$NODE_BIN" "src/doctor.mjs" || true

echo ""
echo "============================================================"
echo "  安装完成！"
echo "  - 独立 Web 控制台: http://127.0.0.1:${PORT}/"
echo "  - 独立应用入口:    ~/Applications/THZH Alice.app"
echo "  - 后台守护服务:    LaunchAgent (com.thzh.alice.proxy)"
echo "  - IDE 内快捷键:    Option+J (⌥J) 呼出爱丽丝指挥舱"
echo "============================================================"
open "http://127.0.0.1:${PORT}/" >/dev/null 2>&1 || true
read -r -p "按回车键关闭窗口..."
