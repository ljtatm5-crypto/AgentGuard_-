$ErrorActionPreference = 'Stop'
Push-Location (Join-Path $PSScriptRoot '..')
node scripts/run-tests.mjs api
exit $LASTEXITCODE
