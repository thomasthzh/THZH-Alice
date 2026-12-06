# THZH：上吧爱丽丝！静默启动脚本
$ErrorActionPreference = 'SilentlyContinue'
$Root = if ($PSScriptRoot) { $PSScriptRoot } else { Split-Path -Parent $MyInvocation.MyCommand.Path }
$Proxy = Join-Path $Root 'src\proxy.mjs'
$Log = Join-Path $Root 'logs\autostart.log'
New-Item -ItemType Directory -Force (Split-Path $Log) | Out-Null
"$(Get-Date -Format s) 启动 THZH：上吧爱丽丝！代理" | Add-Content $Log
& node $Proxy *>> $Log
