$ErrorActionPreference = 'Stop'
Set-Location -LiteralPath $PSScriptRoot
& node (Join-Path $PSScriptRoot 'src\cli.mjs') login --start
exit $LASTEXITCODE
