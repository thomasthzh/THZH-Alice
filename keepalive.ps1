# Alice 最小守护：只在 50100 无人监听时拉起，绝不打断活着的实例
$ErrorActionPreference = 'SilentlyContinue'
$Root = Split-Path -Parent $MyInvocation.MyCommand.Path
$Log  = Join-Path $Root 'logs\keepalive.log'

$listen = Get-NetTCPConnection -LocalPort 50100 -State Listen -ErrorAction SilentlyContinue
if ($listen) { exit 0 }

# 再确认一次，避免启动瞬间误判
Start-Sleep -Milliseconds 700
$listen = Get-NetTCPConnection -LocalPort 50100 -State Listen -ErrorAction SilentlyContinue
if ($listen) { exit 0 }

New-Item -ItemType Directory -Force (Split-Path $Log) | Out-Null
"$(Get-Date -Format s) 50100 无人监听 → 拉起 Alice" | Add-Content $Log -Encoding utf8
$psi = New-Object System.Diagnostics.ProcessStartInfo
$psi.FileName = 'C:\Program Files\nodejs\node.exe'
$psi.Arguments = '"' + (Join-Path $Root 'src\proxy.mjs') + '"'
$psi.WorkingDirectory = $Root
$psi.UseShellExecute = $false
$psi.CreateNoWindow = $true
$psi.WindowStyle = [System.Diagnostics.ProcessWindowStyle]::Hidden
[System.Diagnostics.Process]::Start($psi) | Out-Null