param([string]$NodePath = 'node.exe', [switch]$Quiet)
$ErrorActionPreference = 'Stop'
if ($env:OS -ne 'Windows_NT') { throw 'Desktop shortcut installer requires Windows' }
$projectRoot = Split-Path -Parent $PSScriptRoot
$desktopPath = [Environment]::GetFolderPath('Desktop')
if (!(Test-Path -LiteralPath $desktopPath)) { throw 'Desktop directory does not exist' }
$shortcutPath = Join-Path $desktopPath '微信桥接管理.lnk'
if (Test-Path -LiteralPath $shortcutPath) {
    $existing = (New-Object -ComObject WScript.Shell).CreateShortcut($shortcutPath)
    if ($existing.Arguments -notmatch '(?i)Codex-?WeChat-?Bridge.*open-dashboard\.ps1') {
        throw 'A shortcut with this name already exists and belongs to another application'
    }
}
$shell = New-Object -ComObject WScript.Shell
$shortcut = $shell.CreateShortcut($shortcutPath)
$shortcut.TargetPath = Join-Path $env:SystemRoot 'System32\WindowsPowerShell\v1.0\powershell.exe'
$launcherPath = Join-Path $PSScriptRoot 'open-dashboard.ps1'
$shortcut.Arguments = '-NoLogo -NoProfile -NonInteractive -ExecutionPolicy Bypass -WindowStyle Hidden -File "' + $launcherPath + '" -NodePath "' + $NodePath + '"'
$shortcut.WorkingDirectory = $projectRoot
$shortcut.WindowStyle = 7
$shortcut.Description = '启动本机管理服务并打开网页；无需先打开 Codex；不自动启动微信收发。'
$icon = Join-Path $projectRoot 'bridge.ico'
if (!(Test-Path -LiteralPath $icon)) {
    $outputDir = Join-Path $projectRoot 'dist'
    & $NodePath (Join-Path $PSScriptRoot 'icons.mjs') win32 $outputDir
    if ($LASTEXITCODE) { throw 'Could not create the desktop icon.' }
    $icon = Join-Path $outputDir 'bridge.ico'
}
$shortcut.IconLocation = "$icon,0"
$shortcut.Save()
if (!$Quiet) { Write-Output $shortcutPath }
