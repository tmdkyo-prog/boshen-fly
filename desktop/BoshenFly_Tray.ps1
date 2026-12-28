<#
.SYNOPSIS
  BoshenFly v5.0 — Windows System Tray Resident Background Daemon
  Keeps monitoring HKJC live matches & 24/7 Cloud Expert even when the browser/app window is closed.
  Double-click tray icon to re-open BoshenFly in frameless Desktop App mode.
#>
param(
  [string]$AppUrl = "https://tmdkyo-prog.github.io/boshen-fly/",
  [int]$IntervalMinutes = 5,
  [switch]$NoOpenOnStart
)

$ErrorActionPreference = "SilentlyContinue"
[Net.ServicePointManager]::SecurityProtocol = [Net.SecurityProtocolType]::Tls12

Add-Type -AssemblyName System.Windows.Forms
Add-Type -AssemblyName System.Drawing

# Prevent duplicate tray instances using a named Mutex
$createdNew = $false
$mutex = New-Object System.Threading.Mutex($true, "Global\BoshenFly_Tray_Daemon_v5", [ref]$createdNew)
if (-not $createdNew) {
  # Already running in tray — just open the dashboard window and exit
  Start-Process $AppUrl
  exit 0
}

$script:IntervalMins = [Math]::Max(2, $IntervalMinutes)
$script:LastMetaAt = ""
$script:LastExpertBetId = ""
$script:LastSettledCount = -1
$script:LastLiveCount = -1

function Open-BoshenAppWindow {
  $edgePaths = @(
    "$env:ProgramFiles(x86)\Microsoft\Edge\Application\msedge.exe",
    "$env:ProgramFiles\Microsoft\Edge\Application\msedge.exe"
  )
  $chromePaths = @(
    "$env:ProgramFiles\Google\Chrome\Application\chrome.exe",
    "$env:ProgramFiles(x86)\Google\Chrome\Application\chrome.exe",
    "$env:LocalAppData\Google\Chrome\Application\chrome.exe"
  )
  foreach ($p in ($edgePaths + $chromePaths)) {
    if (Test-Path $p) {
      Start-Process -FilePath $p -ArgumentList "--app=$AppUrl"
      return
    }
  }
  Start-Process $AppUrl
}

function Show-TrayToast([string]$Title, [string]$Body, [string]$IconType = "Info") {
  $tipIcon = [System.Windows.Forms.ToolTipIcon]::Info
  if ($IconType -eq "Warning") { $tipIcon = [System.Windows.Forms.ToolTipIcon]::Warning }
  $script:NotifyIcon.BalloonTipTitle = $Title
  $script:NotifyIcon.BalloonTipText = $Body
  $script:NotifyIcon.BalloonTipIcon = $tipIcon
  $script:NotifyIcon.ShowBalloonTip(7000)
}

