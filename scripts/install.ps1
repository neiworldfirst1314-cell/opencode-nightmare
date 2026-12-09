# install.ps1 - thin Windows wrapper for scripts/install.mjs (PowerShell 5.1+).
# Usage:
#   powershell -ExecutionPolicy Bypass -File scripts\install.ps1 [--global|--project|--dry-run|--help]

$ErrorActionPreference = 'Stop'

$node = Get-Command node -ErrorAction SilentlyContinue
if (-not $node) {
    [Console]::Error.WriteLine('FATAL: Node.js not found in PATH. Install Node.js 18+ from https://nodejs.org/ and re-run this script.')
    exit 127
}

$installer = Join-Path $PSScriptRoot 'install.mjs'
if (-not (Test-Path -LiteralPath $installer -PathType Leaf)) {
    [Console]::Error.WriteLine("FATAL: installer not found: $installer")
    exit 1
}

& $node.Source $installer @args
exit $LASTEXITCODE
