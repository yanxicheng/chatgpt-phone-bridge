[CmdletBinding()]
param()

$ErrorActionPreference = 'Stop'
$node = Get-Command node.exe -CommandType Application -ErrorAction SilentlyContinue | Select-Object -First 1
if (-not $node) { throw 'Node.js was not found on PATH.' }

$project = Split-Path -Parent $PSScriptRoot
$entry = Join-Path $project 'pc-bridge\src\index.js'
Push-Location $project
try {
    & $node.Source $entry
    if ($LASTEXITCODE -ne 0) { throw "PC bridge exited with code $LASTEXITCODE." }
} finally {
    Pop-Location
}
