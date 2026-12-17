#Requires -Version 7.0
param([string]$Compiler = $env:ISCC_PATH)
$ErrorActionPreference = 'Stop'
$root = (Resolve-Path (Join-Path $PSScriptRoot '..\..')).Path
$dist = Join-Path $root 'dist'
$version = (Get-Content -Raw -LiteralPath (Join-Path $root 'package.json') | ConvertFrom-Json).version
if ($version -notmatch '^\d+\.\d+\.\d+$') { throw 'Invalid release version' }
if (!$Compiler) { $Compiler = Join-Path $dist 'build-tools\node_modules\innosetup-compiler\bin\ISCC.exe' }
if (!(Test-Path -LiteralPath $Compiler)) { throw 'Set ISCC_PATH to the full path to the Inno Setup 6 compiler.' }
$Compiler = (Resolve-Path -LiteralPath $Compiler).Path
$node = (Get-Command node.exe -CommandType Application | Select-Object -First 1).Source
if ((& $node -p 'process.arch') -ne 'x64') { throw 'Use Windows x64 Node.js.' }
$signature = Get-AuthenticodeSignature -FilePath $node
if ($signature.Status -ne 'Valid' -or $signature.SignerCertificate.Subject -notmatch 'OpenJS Foundation') { throw 'Expected a signed official Node.js executable' }

# A fresh staging directory prevents accidental inclusion of logs, account data and old artifacts.
$build = Join-Path $dist ("build-" + [guid]::NewGuid().ToString('N'))
$stage = Join-Path $build 'app'
New-Item -ItemType Directory -Path "$stage\runtime","$stage\src","$stage\web" | Out-Null
foreach ($entry in 'package.json','package-lock.json','.npmrc','LICENSE','THIRD_PARTY_NOTICES.md') {
    Copy-Item -LiteralPath (Join-Path $root $entry) -Destination $stage
}
Get-ChildItem -LiteralPath "$root\src" -File -Filter '*.mjs' | Copy-Item -Destination "$stage\src"
Copy-Item -LiteralPath "$root\src\command-embeddings.json" -Destination "$stage\src"
foreach ($file in 'index.html','app.js','i18n.js','app.css') { Copy-Item -LiteralPath "$root\web\$file" -Destination "$stage\web" }
Copy-Item -LiteralPath $node -Destination "$stage\runtime\node.exe"
Copy-Item -LiteralPath (Join-Path (Split-Path -Parent $node) 'LICENSE') -Destination "$stage\runtime\LICENSE.txt"
Push-Location -LiteralPath $stage
try {
    & npm.cmd ci --omit=dev --ignore-scripts --no-audit --no-fund --no-bin-links --prefer-offline
    if ($LASTEXITCODE) { throw 'Failed to install locked production dependencies.' }
    & "$stage\runtime\node.exe" -e "require('qrcode').toBuffer('release-test').then(png => {if (png.length < 100) process.exit(1)})"
    if ($LASTEXITCODE) { throw 'QR self-test failed.' }
    & "$stage\runtime\node.exe" "$root\scripts\verify-desktop.mjs"
    if ($LASTEXITCODE) { throw 'Staged bridge or dashboard failed to load.' }
} finally { Pop-Location }
& $node "$root\scripts\icons.mjs" win32 $stage
if ($LASTEXITCODE) { throw 'Application icon generation failed.' }
$icon = Join-Path $stage 'bridge.ico'
$assembly = Join-Path $build 'Version.cs'
Set-Content -LiteralPath $assembly -Value ('[assembly: System.Reflection.AssemblyVersion("' + $version + '.0")]')
& "$env:WINDIR\Microsoft.NET\Framework64\v4.0.30319\csc.exe" /nologo /target:winexe /platform:x64 /optimize+ /codepage:65001 "/win32icon:$icon" "/out:$stage\CodexWeChatBridge.exe" "$PSScriptRoot\Launcher.cs" $assembly
if ($LASTEXITCODE) { throw 'Launcher compilation failed.' }
& "$env:WINDIR\Microsoft.NET\Framework64\v4.0.30319\csc.exe" /nologo /target:winexe /platform:x64 /optimize+ /codepage:65001 "/win32icon:$icon" /r:System.Web.Extensions.dll "/out:$stage\CodexWeChatTray.exe" "$PSScriptRoot\Tray.cs" $assembly
if ($LASTEXITCODE) { throw 'Tray compilation failed.' }
& $Compiler /Qp "/DAppVersion=$version" "/DStage=$stage" "/DDestination=$dist" "/DAppIcon=$icon" "$PSScriptRoot\Setup.iss"
if ($LASTEXITCODE) { throw 'Installer compilation failed.' }
$name = "CodexWeChatBridge-$version-windows-x64-setup.exe"
$hash = (Get-FileHash -Algorithm SHA256 -LiteralPath (Join-Path $dist $name)).Hash.ToLowerInvariant()
Set-Content -Encoding ascii -LiteralPath "$dist\SHA256SUMS.txt" -Value "$hash  $name"
Write-Output "$hash  $name"
