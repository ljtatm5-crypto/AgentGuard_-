$ErrorActionPreference = 'Stop'
Push-Location (Join-Path $PSScriptRoot '..')
node scripts/run-tests.mjs screenshots
exit $LASTEXITCODE
