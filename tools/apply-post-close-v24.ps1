param(
  [switch]$DryRun
)

$ErrorActionPreference = 'Stop'
$repoRoot = Split-Path -Parent $PSScriptRoot
$stateDir = Join-Path $repoRoot 'state'
$port = 50100

Write-Output "=== THZH-Alice v24.0.0 Post-Close Maintenance ($($(if ($DryRun) { 'DRY-RUN' } else { 'APPLY' }))) ==="
Write-Output "Repo: $repoRoot"

# --- Step A: Host app.asar (lsDefaults.js direct-connect) & language_server.exe L5 residual cleanup ---
$agProcs = Get-Process -Name 'Antigravity', 'language_server', 'language_server_windows_x64' -ErrorAction SilentlyContinue
if ($agProcs) {
  $names = ($agProcs | Select-Object -ExpandProperty ProcessName -Unique) -join ', '
  Write-Output "[SKIP-HOST] Host process(es) still running ($names). Refusing to kill or overwrite app.asar / language_server.exe."
  Write-Output "[TIP] Close Antigravity completely and re-run this script to finish app.asar + 2 residual access_control_ban L5 patches."
} else {
  if ($DryRun) {
    Write-Output "[DRY-RUN] Antigravity is closed. Would run: node src/install.mjs --apply"
    Write-Output "[DRY-RUN] Would run: patchLanguageServerBinary({ apply: true, allowForeignResidual: true, stateDir })"
  } else {
    Write-Output "[STEP-A1] Running src/install.mjs --apply (app.asar lsDefaults.js + rules + Codex)..."
    & node (Join-Path $repoRoot 'src\install.mjs') --apply
    if ($LASTEXITCODE -ne 0) {
      Write-Warning "[WARN] src/install.mjs exited with code $LASTEXITCODE"
    }
    Write-Output "[STEP-A2] Running L5 equal-length cleanup for residual access_control_ban spans..."
    $binPatchUrl = [System.Uri]::new((Join-Path $repoRoot 'src\binary-patch.mjs')).AbsoluteUri
    $stateDirJson = $stateDir | ConvertTo-Json -Compress
    $js = "import { patchLanguageServerBinary } from '$binPatchUrl'; const r = patchLanguageServerBinary({ apply: true, allowForeignResidual: true, stateDir: $stateDirJson }); console.log(JSON.stringify(r)); if (!r.ok) process.exit(1);"
    & node --input-type=module -e $js
    if ($LASTEXITCODE -ne 0) {
      Write-Warning "[WARN] L5 residual cleanup exited with code $LASTEXITCODE"
    }
  }
}

# --- Step B: Safe live :50100 cutover (ONLY when active === 0) ---
function Get-AliceStatus([int]$p) {
  foreach ($ep in @('/__alice/healthz', '/__alice/alive')) {
    try {
      $resp = Invoke-WebRequest -Uri "http://127.0.0.1:$p$ep" -UseBasicParsing -TimeoutSec 2
      if ($resp.StatusCode -eq 200) {
        $d = $resp.Content | ConvertFrom-Json
        if ($d -and $d.ok -eq $true) { return $d }
      }
    } catch {}
  }
  return $null
}

$status = Get-AliceStatus -p $port
if (-not $status) {
  Write-Output "[STEP-B] Port $port is currently free (no running proxy)."
  if ($DryRun) {
    Write-Output "[DRY-RUN] Would spawn detached v24.0.0 Supervisor on port $port."
  } else {
    Start-Process -FilePath 'node' -ArgumentList @((Join-Path $repoRoot 'src\sidecar-entry.mjs'), '--supervisor', '--port', "$port") -WorkingDirectory $repoRoot -WindowStyle Hidden | Out-Null
    $ready = $null
    for ($i = 0; $i -lt 40; $i++) {
      Start-Sleep -Milliseconds 250
      $cand = Get-AliceStatus -p $port
      if ($cand -and "$($cand.version)" -eq '24.0.0') { $ready = $cand; break }
    }
    if ($ready) {
      Write-Output "[OK] v24.0.0 Supervisor is live on :$port (pid=$($ready.pid))."
    } else {
      throw "Timed out waiting for v24.0.0 Supervisor healthz on :$port"
    }
  }
  exit 0
}

