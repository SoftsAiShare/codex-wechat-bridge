$ErrorActionPreference = 'Stop'
$projectRoot = Split-Path -Parent $PSScriptRoot
Push-Location -LiteralPath $projectRoot
try {
    $npmCommand = if ($IsWindows) { 'npm.cmd' } else { 'npm' }
    & $npmCommand run check:release
    if ($LASTEXITCODE -ne 0) { throw 'Release checks failed' }
    $entriesJson = & node --input-type=module -e 'import {sourceEntries} from "./scripts/check-release.mjs"; console.log(JSON.stringify(sourceEntries));'
    if ($LASTEXITCODE -ne 0) { throw 'Cannot read source allowlist' }
    $entries = $entriesJson | ConvertFrom-Json
    $version = (Get-Content -Raw -LiteralPath 'package.json' | ConvertFrom-Json).version
    if ($version -notmatch '^\d+\.\d+\.\d+$') { throw 'Unsupported release version' }
    $zipPath = Join-Path $projectRoot "dist/codex-wechat-bridge-$version-source.zip"
    if (Test-Path -LiteralPath $zipPath) { throw 'Archive already exists; move it aside before building again' }
    # Use explicit entries, including dotfiles; never archive the entire working directory.
    Add-Type -AssemblyName System.IO.Compression
    $archive = [IO.Compression.ZipFile]::Open($zipPath, [IO.Compression.ZipArchiveMode]::Create)
    try {
        foreach ($entry in $entries) {
            $item = Get-Item -Force -LiteralPath $entry
            $files = if ($item.PSIsContainer) { Get-ChildItem -LiteralPath $item.FullName -File -Recurse -Force } else { @($item) }
            foreach ($file in $files) {
                if ($file.Attributes -band [IO.FileAttributes]::ReparsePoint) { throw 'Symlinks are not allowed in release archives' }
                $relative = [IO.Path]::GetRelativePath($projectRoot, $file.FullName).Replace('\', '/')
                $name = "codex-wechat-bridge/$relative"
                [void][IO.Compression.ZipFileExtensions]::CreateEntryFromFile($archive, $file.FullName, $name)
            }
        }
    } finally { $archive.Dispose() }
    Get-FileHash -Algorithm SHA256 -LiteralPath $zipPath
} finally { Pop-Location }
