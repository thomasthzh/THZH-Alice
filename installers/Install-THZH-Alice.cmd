@echo off
chcp 65001 >nul
setlocal EnableDelayedExpansion
title THZH：上吧爱丽丝！ — Windows 一键安装器

for %%I in ("%~dp0..") do set "ALICE_ROOT=%%~fI"
echo.
echo ============================================================
echo   THZH：上吧爱丽丝！ v12.0.0 — Windows 开箱即用安装器
echo   安装目录: %ALICE_ROOT%
echo ============================================================
echo.

where node >nul 2>nul
if errorlevel 1 (
  echo [ERR] 未检测到 Node.js！请先安装 Node.js 18+：
  echo       方法 1：winget install OpenJS.NodeJS.LTS
  echo       方法 2：访问 https://nodejs.org 下载 LTS 安装包
  pause
  exit /b 1
)

for /f "tokens=1 delims=." %%V in ('node -p "process.versions.node"') do set "NODE_MAJOR=%%V"
if %NODE_MAJOR% LSS 18 (
  echo [ERR] 当前 Node.js 版本过低（需要 >= 18）。请先升级 Node.js LTS。
  pause
  exit /b 1
)

echo [1/4] 检查 Antigravity 宿主与本地规则...
tasklist /FI "IMAGENAME eq Antigravity.exe" 2>nul | find /I "Antigravity.exe" >nul
if not errorlevel 1 (
  echo [TIP] 检测到 Antigravity.exe 正在运行。
  echo       如需同时注入 IDE 微引导补丁，请先完全关闭 Antigravity 后按任意键继续；
  echo       若仅需独立 Web 控制台与系统托盘，也可直接继续（稍后可在托盘菜单一键重注）。
  pause
)

echo.
echo [2/4] 写入无损规则锚点并尝试注入 Micro-Bootstrap (3.4KB)...
pushd "%ALICE_ROOT%"
node "src\install.mjs" --apply
if errorlevel 1 (
  echo [WARN] app.asar 注入未完成（可能 IDE 仍在运行或未安装 Antigravity）。
  echo        爱丽丝独立 Web 控制台与系统托盘仍可正常安装使用！
)

echo.
echo [3/4] 创建桌面快捷方式与系统托盘伴侣...
powershell -NoProfile -ExecutionPolicy Bypass -Command ^
  "$ws = New-Object -ComObject WScript.Shell; " ^
  "$desk = [Environment]::GetFolderPath('Desktop'); " ^
  "$lnk = $ws.CreateShortcut((Join-Path $desk 'THZH-Alice.lnk')); " ^
  "$lnk.TargetPath = 'wscript.exe'; " ^
  "$lnk.Arguments = '\"%ALICE_ROOT%\installers\THZH-Alice-Tray.vbs\"'; " ^
  "$lnk.WorkingDirectory = '%ALICE_ROOT%'; " ^
  "$lnk.IconLocation = '%ALICE_ROOT%\assets\icon.ico,0'; " ^
  "$lnk.Description = 'THZH：上吧爱丽丝！本地代理内核与托盘伴侣'; " ^
  "$lnk.Save(); " ^
  "$startup = [Environment]::GetFolderPath('Startup'); " ^
  "$slnk = $ws.CreateShortcut((Join-Path $startup 'THZH-Alice-Tray.lnk')); " ^
  "$slnk.TargetPath = 'wscript.exe'; " ^
  "$slnk.Arguments = '\"%ALICE_ROOT%\installers\THZH-Alice-Tray.vbs\"'; " ^
  "$slnk.WorkingDirectory = '%ALICE_ROOT%'; " ^
  "$slnk.IconLocation = '%ALICE_ROOT%\assets\icon.ico,0'; " ^
  "$slnk.Save()"
echo [OK] 已创建桌面快捷方式（THZH-Alice）与开机自启托盘

echo.
echo [4/4] 启动守护代理、系统托盘并执行健康自检...
start "" wscript.exe "%ALICE_ROOT%\installers\THZH-Alice-Tray.vbs"
timeout /t 2 /nobreak >nul
node "src\doctor.mjs"

echo.
echo ============================================================
echo   安装完成！
echo   - 独立 Web 控制台: http://127.0.0.1:50100/
echo   - 系统托盘已常驻右下角（双击打开控制台，右键一键切姿态）
echo   - IDE 内快捷键: Alt+J 呼出爱丽丝指挥舱
echo ============================================================
echo.
set /p OPEN_WEB=是否立即在浏览器打开爱丽丝独立控制台? (Y/n): 
if /I not "%OPEN_WEB%"=="n" start "" "http://127.0.0.1:50100/"
popd
pause
