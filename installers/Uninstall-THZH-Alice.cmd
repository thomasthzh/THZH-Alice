@echo off
chcp 65001 >nul
setlocal
title THZH：上吧爱丽丝！ — Windows 无损卸载器

for %%I in ("%~dp0..") do set "ALICE_ROOT=%%~fI"
echo.
echo ============================================================
echo   THZH：上吧爱丽丝！ — 无损回滚与卸载
echo ============================================================
echo.

tasklist /FI "IMAGENAME eq Antigravity.exe" 2>nul | find /I "Antigravity.exe" >nul
if not errorlevel 1 (
  echo [TIP] 请先完全关闭 Antigravity.exe 后按任意键继续，以便无损还原 app.asar。
  pause
)

echo [1/3] 关闭托盘伴侣并清理快捷方式...
powershell -NoProfile -ExecutionPolicy Bypass -Command ^
  "Get-CimInstance Win32_Process -Filter \"Name='powershell.exe'\" | Where-Object { $_.CommandLine -like '*THZH-Alice-Tray.ps1*' } | ForEach-Object { Stop-Process -Id $_.ProcessId -Force -ErrorAction SilentlyContinue }; " ^
  "$desk = [Environment]::GetFolderPath('Desktop'); Remove-Item (Join-Path $desk 'THZH-Alice.lnk') -ErrorAction SilentlyContinue; " ^
  "$startup = [Environment]::GetFolderPath('Startup'); Remove-Item (Join-Path $startup 'THZH-Alice-Tray.lnk') -ErrorAction SilentlyContinue"

echo [2/3] 无损还原 Antigravity app.asar、Codex config.toml、规则锚点并关闭本地代理...
pushd "%ALICE_ROOT%"
node "src\install.mjs" --rollback --apply
popd

echo.
echo [3/3] 卸载与无损还原已完成！保留源码目录未删除，如需彻底移除可直接删除本文件夹。
pause
