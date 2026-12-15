# Claude 啟動器（綠色免安裝版）：公司帳號 / 個人帳號分開
# 所有資料都放在本資料夾 data\ 底下；優先使用 runtime\ 裡的可攜版 Node / Claude Code。
Add-Type -AssemblyName System.Windows.Forms
Add-Type -AssemblyName System.Drawing
[System.Windows.Forms.Application]::EnableVisualStyles()

$AppDir     = Split-Path -Parent $MyInvocation.MyCommand.Path
$DataDir    = Join-Path $AppDir 'data'
$TmpDir     = Join-Path $DataDir 'tmp'
$RuntimeDir = Join-Path $AppDir 'runtime'
$PortableClaude = Join-Path $RuntimeDir 'claude\claude.exe'
$PortableNode   = Join-Path $RuntimeDir 'node\node.exe'
$PortableBash   = Join-Path $RuntimeDir 'git\bin\bash.exe'
$PidFile    = Join-Path $DataDir 'server.pid'
$DefaultUpdateSource = 'https://raw.githubusercontent.com/apple5953/claude-work-ui-portable/main'
$ReleaseBase = 'https://storage.googleapis.com/claude-code-dist-86c565f3-f756-42ad-8dfa-d59b1c096819/claude-code-releases'

function Show-Msg($text, $icon = 'Information') {
  # 指定啟動器視窗為擁有者，訊息框才不會躲到瀏覽器後面
  if ($script:form -and $script:form.Visible) { [System.Windows.Forms.MessageBox]::Show($script:form, $text, 'Claude 啟動器', 'OK', $icon) | Out-Null }
  else { [System.Windows.Forms.MessageBox]::Show($text, 'Claude 啟動器', 'OK', $icon) | Out-Null }
}
function Resolve-AppPath([string]$p) {
  # 展開 %變數%，相對路徑以本資料夾為基準
  $p = [Environment]::ExpandEnvironmentVariables($p)
  if (-not [System.IO.Path]::IsPathRooted($p)) { $p = Join-Path $AppDir $p }
  return [System.IO.Path]::GetFullPath($p)
}

# ---------- 讀取設定 ----------
try {
  $cfg = Get-Content -Raw -Encoding UTF8 (Join-Path $AppDir 'config.json') | ConvertFrom-Json
} catch {
  Show-Msg "讀不到 config.json：$($_.Exception.Message)" 'Error'; exit 1
}
$Port = if ($cfg.port) { [int]$cfg.port } else { 8765 }
# 程式更新來源：網址（https://…）或共用資料夾路徑（\\NAS\…）；config.json 沒寫就用預設
$UpdateSource = if ($cfg.updateSource) { [string]$cfg.updateSource } else { $DefaultUpdateSource }
$accs = @($cfg.accounts)
$workAcc     = @($accs | Where-Object { $_.id -eq 'work' })[0];     if (-not $workAcc)     { $workAcc = $accs[0] }
$personalAcc = @($accs | Where-Object { $_.id -eq 'personal' })[0]; if (-not $personalAcc -and $accs.Count -gt 1) { $personalAcc = $accs[1] }
if (-not $workAcc) { Show-Msg 'config.json 裡沒有帳號設定。' 'Error'; exit 1 }

