# 發版前執行（PowerShell）：powershell -ExecutionPolicy Bypass -File tools\make_version.ps1 1.2.0 "更新內容"
# 重新計算程式檔的 SHA256，寫入 version.json。啟動器的「檢查／更新本程式」依這個檔案更新。
param([Parameter(Mandatory)][string]$Version, [string]$Notes = '')
$root = Split-Path -Parent $PSScriptRoot
$files = @('Launcher.bat', 'Start-Chat.bat', 'launcher.ps1', 'server.js', 'public/index.html', '使用說明.md')
$hash = [ordered]@{}
foreach ($f in $files) { $hash[$f] = (Get-FileHash -Algorithm SHA256 -LiteralPath (Join-Path $root $f)).Hash.ToUpper() }
$data = [ordered]@{ version = $Version; date = (Get-Date -Format 'yyyy-MM-dd'); notes = $Notes; files = $hash }
$json = $data | ConvertTo-Json -Depth 5
[IO.File]::WriteAllText((Join-Path $root 'version.json'), $json + "`n", (New-Object Text.UTF8Encoding $false))
$json
