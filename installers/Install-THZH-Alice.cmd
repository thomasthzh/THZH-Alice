@echo off
chcp 65001 >nul
setlocal EnableDelayedExpansion
title THZH：上吧爱丽丝！ — Windows 一键全自动安装器

for %%I in ("%~dp0..") do set "ALICE_ROOT=%%~fI"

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

for /f "delims=" %%V in ('node -p "require('%ALICE_ROOT:\=\\%\\package.json').version"') do set "ALICE_VER=%%V"
for /f "delims=" %%P in ('node -e "try{const c=JSON.parse(require('fs').readFileSync(process.argv[1],'utf8'));console.log(c.port||50100)}catch{console.log(50100)}" "%ALICE_ROOT%\config.json"') do set "ALICE_PORT=%%P"

echo.
echo ============================================================
echo   THZH：上吧爱丽丝！ v%ALICE_VER% — Windows 开箱即用一键安装
echo   自动接管: Antigravity IDE + Codex (Astra 6.2) + 独立控制台
echo   安装目录: %ALICE_ROOT%
echo ============================================================
echo.

set "REOPEN_AG=0"
set "AG_EXE="
echo [1/5] 检测 Antigravity IDE 运行状态...
tasklist /FI "IMAGENAME eq Antigravity.exe" 2>nul | find /I "Antigravity.exe" >nul
if not errorlevel 1 (
  for /f "delims=" %%E in ('powershell -NoProfile -Command "(Get-Process -Name Antigravity -ErrorAction SilentlyContinue | Select-Object -First 1).Path"') do set "AG_EXE=%%E"
  echo [TIP] 检测到 Antigravity.exe 正在运行。
  set /p CLOSE_AG=是否自动关闭 Antigravity 以完成完整注入，并在安装后自动重新打开? (Y/n): 
  if /I not "!CLOSE_AG!"=="n" (
    echo [INFO] 正在优雅关闭 Antigravity...
    taskkill /IM Antigravity.exe /T /F >nul 2>nul
    timeout /t 2 /nobreak >nul
    set "REOPEN_AG=1"
  ) else (
    echo [INFO] 保持 Antigravity 运行；将先完成 Codex 与规则注入，稍后可在托盘一键补注 IDE。
  )
)

echo.
echo [2/5] 全自动双引擎注入（规则锚点 + 冲突自启归档 + Antigravity + Codex）...
pushd "%ALICE_ROOT%"
node "src\install.mjs" --apply
set "INST_RC=!ERRORLEVEL!"
if !INST_RC! EQU 2 (
  echo [WARN] Antigravity 文件被占用未能立即写入，Codex 与规则已就绪！
) else if !INST_RC! NEQ 0 (
  echo [WARN] 部分注入步骤返回警告（退出码 !INST_RC!），将继续配置托盘与独立控制台。
)

echo.
echo [3/5] 写入桌面图标（新旗舰图标）与开机自启系统托盘...
powershell -NoProfile -ExecutionPolicy Bypass -Command ^
  "$ws = New-Object -ComObject WScript.Shell; " ^
  "$desk = [Environment]::GetFolderPath('Desktop'); " ^
  "$lnk = $ws.CreateShortcut((Join-Path $desk 'THZH-Alice.lnk')); " ^
  "$lnk.TargetPath = 'wscript.exe'; " ^
  "$lnk.Arguments = '\"%ALICE_ROOT%\installers\THZH-Alice-Tray.vbs\"'; " ^
  "$lnk.WorkingDirectory = '%ALICE_ROOT%'; " ^
  "$lnk.IconLocation = '%ALICE_ROOT%\assets\icon.ico,0'; " ^
  "$lnk.Description = 'THZH：上吧爱丽丝！v%ALICE_VER% 本地代理与控制台'; " ^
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
echo [4/5] 平滑升级本地守护代理至 v%ALICE_VER% 并启动系统托盘...
powershell -NoProfile -ExecutionPolicy Bypass -Command ^
  "$tokFile = '%ALICE_ROOT%\state\alice-ipc.token'; " ^
  "$tok = if (Test-Path $tokFile) { (Get-Content -Raw $tokFile).Trim() } else { '' }; " ^
  "try { " ^
  "  $d = Invoke-RestMethod -Uri 'http://127.0.0.1:%ALICE_PORT%/__alice/alive' -TimeoutSec 2; " ^
  "  if ($d.ok -and $d.version -ne '%ALICE_VER%') { " ^
  "    Write-Host ('[INFO] 检测到旧版代理 v' + $d.version + ' (PID ' + $d.pid + ')，正在平滑切换至 v%ALICE_VER%...'); " ^
  "    try { Invoke-WebRequest -Uri 'http://127.0.0.1:%ALICE_PORT%/__alice/shutdown?force=1' -Method POST -Headers @{ 'x-alice-token'=$tok } -TimeoutSec 2 -UseBasicParsing | Out-Null } catch {}; " ^
  "    Start-Sleep -Milliseconds 600; " ^
  "    if ($d.pid) { Stop-Process -Id ([int]$d.pid) -Force -ErrorAction SilentlyContinue }; " ^
  "  } " ^
  "} catch {}"
start "" wscript.exe "%ALICE_ROOT%\installers\THZH-Alice-Tray.vbs"
timeout /t 2 /nobreak >nul

echo.
echo [5/5] 执行 10 项全链路健康自检 (Doctor)...
node "src\doctor.mjs"

if "!REOPEN_AG!"=="1" if not "!AG_EXE!"=="" (
  echo.
  echo [INFO] 正在为您重新打开 Antigravity IDE...
  start "" "!AG_EXE!"
)

echo.
echo ============================================================
echo   THZH：上吧爱丽丝！ v%ALICE_VER% 已开箱就绪！
echo   - 独立 Web 控制台: http://127.0.0.1:%ALICE_PORT%/
echo   - Antigravity IDE: Alt+J 呼出 Shadow DOM 悬浮指挥舱
echo   - Codex / Astra:   已自动接入统一网关 :%ALICE_PORT%
echo   - 系统托盘伴侣:    已常驻任务栏右下角（双击直开控制台）
echo ============================================================
echo.
set /p OPEN_WEB=是否立即在浏览器打开爱丽丝独立控制台? (Y/n): 
if /I not "%OPEN_WEB%"=="n" start "" "http://127.0.0.1:%ALICE_PORT%/"
popd
pause