function Get-AccInfo($acc) {
  if (-not $acc) { return $null }
  $wd = if ($acc.workDir) { Resolve-AppPath $acc.workDir } else { Resolve-AppPath ("data\workspace\" + $acc.id) }
  $cd = if ($acc.configDir) { Resolve-AppPath $acc.configDir } else { '' }
  $mc = if ($acc.mcpConfig) { Resolve-AppPath $acc.mcpConfig } else { '' }
  return @{ Name = $acc.name; WorkDir = $wd; ConfigDir = $cd; Restricted = ($acc.restricted -eq $true); McpConfig = $mc }
}
$Work = Get-AccInfo $workAcc
$Personal = Get-AccInfo $personalAcc
foreach ($d in @($DataDir, $TmpDir, (Join-Path $DataDir 'logs'), $Work.WorkDir, $Work.ConfigDir, $Personal.WorkDir, $Personal.ConfigDir)) {
  if ($d -and -not (Test-Path -LiteralPath $d)) { New-Item -ItemType Directory -Path $d -Force | Out-Null }
}

# ---------- 找程式 ----------
function Get-ClaudeExe {
  if (Test-Path -LiteralPath $PortableClaude) { return $PortableClaude }
  $c = Get-Command claude -ErrorAction SilentlyContinue
  if ($c) { return $c.Source }
  return $null
}
function Get-NodeExe {
  if (Test-Path -LiteralPath $PortableNode) { return $PortableNode }
  $c = Get-Command node -ErrorAction SilentlyContinue
  if ($c) { return $c.Source }
  return $null
}
function Test-Claude {
  if (Get-ClaudeExe) { return $true }
  Show-Msg "還沒有 Claude Code。`n請先按啟動器上的「下載／更新 Claude Code」。" 'Warning'
  return $false
}

# 設定給 Claude Code 用的環境變數（登入資料、暫存都導到本資料夾）
function Set-ClaudeEnv($info) {
  if ($info.ConfigDir) { $env:CLAUDE_CONFIG_DIR = $info.ConfigDir } else { Remove-Item Env:CLAUDE_CONFIG_DIR -ErrorAction SilentlyContinue }
  $env:TEMP = $TmpDir; $env:TMP = $TmpDir
  if (Test-Path -LiteralPath $PortableClaude) { $env:DISABLE_AUTOUPDATER = '1' }
  if (Test-Path -LiteralPath $PortableBash) { $env:CLAUDE_CODE_GIT_BASH_PATH = $PortableBash }
  $extra = @((Join-Path $RuntimeDir 'claude'), (Join-Path $RuntimeDir 'node')) | Where-Object { Test-Path -LiteralPath $_ }
  if ($extra) { $env:PATH = (($extra -join ';') + ';' + $env:PATH) }
}

# ---------- 開終端機（登入用，會開一個看得到的視窗讓你輸入） ----------
function Open-ClaudeTerminal($info, [string]$title) {
  if (-not (Test-Claude)) { return }
  $exe = (Get-ClaudeExe) -replace "'", "''"
  $saved = @{ CFG = $env:CLAUDE_CONFIG_DIR; TEMP = $env:TEMP; TMP = $env:TMP; PATH = $env:PATH; AU = $env:DISABLE_AUTOUPDATER; GB = $env:CLAUDE_CODE_GIT_BASH_PATH }
  Set-ClaudeEnv $info
  # 和聊天介面一樣的帳號限制：受限模式、只載入指定的 MCP 連接
  $extra = ''
  if ($info.Restricted) { $extra += ' --restricted' }
  if ($info.McpConfig -and (Test-Path -LiteralPath $info.McpConfig)) { $extra += " --mcp-config '" + ($info.McpConfig -replace "'", "''") + "' --strict-mcp-config" }
  elseif ($info.Restricted) { $extra += ' --strict-mcp-config' }
  $cmd = "`$Host.UI.RawUI.WindowTitle = '$title'; & '$exe'$extra"
  Start-Process powershell -WorkingDirectory $info.WorkDir -ArgumentList @('-NoProfile', '-NoExit', '-Command', $cmd)
  # 還原，避免影響之後開的視窗
  $env:CLAUDE_CONFIG_DIR = $saved.CFG; $env:TEMP = $saved.TEMP; $env:TMP = $saved.TMP; $env:PATH = $saved.PATH
  $env:DISABLE_AUTOUPDATER = $saved.AU; $env:CLAUDE_CODE_GIT_BASH_PATH = $saved.GB
}

# ---------- 聊天介面（背景執行，不跳黑色視窗） ----------
$PortFile = Join-Path $DataDir 'port.txt'
# 實際連接埠由伺服器寫在 data\port.txt（設定的連接埠被系統保留時會自動換一個）
function Get-Port {
  if (Test-Path -LiteralPath $PortFile) {
    $n = 0; if ([int]::TryParse((Get-Content -Raw $PortFile).Trim(), [ref]$n) -and $n -gt 0) { return $n }
  }
  return $Port
}
function Test-Server {
  try {
    $r = Invoke-WebRequest -UseBasicParsing -TimeoutSec 1 "http://127.0.0.1:$(Get-Port)/health"
    return $r.StatusCode -eq 200
  } catch { return $false }
}
function Get-ServerProcess {
  if (-not (Test-Path -LiteralPath $PidFile)) { return $null }
  $id = 0; [void][int]::TryParse((Get-Content -Raw $PidFile).Trim(), [ref]$id)
  $p = Get-Process -Id $id -ErrorAction SilentlyContinue
  if ($p -and $p.ProcessName -eq 'node') { return $p }
  return $null
}
function Start-Chat {
  $node = Get-NodeExe
  if (-not $node) { Show-Msg "找不到 Node.js（本資料夾的 runtime\node 也沒有）。請重新解壓縮完整的 zip。" 'Warning'; return }
  if (-not (Test-Claude)) { return }
  $status.Text = '正在啟動聊天介面…'; $form.Refresh()
  if (-not (Test-Server)) {
    Start-Process -FilePath $node -ArgumentList @("`"$(Join-Path $AppDir 'server.js')`"") -WorkingDirectory $AppDir -WindowStyle Hidden
    $ok = $false
    for ($i = 0; $i -lt 80; $i++) { Start-Sleep -Milliseconds 250; if (Test-Server) { $ok = $true; break } }
    if (-not $ok) {
      $status.Text = ''
      Show-Msg "聊天介面沒有啟動成功。`n請改用 Start-Chat.bat 開啟，畫面上會顯示錯誤原因；`n或看 data\logs\server.log。" 'Error'; return
    }
  }
  $token = (Get-Content -Raw (Join-Path $DataDir 'token.txt')).Trim()
  Start-Process "http://127.0.0.1:$(Get-Port)/#t=$token"
  $status.Text = '聊天介面已在瀏覽器開啟（在背景執行，要停止請按「停止聊天介面」）'
}
function Stop-Chat([bool]$quiet = $false) {
  $p = Get-ServerProcess
  if ($p) {
    Start-Process taskkill -ArgumentList @('/PID', $p.Id, '/T', '/F') -WindowStyle Hidden -Wait
    Remove-Item -LiteralPath $PidFile, $PortFile -ErrorAction SilentlyContinue
    if (-not $quiet) { $status.Text = '聊天介面已停止。' }
  } elseif (-not $quiet) { $status.Text = '聊天介面沒有在執行。' }
}

# ---------- 下載／更新可攜版 Claude Code（官方發佈點，核對 SHA256） ----------
function Update-PortableClaude {
  [Net.ServicePointManager]::SecurityProtocol = [Net.ServicePointManager]::SecurityProtocol -bor [Net.SecurityProtocolType]::Tls12
  $plat = if ($env:PROCESSOR_ARCHITECTURE -eq 'ARM64') { 'win32-arm64' } else { 'win32-x64' }
  try {
    $status.Text = '查詢最新版本…'; $form.Refresh()
    $ver = (Invoke-WebRequest -UseBasicParsing -TimeoutSec 20 "$ReleaseBase/latest").Content.Trim()
    if ($ver -notmatch '^[0-9][0-9A-Za-z.\-]*$') { throw "版本號格式不對：$ver" }
    $manifest = (Invoke-WebRequest -UseBasicParsing -TimeoutSec 20 "$ReleaseBase/$ver/manifest.json").Content | ConvertFrom-Json
    $want = $manifest.platforms.$plat.checksum
    if (-not $want) { throw "發佈清單裡沒有 $plat" }
    if (Test-Path -LiteralPath $PortableClaude) {
      $have = (Get-FileHash -Algorithm SHA256 -LiteralPath $PortableClaude).Hash
      if ($have -ieq $want) { $status.Text = "Claude Code 已是最新版 $ver"; return }
    }
    $dir = Split-Path $PortableClaude
    New-Item -ItemType Directory -Path $dir -Force | Out-Null
    $tmp = Join-Path $dir 'claude.exe.download'
    $wc = New-Object System.Net.WebClient
    $task = $wc.DownloadFileTaskAsync("$ReleaseBase/$ver/$plat/claude.exe", $tmp)
    $total = [double]$manifest.platforms.$plat.size
    while (-not $task.IsCompleted) {
      Start-Sleep -Milliseconds 300
      $done = if (Test-Path -LiteralPath $tmp) { (Get-Item -LiteralPath $tmp).Length } else { 0 }
      $pct = if ($total -gt 0) { [int](100 * $done / $total) } else { 0 }
      $status.Text = "下載 Claude Code $ver … $pct%"
      [System.Windows.Forms.Application]::DoEvents()
    }
    if ($task.IsFaulted) { throw $task.Exception.InnerException }
    $status.Text = '核對檔案…'; $form.Refresh()
    $got = (Get-FileHash -Algorithm SHA256 -LiteralPath $tmp).Hash
    if ($got -ine $want) { Remove-Item -LiteralPath $tmp -Force; throw '下載的檔案核對不符，已刪除，請稍後再試。' }
    Stop-Chat $true   # 聊天介面在跑時檔案會被占用
    Move-Item -LiteralPath $tmp -Destination $PortableClaude -Force
    $status.Text = "Claude Code $ver 已放在本資料夾（runtime\claude）"
    Show-Msg "Claude Code $ver 下載完成。"
  } catch {
    $status.Text = ''
    Show-Msg "下載失敗：$($_.Exception.Message)`n`n如果公司網路擋住下載，請洽 IT 開放 storage.googleapis.com。" 'Error'
  }
}

# ---------- 程式更新（只換程式檔，不動 config.json、data、runtime） ----------
$LocalVersionFile = Join-Path $AppDir 'version.json'
function Get-LocalVersion {
  try { return (Get-Content -Raw -Encoding UTF8 $LocalVersionFile | ConvertFrom-Json) } catch { return $null }
}
function Get-UpdateText([string]$rel, [int]$timeout = 10) {
  $src = $UpdateSource.TrimEnd('/', '\')
  if ($src -match '^https?://') {
    [Net.ServicePointManager]::SecurityProtocol = [Net.ServicePointManager]::SecurityProtocol -bor [Net.SecurityProtocolType]::Tls12
    $u = "$src/$rel" + '?t=' + [DateTime]::UtcNow.Ticks   # 避免拿到快取
    $wc = New-Object System.Net.WebClient; $wc.Encoding = [Text.Encoding]::UTF8
    return $wc.DownloadString($u)
  }
  return [IO.File]::ReadAllText((Join-Path $src $rel), [Text.Encoding]::UTF8)
}
function Get-UpdateFile([string]$rel, [string]$dest) {
  $src = $UpdateSource.TrimEnd('/', '\')
  if ($src -match '^https?://') {
    $wc = New-Object System.Net.WebClient
    $enc = (($rel -split '/') | ForEach-Object { [Uri]::EscapeDataString($_) }) -join '/'
    $wc.DownloadFile("$src/$enc" + '?t=' + [DateTime]::UtcNow.Ticks, $dest)
  } else { Copy-Item -LiteralPath (Join-Path $src $rel) -Destination $dest -Force }
}
function Get-RemoteVersion {
  try { return (Get-UpdateText 'version.json' | ConvertFrom-Json) } catch { return $null }
}
function Test-NewerVersion($remote, $local) {
  if (-not $remote -or -not $remote.version) { return $false }
  if (-not $local -or -not $local.version) { return $true }
  try { return ([version]$remote.version -gt [version]$local.version) } catch { return $remote.version -ne $local.version }
}
# 允許被更新的檔案：只限本資料夾的程式檔，不可含 ..，不可碰設定與資料
function Test-UpdatablePath([string]$rel) {
  if ($rel -match '\.\.' -or $rel -match '^[\\/]' -or $rel -match ':') { return $false }
  if ($rel -match '^(data|runtime|tools)[\\/]' -or $rel -ieq 'config.json' -or $rel -ieq 'version.json') { return $false }
  return $rel -match '^[\w\-./\u4e00-\u9fff]+$'
}
function Update-App {
  $status.Text = '檢查新版本…'; $form.Refresh()
  $remote = Get-RemoteVersion
  if (-not $remote) { $status.Text = ''; Show-Msg "連不到更新來源：`n$UpdateSource" 'Warning'; return }
  $local = Get-LocalVersion
  if (-not (Test-NewerVersion $remote $local)) { $status.Text = "已是最新版 v$($remote.version)"; return }
  $notes = if ($remote.notes) { "`n`n更新內容：`n$($remote.notes)" } else { '' }
  $ans = [System.Windows.Forms.MessageBox]::Show($form, "有新版 v$($remote.version)（目前 v$($local.version)）。$notes`n`n要現在更新嗎？聊天介面會先停止，你的帳號和對話不會受影響。", 'Claude 啟動器', 'YesNo', 'Question')
  if ($ans -ne 'Yes') { return }
  $stage = Join-Path $TmpDir ('update-' + [DateTime]::Now.ToString('yyyyMMddHHmmss'))
  New-Item -ItemType Directory -Path $stage -Force | Out-Null
  $changed = @()
  try {
    foreach ($prop in $remote.files.PSObject.Properties) {
      $rel = $prop.Name; $want = [string]$prop.Value
      if (-not (Test-UpdatablePath $rel)) { throw "更新清單裡有不允許的檔案：$rel" }
      $target = Join-Path $AppDir ($rel -replace '/', '\')
      if ((Test-Path -LiteralPath $target) -and ((Get-FileHash -Algorithm SHA256 -LiteralPath $target).Hash -ieq $want)) { continue }
      $status.Text = "下載 $rel …"; $form.Refresh()
      $tmp = Join-Path $stage ($rel -replace '[\\/]', '__')
      Get-UpdateFile $rel $tmp
      if ((Get-FileHash -Algorithm SHA256 -LiteralPath $tmp).Hash -ine $want) { throw "$rel 核對不符，可能還在上傳中，請稍後再試。" }
      $changed += ,@($rel, $tmp, $target)
    }
    Stop-Chat $true
    foreach ($c in $changed) {
      $dir = Split-Path $c[2]; if (-not (Test-Path -LiteralPath $dir)) { New-Item -ItemType Directory -Path $dir -Force | Out-Null }
      Copy-Item -LiteralPath $c[1] -Destination $c[2] -Force
    }
    ($remote | ConvertTo-Json -Depth 5) | Set-Content -Encoding UTF8 $LocalVersionFile
  } catch {
    $status.Text = ''; Show-Msg "更新失敗，原本的程式沒有被改動：`n$($_.Exception.Message)" 'Error'; return
  } finally { Remove-Item -LiteralPath $stage -Recurse -Force -ErrorAction SilentlyContinue }
  $status.Text = "已更新到 v$($remote.version)"
  if ($changed | Where-Object { $_[0] -ieq 'launcher.ps1' }) {
    Show-Msg "已更新到 v$($remote.version)。啟動器會自動重新開啟。"
    Start-Process powershell -ArgumentList @('-NoProfile', '-WindowStyle', 'Hidden', '-ExecutionPolicy', 'Bypass', '-File', "`"$(Join-Path $AppDir 'launcher.ps1')`"") -WindowStyle Hidden
    $form.Close()
  } else { Show-Msg "已更新到 v$($remote.version)。再按「開啟 AI 聊天介面」就是新版。" }
}

# ---------- 桌面捷徑 ----------
function New-DesktopShortcut {
  $desktop = [Environment]::GetFolderPath('Desktop')
  $ws = New-Object -ComObject WScript.Shell
  $lnk = $ws.CreateShortcut((Join-Path $desktop 'Claude 啟動器.lnk'))
  $lnk.TargetPath = (Get-Command powershell).Source
  $lnk.Arguments = "-NoProfile -WindowStyle Hidden -ExecutionPolicy Bypass -File `"$(Join-Path $AppDir 'launcher.ps1')`""
  $lnk.WorkingDirectory = $AppDir
  $lnk.IconLocation = "$env:SystemRoot\System32\shell32.dll,13"
  $lnk.Save()
  Show-Msg '已在桌面建立「Claude 啟動器」捷徑。'
}

# ---------- 視窗 ----------
$form = New-Object System.Windows.Forms.Form
$form.Text = 'Claude 啟動器（綠色版）'
$form.Size = New-Object System.Drawing.Size(440, 800)
$form.StartPosition = 'CenterScreen'
$form.FormBorderStyle = 'FixedSingle'
$form.MaximizeBox = $false
$form.Font = New-Object System.Drawing.Font('Microsoft JhengHei UI', 10)
$form.BackColor = [System.Drawing.Color]::FromArgb(247, 247, 245)

$y = 16
function Add-Label($text, $bold = $false, $color = $null) {
  $l = New-Object System.Windows.Forms.Label
  $l.Text = $text; $l.AutoSize = $false
  $l.Location = New-Object System.Drawing.Point(20, $script:y)
  $l.Size = New-Object System.Drawing.Size(390, 24)
  if ($bold) { $l.Font = New-Object System.Drawing.Font('Microsoft JhengHei UI', 11, [System.Drawing.FontStyle]::Bold) }
  if ($color) { $l.ForeColor = $color }
  $form.Controls.Add($l); $script:y += 26
  return $l
}
function Add-Button($text, $action, $primary = $false) {
  $b = New-Object System.Windows.Forms.Button
  $b.Text = $text
  $b.Location = New-Object System.Drawing.Point(20, $script:y)
  $b.Size = New-Object System.Drawing.Size(390, 40)
  $b.FlatStyle = 'Flat'
  if ($primary) {
    $b.BackColor = [System.Drawing.Color]::FromArgb(47, 111, 94); $b.ForeColor = [System.Drawing.Color]::White
    $b.FlatAppearance.BorderSize = 0
  } else { $b.BackColor = [System.Drawing.Color]::White }
  $b.Add_Click($action)
  $form.Controls.Add($b); $script:y += 48
}

$gray = [System.Drawing.Color]::FromArgb(107, 106, 102)
Add-Button '開啟 AI 聊天介面（可切換公司／個人）' { Start-Chat } $true
Add-Button '重新啟動聊天介面' {
  $status.Text = '重新啟動中…'; $form.Refresh()
  Stop-Chat $true
  for ($i = 0; $i -lt 20 -and (Test-Server); $i++) { Start-Sleep -Milliseconds 250 }
  Start-Chat
}
Add-Button '停止聊天介面' { Stop-Chat }
$y += 4
Add-Label "$($Work.Name)帳號" $true | Out-Null
Add-Button '開啟公司 Claude Code（終端機）' { Open-ClaudeTerminal $Work '公司 Claude' }
Add-Button '登入 / 切換公司帳號' {
  Show-Msg "接下來會開一個終端機。`n請在裡面輸入 /login，選擇用 Claude 帳號登入，`n然後用公司信箱完成驗證。`n`n登入一次即可，之後不用再登入。"
  Open-ClaudeTerminal $Work '公司 Claude'
}
Add-Button '開啟公司工作資料夾' { Start-Process explorer.exe -ArgumentList "`"$($Work.WorkDir)`"" }
if ($Personal) {
  $y += 6
  Add-Label "$($Personal.Name)帳號" $true | Out-Null
  Add-Button '開啟個人 Claude Code（終端機）' { Open-ClaudeTerminal $Personal '個人 Claude' }
  Add-Button '登入個人帳號' {
    Show-Msg "接下來會開一個終端機。`n請輸入 /login 完成個人帳號登入（登入一次即可）。"
    Open-ClaudeTerminal $Personal '個人 Claude'
  }
}
$y += 6
Add-Label '維護' $true | Out-Null
Add-Button '檢查／更新本程式' { Update-App }
Add-Button '下載／更新 Claude Code（放在本資料夾）' { Update-PortableClaude }
$status = Add-Label '' $false $gray
$status.Size = New-Object System.Drawing.Size(390, 40)
$y += 16
$link = New-Object System.Windows.Forms.LinkLabel
$link.Text = '在桌面建立捷徑'
$link.AutoSize = $true
$link.Location = New-Object System.Drawing.Point(20, $y)
$link.Add_LinkClicked({ New-DesktopShortcut })
$form.Controls.Add($link)

$form.Add_Shown({
  $form.Activate()
  $lv = Get-LocalVersion
  $form.Text = 'Claude 啟動器（綠色版' + $(if ($lv) { ' v' + $lv.version } else { '' }) + '）'
  if (-not (Get-ClaudeExe)) { $status.Text = '第一次使用：請先按「下載／更新 Claude Code」。' }
  elseif ((Get-ClaudeExe) -ne $PortableClaude) { $status.Text = '目前使用電腦上已安裝的 Claude Code。' }
  # 開啟時順便看有沒有新版（連不到就安靜略過）
  $form.Refresh()
  $rv = Get-RemoteVersion
  if (Test-NewerVersion $rv $lv) { $status.Text = "有新版 v$($rv.version)，請按「檢查／更新本程式」。" }
})
[void]$form.ShowDialog()
