$ErrorActionPreference = 'Stop'
$repo = (Resolve-Path (Join-Path $PSScriptRoot '../..')).Path

Push-Location (Join-Path $repo 'backend')
try {
  uv sync --all-groups
  if ($LASTEXITCODE -ne 0) { throw "uv sync failed (exit $LASTEXITCODE)" }
  uv run pytest
  if ($LASTEXITCODE -ne 0) { throw "backend pytest failed (exit $LASTEXITCODE)" }
} finally { Pop-Location }

$node = (Get-Command node -ErrorAction SilentlyContinue)
if (-not $node) { throw 'node was not found in PATH' }

& $node.Source (Join-Path $repo 'competition/scripts/validate_dataset.mjs')
if ($LASTEXITCODE -ne 0) { throw "dataset validation failed (exit $LASTEXITCODE)" }

Push-Location (Join-Path $repo 'frontend-apple')
try {
  foreach ($script in @('typecheck', 'lint', 'build', 'check:mock', 'check:trace', 'test:smoke', 'test:api')) {
    Write-Host "==> npm run $script"
    npm run $script
    if ($LASTEXITCODE -ne 0) { throw "npm run $script failed (exit $LASTEXITCODE)" }
  }
} finally { Pop-Location }

Write-Host 'All local checks completed.'
