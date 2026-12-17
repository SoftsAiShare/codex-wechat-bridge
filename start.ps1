$ErrorActionPreference = 'Stop'
Set-Location -LiteralPath $PSScriptRoot
& node (Join-Path $PSScriptRoot 'src\cli.mjs') start
exit $LASTEXITCODE
