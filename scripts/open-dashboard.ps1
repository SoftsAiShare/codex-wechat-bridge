param([string]$NodePath = 'node.exe')
$ErrorActionPreference = 'Stop'
try {
    $projectRoot = Split-Path -Parent $PSScriptRoot
    & $NodePath (Join-Path $projectRoot 'src\open-dashboard.mjs')
    if ($LASTEXITCODE -ne 0) { throw '管理服务启动失败，请检查 Node.js 与项目目录。' }
} catch {
    Add-Type -AssemblyName PresentationFramework
    [void][System.Windows.MessageBox]::Show($_.Exception.Message, '微信桥接管理页面')
    exit 1
}