function Invoke-BackgroundCheck([bool]$Manual = $false) {
  try {
    $bust = [DateTimeOffset]::UtcNow.ToUnixTimeSeconds()
    $metaUrl = ($AppUrl.TrimEnd('/') + "/data/meta.json?t=$bust")
    $expUrl  = ($AppUrl.TrimEnd('/') + "/data/expert_ledger.json?t=$bust")

    $meta = Invoke-RestMethod -Uri $metaUrl -TimeoutSec 12
    $exp  = Invoke-RestMethod -Uri $expUrl  -TimeoutSec 12

    $liveCnt = if ($meta.live_count) { [int]$meta.live_count } else { 0 }
    $totalM  = if ($meta.total_matches) { [int]$meta.total_matches } else { 0 }
    $updLbl  = if ($meta.updated_label) { [string]$meta.updated_label } else { (Get-Date -Format "HH:mm") }

    $bets = @($exp.bets)
    $pendingCnt = ($bets | Where-Object { $_.status -eq "PENDING" }).Count
    $settledBets = @($bets | Where-Object { $_.status -eq "SETTLED" })
    $settledCnt = $settledBets.Count
    $pendingStake = 0.0
    foreach ($pb in ($bets | Where-Object { $_.status -eq "PENDING" })) { $pendingStake += [double]$pb.stake }
    $equity = [Math]::Round([double]$exp.cash + $pendingStake, 0)
    $topBetId = if ($bets.Count -gt 0) { [string]$bets[0].betId } else { "" }

    $tip = "波神帶你飛 v5.0`n$totalM 場 ($liveCnt 走地) | 專家 `$$equity"
    if ($tip.Length -gt 63) { $tip = $tip.Substring(0, 63) }
    $script:NotifyIcon.Text = $tip
    $script:StatusItem.Text = "狀態：$totalM 場 ($liveCnt 走地) · 專家 `$$equity ($pendingCnt 進行中) · $updLbl"

    # Trigger alerts on meaningful changes
    if ($script:LastSettledCount -ge 0 -and $settledCnt -gt $script:LastSettledCount) {
      $diff = $settledCnt - $script:LastSettledCount
      $latestS = $settledBets[0]
      $pnl = [double]$latestS.profit
      $sign = if ($pnl -ge 0) { "+" } else { "" }
      Show-TrayToast "波神專家自動結算 ($diff 注)" "$($latestS.home) vs $($latestS.away) -> $($latestS.resultLabel) ($sign`$$pnl) | 專家資產 HK`$$equity"
    }
    elseif ($script:LastExpertBetId -ne "" -and $topBetId -ne "" -and $topBetId -ne $script:LastExpertBetId) {
      $nb = $bets[0]
      $desc = if ($nb.betType -eq "PARLAY") { "多串 $($nb.formulaLabel) 注碼 `$$($nb.stake)" } else { "$($nb.home) vs $($nb.away) $($nb.sel) @ $($nb.odds) (`$$($nb.stake))" }
      Show-TrayToast "波神專家新落注！" $desc
    }
    elseif ($Manual) {
      Show-TrayToast "波神後台同步完成 ($updLbl)" "共 $totalM 場賽事（$liveCnt 場走地）· 專家總資產 HK`$$equity（$pendingCnt 注進行中）"
    }

    $script:LastMetaAt = [string]$meta.updated_at_hkt
    $script:LastExpertBetId = $topBetId
    $script:LastSettledCount = $settledCnt
    $script:LastLiveCount = $liveCnt
  }
  catch {
    if ($Manual) {
      Show-TrayToast "波神後台同步提示" "暫時未能連線雲端數據，稍後會自動重試。" "Warning"
    }
  }
}

# Build crisp custom emerald/navy icon in memory (no external .ico required)
$bmp = New-Object System.Drawing.Bitmap(32, 32)
$g = [System.Drawing.Graphics]::FromImage($bmp)
$g.SmoothingMode = [System.Drawing.Drawing2D.SmoothingMode]::AntiAlias
$bgBrush = New-Object System.Drawing.SolidBrush([System.Drawing.Color]::FromArgb(255, 15, 23, 42))
$ringPen = New-Object System.Drawing.Pen([System.Drawing.Color]::FromArgb(255, 34, 197, 94), 3)
$txtBrush = New-Object System.Drawing.SolidBrush([System.Drawing.Color]::FromArgb(255, 56, 189, 248))
$g.FillEllipse($bgBrush, 1, 1, 30, 30)
$g.DrawEllipse($ringPen, 2, 2, 28, 28)
$font = New-Object System.Drawing.Font("Segoe UI", 14, [System.Drawing.FontStyle]::Bold)
$g.DrawString("B", $font, $txtBrush, 7, 4)
$g.Dispose()
$trayIcon = [System.Drawing.Icon]::FromHandle($bmp.GetHicon())

$script:NotifyIcon = New-Object System.Windows.Forms.NotifyIcon
$script:NotifyIcon.Icon = $trayIcon
$script:NotifyIcon.Text = "波神帶你飛 v5.0 · 背景常駐監控中"
$script:NotifyIcon.Visible = $true

# Context menu
$menu = New-Object System.Windows.Forms.ContextMenuStrip

$script:StatusItem = New-Object System.Windows.Forms.ToolStripMenuItem("狀態：初始化連線中...")
$script:StatusItem.Enabled = $false
[void]$menu.Items.Add($script:StatusItem)
[void]$menu.Items.Add((New-Object System.Windows.Forms.ToolStripSeparator))

$openItem = New-Object System.Windows.Forms.ToolStripMenuItem("打開波神儀錶盤 (獨立桌面視窗)")
$openItem.Add_Click({ Open-BoshenAppWindow })
[void]$menu.Items.Add($openItem)

