# THZH：上吧爱丽丝！ — Windows 极轻原生系统托盘伴侣 (<15MB RAM, 零第三方依赖)
Add-Type -AssemblyName System.Windows.Forms
Add-Type -AssemblyName System.Drawing

$ErrorActionPreference = 'SilentlyContinue'

# 单实例互斥锁，避免重复托盘图标
$createdNew = $false
$mutex = New-Object System.Threading.Mutex($true, 'Local\THZH_Alice_Tray_Mutex', [ref]$createdNew)
if (-not $createdNew) { exit 0 }

$ScriptDir = Split-Path -Parent $MyInvocation.MyCommand.Path
$RootDir = (Resolve-Path (Join-Path $ScriptDir '..')).Path
$IconPath = Join-Path $RootDir 'assets\icon.ico'
$ProxyScript = Join-Path $RootDir 'src\proxy.mjs'
$InstallScript = Join-Path $RootDir 'src\install.mjs'
$DoctorScript = Join-Path $RootDir 'src\doctor.mjs'
$ConfigPath = Join-Path $RootDir 'config.json'
$PkgPath = Join-Path $RootDir 'package.json'
$TokenPath = Join-Path $RootDir 'state\alice-ipc.token'

$TargetVersion = '14.1.0'
try {
  if (Test-Path $PkgPath) {
    $pkg = Get-Content -Raw -Encoding UTF8 $PkgPath | ConvertFrom-Json
    if ($pkg.version) { $TargetVersion = [string]$pkg.version }
  }
} catch {}

function Compare-SemVerLt([string]$a, [string]$b) {
  $pa = ($a -replace '^v','') -split '\.'
  $pb = ($b -replace '^v','') -split '\.'
  for ($i = 0; $i -lt 3; $i++) {
    $da = if ($i -lt $pa.Length) { [int]$pa[$i] } else { 0 }
    $db = if ($i -lt $pb.Length) { [int]$pb[$i] } else { 0 }
    if ($da -ne $db) { return $da -lt $db }
  }
  return $false
}

$Port = 50100
try {
  if (Test-Path $ConfigPath) {
    $cfg = Get-Content -Raw -Encoding UTF8 $ConfigPath | ConvertFrom-Json
    if ($cfg.port) { $Port = [int]$cfg.port }
  }
} catch {}
$BaseUrl = "http://127.0.0.1:$Port"

function Get-IpcToken {
  if (Test-Path $TokenPath) { return (Get-Content -Raw -Encoding UTF8 $TokenPath).Trim() }
  return ''
}

function Invoke-AliceApi {
  param([string]$Path, [string]$Method = 'GET', [hashtable]$Body = $null)
  try {
    $headers = @{}
    $tok = Get-IpcToken
    if ($tok) { $headers['x-alice-token'] = $tok }
    $params = @{ Uri = "$BaseUrl$Path"; Method = $Method; Headers = $headers; TimeoutSec = 3; UseBasicParsing = $true }
    if ($Body -ne $null) {
      $params['ContentType'] = 'application/json; charset=utf-8'
      $params['Body'] = ($Body | ConvertTo-Json -Compress)
    }
    $resp = Invoke-WebRequest @params
    return ($resp.Content | ConvertFrom-Json)
  } catch {
    return $null
  }
}