$curVer = "$($status.version)"
$curPid = [int]($status.pid)
$hasActive = ($null -ne $status.PSObject.Properties['active'] -and $null -ne $status.active)
$active = if ($hasActive) { [int]$status.active } else { -1 }

if ($curVer -eq '24.0.0') {
  Write-Output "[OK] Port $port is already running v24.0.0 (pid=$curPid, active=$active)."
  exit 0
}

if ($active -ne 0) {
  Write-Output "[ABORT] Legacy v$curVer (pid=$curPid) has active=$active (!== 0). Refusing forced kill!"
  if (-not $DryRun) {
    & node (Join-Path $repoRoot 'tools\cutover-legacy.mjs') --port $port --allow-live-50100 --state-dir $stateDir
  }
  exit 2
}

Write-Output "[STEP-B] Legacy v$curVer (pid=$curPid) is idle (active=0)."
if ($DryRun) {
  Write-Output "[DRY-RUN] Would send graceful /__alice/shutdown, wait for port $port close, and spawn v24.0.0 Supervisor."
  exit 0
}

# Locate legacy IPC token silently (never printed)
$legacyToken = "$($env:ALICE_LEGACY_TOKEN)"
if (-not $legacyToken -and $curPid -gt 0) {
  try {
    $proc = Get-CimInstance Win32_Process -Filter "ProcessId = $curPid" -ErrorAction SilentlyContinue
    if ($proc -and $proc.CommandLine -match '([A-Za-z]:\\[^"]*?)[\\/]src[\\/]proxy\.mjs') {
      $legacyRoot = $Matches[1]
      $tokFile = Join-Path $legacyRoot 'state\alice-ipc.token'
      if (Test-Path $tokFile) {
        $legacyToken = (Get-Content $tokFile -Raw -Encoding UTF8).Trim()
      }
    }
  } catch {}
}
if (-not $legacyToken) {
  $localTok = Join-Path $stateDir 'alice-ipc.token'
  if (Test-Path $localTok) {
    $legacyToken = (Get-Content $localTok -Raw -Encoding UTF8).Trim()
  }
}
if (-not $legacyToken) {
  throw "Could not locate legacy IPC token for graceful shutdown. Set ALICE_LEGACY_TOKEN and retry."
}

$env:ALICE_LEGACY_TOKEN = $legacyToken
& node (Join-Path $repoRoot 'tools\cutover-legacy.mjs') --port $port --allow-live-50100 --state-dir $stateDir
$cutCode = $LASTEXITCODE
Remove-Item Env:\ALICE_LEGACY_TOKEN -ErrorAction SilentlyContinue
if ($cutCode -ne 0) {
  throw "Graceful legacy shutdown aborted (exit=$cutCode)."
}

Start-Process -FilePath 'node' -ArgumentList @((Join-Path $repoRoot 'src\sidecar-entry.mjs'), '--supervisor', '--port', "$port") -WorkingDirectory $repoRoot -WindowStyle Hidden | Out-Null
$ready = $null
for ($i = 0; $i -lt 40; $i++) {
  Start-Sleep -Milliseconds 250
  $cand = Get-AliceStatus -p $port
  if ($cand -and "$($cand.version)" -eq '24.0.0') { $ready = $cand; break }
}
if (-not $ready) {
  throw "Timed out waiting for v24.0.0 Supervisor healthz on :$port"
}
Write-Output "[OK] Cutover complete: v$curVer (pid=$curPid) -> v24.0.0 Supervisor (pid=$($ready.pid))."
exit 0