$checkItem = New-Object System.Windows.Forms.ToolStripMenuItem("立即後台檢查最新賠率 & 專家戰報")
$checkItem.Add_Click({ Invoke-BackgroundCheck -Manual $true })
[void]$menu.Items.Add($checkItem)

# Polling frequency submenu
$freqMenu = New-Object System.Windows.Forms.ToolStripMenuItem("背景檢查頻率 (每 $script:IntervalMins 分鐘)")
foreach ($mins in @(3, 5, 10, 30)) {
  $mi = New-Object System.Windows.Forms.ToolStripMenuItem("每 $mins 分鐘")
  $mi.Tag = $mins
  $mi.Checked = ($mins -eq $script:IntervalMins)
  $mi.Add_Click({
    param($sender, $e)
    $m = [int]$sender.Tag
    $script:IntervalMins = $m
    $script:Timer.Interval = $m * 60000
    foreach ($sub in $freqMenu.DropDownItems) { $sub.Checked = ([int]$sub.Tag -eq $m) }
    $freqMenu.Text = "背景檢查頻率 (每 $m 分鐘)"
    Show-TrayToast "已調整後台監控頻率" "現在每 $m 分鐘於系統托盤靜默同步一次。"
  })
  [void]$freqMenu.DropDownItems.Add($mi)
}
[void]$menu.Items.Add($freqMenu)

# Windows Startup toggle
$startupDir = [Environment]::GetFolderPath("Startup")
$shortcutPath = Join-Path $startupDir "BoshenFly_Tray.lnk"
$batPath = Join-Path (Split-Path -Parent $MyInvocation.MyCommand.Path) "啟動波神後台常駐.bat"