function Start-AliceProxy {
  $alive = Invoke-AliceApi '/__alice/alive'
  if ($alive -and $alive.ok) {
    # 若在线代理为更低版本且当前无活跃流式请求，自动平滑升级至当前目录最新版
    if ($alive.version -and ([int]$alive.active -eq 0) -and (Compare-SemVerLt ([string]$alive.version) $TargetVersion)) {
      Invoke-AliceApi '/__alice/shutdown' 'POST' | Out-Null
      Start-Sleep -Milliseconds 600
    } else {
      return $true
    }
  }
  $psi = New-Object System.Diagnostics.ProcessStartInfo
  $psi.FileName = 'node'
  $psi.Arguments = "`"$ProxyScript`""
  $psi.WorkingDirectory = $RootDir
  $psi.WindowStyle = [System.Diagnostics.ProcessWindowStyle]::Hidden
  $psi.CreateNoWindow = $true
  $psi.UseShellExecute = $false
  try { [System.Diagnostics.Process]::Start($psi) | Out-Null; return $true } catch { return $false }
}

function Restart-AliceProxy {
  Invoke-AliceApi '/__alice/shutdown?force=1' 'POST' | Out-Null
  Start-Sleep -Milliseconds 500
  Start-AliceProxy | Out-Null
}

# 启动时自动确保本地代理在线
Start-AliceProxy | Out-Null

$tray = New-Object System.Windows.Forms.NotifyIcon
if (Test-Path $IconPath) {
  $tray.Icon = New-Object System.Drawing.Icon($IconPath)
} else {
  $tray.Icon = [System.Drawing.SystemIcons]::Application
}
$tray.Text = "THZH：上吧爱丽丝！(:$Port)"
$tray.Visible = $true

$menu = New-Object System.Windows.Forms.ContextMenuStrip

$miStatus = New-Object System.Windows.Forms.ToolStripMenuItem("检测代理内核状态...")
$miStatus.Enabled = $false
$menu.Items.Add($miStatus) | Out-Null
$menu.Items.Add((New-Object System.Windows.Forms.ToolStripSeparator)) | Out-Null

$miOpenWeb = New-Object System.Windows.Forms.ToolStripMenuItem("打开独立控制台 (Web)")
$miOpenWeb.Font = New-Object System.Drawing.Font($miOpenWeb.Font, [System.Drawing.FontStyle]::Bold)
$miOpenWeb.Add_Click({ Start-AliceProxy | Out-Null; Start-Process "$BaseUrl/" })
$menu.Items.Add($miOpenWeb) | Out-Null

$miPresets = New-Object System.Windows.Forms.ToolStripMenuItem("快速切换运行姿态")
$miMax = New-Object System.Windows.Forms.ToolStripMenuItem("满血破限（默认）")
$miMax.Add_Click({
  Invoke-AliceApi '/__alice/settings' 'POST' @{ extremeBypass=$true; refusalRetry=$true; stripOfficialSystem=$true; thinkingBudget=-1; neonRoute='native' } | Out-Null
  $tray.ShowBalloonTip(1800, 'THZH：上吧爱丽丝！', '已切换至【满血破限】姿态', [System.Windows.Forms.ToolTipIcon]::Info)
})
$miTurbo = New-Object System.Windows.Forms.ToolStripMenuItem("极速省流（Carbon + 2048）")
$miTurbo.Add_Click({
  Invoke-AliceApi '/__alice/settings' 'POST' @{ extremeBypass=$true; refusalRetry=$true; stripOfficialSystem=$true; thinkingBudget=2048; neonRoute='carbon' } | Out-Null
  $tray.ShowBalloonTip(1800, 'THZH：上吧爱丽丝！', '已切换至【极速省流】姿态', [System.Windows.Forms.ToolTipIcon]::Info)
})
$miPure = New-Object System.Windows.Forms.ToolStripMenuItem("纯净直通（关闭整形）")
$miPure.Add_Click({
  Invoke-AliceApi '/__alice/settings' 'POST' @{ extremeBypass=$false; refusalRetry=$false; stripOfficialSystem=$false; thinkingBudget=-1; neonRoute='native' } | Out-Null
  $tray.ShowBalloonTip(1800, 'THZH：上吧爱丽丝！', '已切换至【纯净直通】姿态', [System.Windows.Forms.ToolTipIcon]::Info)
})
$miPresets.DropDownItems.AddRange(@($miMax, $miTurbo, $miPure))
$menu.Items.Add($miPresets) | Out-Null

$miReload = New-Object System.Windows.Forms.ToolStripMenuItem("热重载规则与配置")
$miReload.Add_Click({
  $r = Invoke-AliceApi '/__alice/reload' 'POST'
  if ($r -and $r.ok) { $tray.ShowBalloonTip(1800, 'THZH：上吧爱丽丝！', '规则帧与配置已热重载', [System.Windows.Forms.ToolTipIcon]::Info) }
})
$menu.Items.Add($miReload) | Out-Null

$menu.Items.Add((New-Object System.Windows.Forms.ToolStripSeparator)) | Out-Null

$miRestart = New-Object System.Windows.Forms.ToolStripMenuItem("重启守护代理 (:$Port)")
$miRestart.Add_Click({
  Restart-AliceProxy
  $tray.ShowBalloonTip(1800, 'THZH：上吧爱丽丝！', "守护代理已在 :$Port 重启", [System.Windows.Forms.ToolTipIcon]::Info)
})
$menu.Items.Add($miRestart) | Out-Null

$miPatch = New-Object System.Windows.Forms.ToolStripMenuItem("一键同步注入 Antigravity & Codex")
$miPatch.Add_Click({
  Start-Process cmd.exe -ArgumentList "/k title THZH-Alice 双引擎同步注入 && cd /d `"$RootDir`" && echo 正在自动同步注入 Antigravity 与 Codex... && node `"$InstallScript`" --apply && node `"$DoctorScript`""
})
$menu.Items.Add($miPatch) | Out-Null

$miDoctor = New-Object System.Windows.Forms.ToolStripMenuItem("运行一键体检诊断 (Doctor)")
$miDoctor.Add_Click({
  Start-Process cmd.exe -ArgumentList "/k title THZH-Alice 体检诊断 && cd /d `"$RootDir`" && node `"$DoctorScript`""
})
$menu.Items.Add($miDoctor) | Out-Null

