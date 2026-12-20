$ErrorActionPreference = 'Stop'
Push-Location (Join-Path $PSScriptRoot '..')
node scripts/run-tests.mjs smoke
exit $LASTEXITCODE