$autoStartItem = New-Object System.Windows.Forms.ToolStripMenuItem("開機自動後台啟動")
$autoStartItem.Checked = (Test-Path $shortcutPath)
$autoStartItem.Add_Click({
  if (Test-Path $shortcutPath) {
    Remove-Item $shortcutPath -Force
    $autoStartItem.Checked = $false
    Show-TrayToast "已取消開機自動啟動" "你可隨時由右鍵選單重新開啟。"
  } else {
    $ws = New-Object -ComObject WScript.Shell
    $sc = $ws.CreateShortcut($shortcutPath)
    $sc.TargetPath = "powershell.exe"
    $sc.Arguments = "-NoProfile -ExecutionPolicy Bypass -WindowStyle Hidden -File `"$($MyInvocation.MyCommand.Path)`" -NoOpenOnStart"
    $sc.WorkingDirectory = (Split-Path -Parent $MyInvocation.MyCommand.Path)
    $sc.WindowStyle = 7
    $sc.Save()
    $autoStartItem.Checked = $true
    Show-TrayToast "已啟用開機自動後台啟動" "下次開機將自動縮到右下角托盤運行，毋須開瀏覽器。"
  }
})
[void]$menu.Items.Add($autoStartItem)

[void]$menu.Items.Add((New-Object System.Windows.Forms.ToolStripSeparator))

$exitItem = New-Object System.Windows.Forms.ToolStripMenuItem("結束後台常駐")
$exitItem.Add_Click({
  $script:Timer.Stop()
  $script:NotifyIcon.Visible = $false
  $script:NotifyIcon.Dispose()
  [System.Windows.Forms.Application]::Exit()
})
[void]$menu.Items.Add($exitItem)

$script:NotifyIcon.ContextMenuStrip = $menu
$script:NotifyIcon.Add_DoubleClick({ Open-BoshenAppWindow })
$script:NotifyIcon.Add_BalloonTipClicked({ Open-BoshenAppWindow })

# Periodic Timer
$script:Timer = New-Object System.Windows.Forms.Timer
$script:Timer.Interval = $script:IntervalMins * 60000
$script:Timer.Add_Tick({ Invoke-BackgroundCheck -Manual $false })
$script:Timer.Start()

# Initial check & open standalone app window
# Start lightweight localhost-only (127.0.0.1:18923) CORS bridge for Grok (xAI) API
$proxyRunspace = [runspacefactory]::CreateRunspace()
$proxyRunspace.Open()
$proxyPs = [powershell]::Create()
$proxyPs.Runspace = $proxyRunspace
[void]$proxyPs.AddScript({
  [Net.ServicePointManager]::SecurityProtocol = [Net.SecurityProtocolType]::Tls12
  $listener = New-Object System.Net.HttpListener
  $listener.Prefixes.Add("http://127.0.0.1:18923/")
  try { $listener.Start() } catch { return }
  while ($listener.IsListening) {
    try {
      $ctx = $listener.GetContext()
      $req = $ctx.Request
      $resp = $ctx.Response
      $resp.Headers.Add("Access-Control-Allow-Origin", "*")
      $resp.Headers.Add("Access-Control-Allow-Headers", "Authorization, Content-Type")
      $resp.Headers.Add("Access-Control-Allow-Methods", "GET, POST, OPTIONS")
      if ($req.HttpMethod -eq "OPTIONS") {
        $resp.StatusCode = 204
        $resp.Close()
        continue
      }
      $path = $req.Url.AbsolutePath
      if ($path -eq "/health") {
        $buf = [Text.Encoding]::UTF8.GetBytes('{"ok":true,"proxy":"boshen-tray-v5.1"}')
        $resp.ContentType = "application/json; charset=utf-8"
        $resp.StatusCode = 200
        $resp.OutputStream.Write($buf, 0, $buf.Length)
        $resp.Close()
        continue
      }
      if (-not $path.StartsWith("/xai/")) {
        $resp.StatusCode = 404
        $resp.Close()
        continue
      }
      $targetUrl = "https://api.x.ai/" + $path.Substring(5) + $req.Url.Query
      $hreq = [System.Net.HttpWebRequest]::Create($targetUrl)
      $hreq.Method = $req.HttpMethod
      $hreq.Timeout = 45000
      $authHdr = $req.Headers["Authorization"]
      if ($authHdr) { $hreq.Headers["Authorization"] = $authHdr }
      if ($req.HttpMethod -eq "POST") {
        $hreq.ContentType = "application/json; charset=utf-8"
        $sr = New-Object System.IO.StreamReader($req.InputStream, [Text.Encoding]::UTF8)
        $bodyText = $sr.ReadToEnd()
        $sr.Close()
        $bodyBytes = [Text.Encoding]::UTF8.GetBytes($bodyText)
        $hreq.ContentLength = $bodyBytes.Length
        $rs = $hreq.GetRequestStream()
        $rs.Write($bodyBytes, 0, $bodyBytes.Length)
        $rs.Close()
      }
      $statusCode = 200
      $outText = ""
      try {
        $hresp = $hreq.GetResponse()
        $statusCode = [int]$hresp.StatusCode
        $rsr = New-Object System.IO.StreamReader($hresp.GetResponseStream(), [Text.Encoding]::UTF8)
        $outText = $rsr.ReadToEnd()
        $rsr.Close()
        $hresp.Close()
      } catch [System.Net.WebException] {
        if ($_.Exception.Response) {
          $er = $_.Exception.Response
          $statusCode = [int]$er.StatusCode
          $esr = New-Object System.IO.StreamReader($er.GetResponseStream(), [Text.Encoding]::UTF8)
          $outText = $esr.ReadToEnd()
          $esr.Close()
        } else {
          $statusCode = 502
          $outText = '{"error":"Proxy upstream network error"}'
        }
      }
      $outBytes = [Text.Encoding]::UTF8.GetBytes($outText)
      $resp.ContentType = "application/json; charset=utf-8"
      $resp.StatusCode = $statusCode
      $resp.OutputStream.Write($outBytes, 0, $outBytes.Length)
      $resp.Close()
    } catch { }
  }
})
$null = $proxyPs.BeginInvoke()

Invoke-BackgroundCheck -Manual $false
if (-not $NoOpenOnStart) {
  Open-BoshenAppWindow
}
Show-TrayToast "波神帶你飛 v5.1 已啟動後台常駐" "已開啟右下角系統托盤監控及本機 Grok 無CORS轉發通道 (127.0.0.1:18923)！雙擊圖示隨時重開視窗。"

[System.Windows.Forms.Application]::Run()
try { $proxyPs.Stop(); $proxyPs.Dispose(); $proxyRunspace.Close() } catch {}
$mutex.ReleaseMutex() | Out-Null