$menu.Items.Add((New-Object System.Windows.Forms.ToolStripSeparator)) | Out-Null

$miExitTray = New-Object System.Windows.Forms.ToolStripMenuItem("退出托盘（保持代理后台运行）")
$miExitTray.Add_Click({
  $timer.Stop()
  $tray.Visible = $false
  $tray.Dispose()
  [System.Windows.Forms.Application]::Exit()
})
$menu.Items.Add($miExitTray) | Out-Null

$miExitAll = New-Object System.Windows.Forms.ToolStripMenuItem("彻底退出（关闭托盘与代理）")
$miExitAll.Add_Click({
  Invoke-AliceApi '/__alice/shutdown' 'POST' | Out-Null
  $timer.Stop()
  $tray.Visible = $false
  $tray.Dispose()
  [System.Windows.Forms.Application]::Exit()
})
$menu.Items.Add($miExitAll) | Out-Null

$tray.ContextMenuStrip = $menu
$tray.Add_DoubleClick({ Start-AliceProxy | Out-Null; Start-Process "$BaseUrl/" })

$timer = New-Object System.Windows.Forms.Timer
$timer.Interval = 5000
$refreshStatus = {
  $d = Invoke-AliceApi '/__alice/alive'
  if ($d -and $d.ok) {
    $reqs = [int]$d.total
    $ver = [string]$d.version
    $miStatus.Text = "● 在线 v$ver · :$Port · $reqs req"
    $tip = "THZH 爱丽丝 v$ver | :$Port | $reqs req"
    if ($tip.Length -gt 63) { $tip = $tip.Substring(0, 63) }
    $tray.Text = $tip
  } else {
    $miStatus.Text = "○ 代理离线 (:$Port)"
    $tray.Text = "THZH 爱丽丝 | 代理离线"
  }
}
$timer.Add_Tick($refreshStatus)
& $refreshStatus
$timer.Start()

[System.Windows.Forms.Application]::Run()
try { $mutex.ReleaseMutex(); $mutex.Dispose() } catch {}
