$ErrorActionPreference = 'Stop'

$Reproducible = ($env:AGENTGUARD_REPRODUCIBLE -eq '1')
$repo = (Resolve-Path (Join-Path $PSScriptRoot '../..')).Path
$outputDir = Join-Path $repo 'competition/dist'
$staging = Join-Path $outputDir '_staging'
$finalZip = Join-Path $outputDir 'AI智能体测试挑战赛-AgentGuard智测盾.zip'
$tempZip = Join-Path $outputDir ('_submission_' + [guid]::NewGuid().ToString('N') + '.zip')

New-Item -ItemType Directory -Force -Path $outputDir | Out-Null
$resolvedOutput = [IO.Path]::GetFullPath($outputDir)

function Assert-UnderOutput([string]$path) {
  $resolved = [IO.Path]::GetFullPath($path)
  if (-not $resolved.StartsWith($resolvedOutput, [StringComparison]::OrdinalIgnoreCase)) {
    throw "路径不在输出目录内：$resolved"
  }
  return $resolved
}

function Get-StreamSha256([System.IO.Stream]$stream) {
  $sha = [System.Security.Cryptography.SHA256]::Create()
  try {
    return ([BitConverter]::ToString($sha.ComputeHash($stream))).Replace('-', '').ToLowerInvariant()
  } finally {
    $sha.Dispose()
  }
}

$TestKeyPlaceholders = @(
  ('sk-' + '00000000000000000001'),
  ('sk-' + '0000000000000000000001'),
  ('sk-' + 'legacy-should-not-be-used'),
  ('sk-' + 'secret-internal-host')
)

function Get-SecretHitsInText([string]$text, [bool]$allowTestPlaceholders = $false) {
  $hits = @()
  foreach ($match in [regex]::Matches($text, 'sk-[A-Za-z0-9_\-]{20,}')) {
    $value = $match.Value
    if (-not ($allowTestPlaceholders -and ($TestKeyPlaceholders -contains $value))) {
      $hits += 'sk-*'
    }
  }
  $rules = @(
    @{ name = 'jwt'; pattern = 'eyJ[A-Za-z0-9_\-]{20,}\.[A-Za-z0-9_\-]{20,}\.[A-Za-z0-9_\-]{20,}' },
    @{ name = 'private-key'; pattern = '-----BEGIN [A-Z ]*PRIVATE KEY-----' },
    @{ name = 'github-token'; pattern = '(ghp_[A-Za-z0-9]{20,}|github_pat_[A-Za-z0-9_]{20,})' },
    @{ name = 'slack-token'; pattern = 'xox[baprs]-[A-Za-z0-9\-]{10,}' },
    @{ name = 'dify-app-key'; pattern = 'app-[A-Za-z0-9_\-]{24,}' }
  )
  foreach ($rule in $rules) {
    if ($text -match $rule.pattern) { $hits += $rule.name }
  }
  return @($hits | Select-Object -Unique)
}

function Test-OfficeContainsSecret([string]$path) {
  Add-Type -AssemblyName System.IO.Compression.FileSystem -ErrorAction SilentlyContinue
  $office = $null
  try {
    $office = [System.IO.Compression.ZipFile]::OpenRead($path)
    foreach ($entry in $office.Entries) {
      if ($entry.FullName -notmatch '\.(xml|rels)$') { continue }
      # 失败关闭：异常大的 XML 不做静默跳过，要求人工拆包审查后再打包。
      if ($entry.Length -gt 52428800) { throw "Office 内部 XML 超过自动扫描上限：$($entry.FullName)" }
      $stream = $entry.Open()
      try {
        $reader = New-Object System.IO.StreamReader($stream, [System.Text.Encoding]::UTF8)
        try { $entryText = $reader.ReadToEnd() } finally { $reader.Dispose() }
      } finally {
        $stream.Dispose()
      }
      $hits = @(Get-SecretHitsInText -text $entryText -allowTestPlaceholders $false)
      if ($hits.Count -gt 0) { return $true }
    }
  } catch {
    throw "Office 文档扫描失败，拒绝打包：$path — $($_.Exception.Message)"
  } finally {
    if ($office) { $office.Dispose() }
  }
  return $false
}

$stagingResolved = Assert-UnderOutput $staging
if (Test-Path -LiteralPath $stagingResolved) { Remove-Item -LiteralPath $stagingResolved -Recurse -Force }
New-Item -ItemType Directory -Force -Path $stagingResolved | Out-Null

try {
  # 只允许明确的白名单顶层目录/文件进入提交包，避免 .vercel、.npmrc、密钥文件、
  # 历史 ZIP 或其他开发工具文件被黑名单遗漏后带入提交包。
  $allowedDirs = @('.github', 'backend', 'frontend-apple', 'competition', 'docs', 'tools')
  $allowedRootFiles = @(
    '.env.example', '.gitattributes', '.gitignore', 'CONTRIBUTING.md', 'README.md',
    'docker-compose.yml', 'AgentGuard智测盾_传智杯项目.docx', '平台网址.docx', '项目演示视频.mp4'
  )
  $excludeDirs = @(
    '.git', '.venv', 'node_modules', 'dist', '__pycache__', '.pytest_cache',
    '.mypy_cache', '.ruff_cache', '.tmp-audit', '.ai-reviews', 'test-results',
    'playwright-report', '*.egg-info', '.vercel', '.netlify', '.next', '.turbo',
    '.cache', 'coverage', 'htmlcov', '.playwright-mcp', '.idea', '.vscode', '.direnv'
  )
  # .env.* 会连同 .env.example 一起排除，稍后显式补回 .env.example 模板。
  $excludeFiles = @(
    '.env', '.env.*', '*.db', '*.db.*', '*.sqlite', '*.sqlite3',
    '*.sqlite-wal', '*.sqlite-shm', '*.sqlite3-wal', '*.sqlite3-shm',
    '*.db-wal', '*.db-shm', '*.log', '*.pyc', '*.pyo', '*.tsbuildinfo',
    '*.bak', '*.bak-*', '*.orig', '*.tmp', '.npmrc', '.pypirc', '.netrc',
    '*.pem', '*.key', '*.pfx', '*.p12', '*.jks', '*.keystore',
    '*.zip', '*.7z', '*.rar', '*.tar', '*.tgz', '*.gz', '*.bundle',
    '.DS_Store', 'Thumbs.db', '.coverage'
  )

  foreach ($dir in $allowedDirs) {
    $source = Join-Path $repo $dir
    if (-not (Test-Path -LiteralPath $source -PathType Container)) { continue }
    $destination = Join-Path $stagingResolved $dir
    New-Item -ItemType Directory -Force -Path $destination | Out-Null
    $robocopyArgs = @($source, $destination, '/E', '/XD') + $excludeDirs + @('/XF') + $excludeFiles + @('/NFL', '/NDL', '/NJH', '/NJS', '/NP', '/R:1', '/W:1')
    & robocopy @robocopyArgs | Out-Null
    if ($LASTEXITCODE -ge 8) { throw "复制项目目录 $dir 失败（robocopy exit $LASTEXITCODE）" }
  }
  foreach ($file in $allowedRootFiles) {
    $source = Join-Path $repo $file
    if (Test-Path -LiteralPath $source -PathType Leaf) {
      Copy-Item -LiteralPath $source -Destination (Join-Path $stagingResolved $file) -Force
    }
  }

  # 显式保留环境变量模板（仅 .env.example，绝不含 .env）。
  foreach ($templateRel in @('.env.example', 'frontend-apple/.env.example')) {
    $template = Join-Path $repo $templateRel
    if (Test-Path -LiteralPath $template -PathType Leaf) {
      $dest = Join-Path $stagingResolved $templateRel
      New-Item -ItemType Directory -Force -Path (Split-Path -Parent $dest) | Out-Null
      Copy-Item -LiteralPath $template -Destination $dest -Force
    }
  }

  # 防御性复查：相对路径中不允许出现敏感文件、数据库、依赖或本地产物。
  $badNamePatterns = @(
    '^\.env$', '^\.env\.', '\.db$', '\.db\.', '\.sqlite3?$', '\.sqlite-wal$', '\.sqlite-shm$',
    '\.log$', '\.pyc$', '\.tsbuildinfo$', '\.bak($|-)', '\.orig$', '\.tmp$',
    '\.(pem|key|pfx|p12|jks|keystore)$', '\.(zip|7z|rar|tar|tgz|gz|bundle)$'
  )
  $leaks = Get-ChildItem -LiteralPath $stagingResolved -Recurse -Force -File -ErrorAction SilentlyContinue | Where-Object {
    $name = $_.Name
    if ($name -eq '.env.example') { return $false }
    if ($name -in @('.npmrc', '.pypirc', '.netrc')) { return $true }
    foreach ($pattern in $badNamePatterns) {
      if ($name -match $pattern) { return $true }
    }
    $rel = $_.FullName.Substring($stagingResolved.Length).TrimStart('\')
    return ($rel -match '(^|\\)(node_modules|\.venv|\.git|dist|\.tmp-audit|\.ai-reviews|test-results|playwright-report|coverage|\.vercel|\.netlify)(\\|$)' -or $rel -match '\.egg-info(\\|$)')
  }
  if ($leaks) {
    throw ('发现不应打包的文件：' + (($leaks | Select-Object -First 5 -ExpandProperty FullName) -join '; '))
  }

  # 扫描疑似真实凭据（只打印文件名，绝不打印密钥内容）。
  $secretHits = @()
  $textExt = @('.py', '.ts', '.tsx', '.js', '.mjs', '.cjs', '.json', '.yaml', '.yml', '.txt', '.md', '.toml', '.ini', '.cfg', '.ps1', '.sh', '.html', '.css', '.sql', '.csv', '.example')
  $textFiles = Get-ChildItem -LiteralPath $stagingResolved -Recurse -Force -File -ErrorAction SilentlyContinue | Where-Object {
    $textExt -contains $_.Extension.ToLowerInvariant() -or $_.Name -eq '.env.example'
  }
  foreach ($file in $textFiles) {
    $rel = $file.FullName.Substring($stagingResolved.Length).TrimStart('\').Replace('\', '/')
    $text = Get-Content -LiteralPath $file.FullName -Raw -Encoding UTF8 -ErrorAction SilentlyContinue
    if (-not $text) { continue }
    $hits = @(Get-SecretHitsInText -text $text -allowTestPlaceholders ($rel -like 'backend/tests/*'))
    if ($hits.Count -gt 0) {
      $secretHits += ($rel + ' (' + ($hits -join ',') + ')')
    }
  }
  $officeFiles = Get-ChildItem -LiteralPath $stagingResolved -Recurse -Force -File -ErrorAction SilentlyContinue | Where-Object {
    $_.Extension.ToLowerInvariant() -in @('.docx', '.xlsx', '.pptx')
  }
  foreach ($file in $officeFiles) {
    if (Test-OfficeContainsSecret $file.FullName) {
      $secretHits += "$($file.FullName.Substring($stagingResolved.Length).TrimStart('\')) (office)"
    }
  }
  if ($secretHits.Count -gt 0) {
    throw ('发现疑似真实凭据，拒绝打包：' + (($secretHits | Select-Object -Unique) -join '; '))
  }

  # 生成文件清单（路径、字节数、SHA-256）；清单本身不列入自己的哈希。
  $manifestPath = Join-Path $stagingResolved 'submission_manifest.json'
  $manifestFiles = Get-ChildItem -LiteralPath $stagingResolved -Recurse -Force -File -ErrorAction SilentlyContinue |
    Sort-Object { $_.FullName.Substring($stagingResolved.Length).TrimStart('\').Replace('\', '/') }
  $manifestEntries = @()
  $totalBytes = [int64]0
  foreach ($file in $manifestFiles) {
    $rel = $file.FullName.Substring($stagingResolved.Length).TrimStart('\').Replace('\', '/')
    $hash = (Get-FileHash -LiteralPath $file.FullName -Algorithm SHA256).Hash.ToLowerInvariant()
    $manifestEntries += [ordered]@{ path = $rel; bytes = [int64]$file.Length; sha256 = $hash }
    $totalBytes += [int64]$file.Length
  }
  $sourceCommit = $null
  $sourceDirty = $null
  try {
    $sourceCommit = (& git -C $repo rev-parse HEAD 2>$null | Select-Object -First 1).Trim()
    $sourceDirty = [bool](& git -C $repo status --porcelain 2>$null | Select-Object -First 1)
  } catch {
    # The script intentionally also works from a source export without .git.
  }
  if ($Reproducible) {
    if ($env:SOURCE_DATE_EPOCH) {
      $buildTime = [DateTimeOffset]::FromUnixTimeSeconds([int64]$env:SOURCE_DATE_EPOCH).UtcDateTime
    } elseif ($sourceCommit) {
      $buildTime = [DateTimeOffset]::Parse((& git -C $repo show -s --format=%cI $sourceCommit)).UtcDateTime
    } else {
      $buildTime = [DateTime]::SpecifyKind([DateTime]'2000-01-01T00:00:00', [DateTimeKind]::Utc)
    }
  } else {
    $buildTime = (Get-Date).ToUniversalTime()
  }
  if ($buildTime.Year -lt 1980) {
    $buildTime = [DateTime]::SpecifyKind([DateTime]'1980-01-01T00:00:00', [DateTimeKind]::Utc)
  }
  $manifest = [ordered]@{
    schema = 'agentguard-submission-manifest-v1'
    generated_at = $buildTime.ToString('o')
    reproducible = [bool]$Reproducible
    source = 'workspace snapshot (not a git archive)'
    source_commit = $sourceCommit
    source_dirty = $sourceDirty
    file_count = $manifestEntries.Count
    total_bytes = $totalBytes
    notes = @(
      'Historical production evidence is labeled in competition/04_运行证据/README.md.',
      'Current UI screenshots are under frontend-apple/docs/screenshots/current and competition/04_运行证据/当前版本页面截图.',
      'No .env, API key, database, dependency, build output or review output is included.'
    )
    files = $manifestEntries
  }
  $manifestJson = $manifest | ConvertTo-Json -Depth 6
  [IO.File]::WriteAllText($manifestPath, $manifestJson, (New-Object System.Text.UTF8Encoding($false)))

  # 使用 .NET ZipArchive 写入临时 ZIP，统一正斜杠条目路径并包含 dotfiles。
  Add-Type -AssemblyName System.IO.Compression
  Add-Type -AssemblyName System.IO.Compression.FileSystem
  $tempResolved = Assert-UnderOutput $tempZip
  if (Test-Path -LiteralPath $tempResolved) { Remove-Item -LiteralPath $tempResolved -Force }
  $archive = [System.IO.Compression.ZipFile]::Open($tempResolved, [System.IO.Compression.ZipArchiveMode]::Create)
  try {
    $stagingFiles = Get-ChildItem -LiteralPath $stagingResolved -Recurse -Force -File -ErrorAction SilentlyContinue |
      ForEach-Object {
        [pscustomobject]@{
          File = $_
          EntryName = $_.FullName.Substring($stagingResolved.Length).TrimStart('\').Replace('\', '/')
        }
      } |
      Sort-Object EntryName
    foreach ($file in $stagingFiles) {
      $entry = $archive.CreateEntry($file.EntryName, [System.IO.Compression.CompressionLevel]::Optimal)
      if ($Reproducible -and $entry) {
        $entry.LastWriteTime = [DateTimeOffset]::new($buildTime)
      }
      $inputStream = [IO.File]::OpenRead($file.File.FullName)
      try {
        $outputStream = $entry.Open()
        try { $inputStream.CopyTo($outputStream) } finally { $outputStream.Dispose() }
      } finally {
        $inputStream.Dispose()
      }
    }
  } finally {
    $archive.Dispose()
  }
  if (-not (Test-Path -LiteralPath $tempResolved)) { throw '临时 ZIP 未生成' }

  # 先在临时 ZIP 上完成全部自检；通过后才写入正式文件名，避免不合格 ZIP 残留。
  $sizeMb = (Get-Item -LiteralPath $tempResolved).Length / 1MB
  if ($sizeMb -le 0) { throw 'ZIP 为空' }
  if ($sizeMb -gt 200) { throw ('ZIP 超过 200MB：{0:N2}MB' -f $sizeMb) }

  $requiredEntries = @(
    'README.md', '.env.example', 'frontend-apple/.env.example',
    'frontend-apple/package.json', 'frontend-apple/package-lock.json',
    'frontend-apple/playwright.config.ts', 'frontend-apple/scripts/run-tests.mjs',
    'backend/pyproject.toml', 'backend/app/main.py', 'backend/alembic.ini',
    'backend/migrations/env.py', 'backend/migrations/versions/0001_initial.py',
    'backend/migrations/versions/0002_case_ground_truth.py', 'backend/migrations/versions/0003_xiaoan_assistant.py',
    'backend/migrations/versions/0004_async_run_jobs.py',
    'backend/app/services/run_queue.py', 'backend/app/services/run_execution.py', 'backend/scripts/run_worker.py',
    'backend/scripts/verify_persistence.py', '.github/workflows/ci.yml',
    'competition/README.md', 'competition/scripts/package_submission.ps1',
    'competition/03_测试数据与实验/test_cases.json', 'competition/04_运行证据/evidence_manifest.json',
    'competition/04_运行证据/deepseek_v1_v2_contrast.json',
    'competition/04_运行证据/xiaoan_automated_eval_40.json',
    'competition/01_作品介绍文档/AgentGuard_作品说明书.pdf', 'submission_manifest.json'
  )
  $archive = [System.IO.Compression.ZipFile]::OpenRead($tempResolved)
  try {
    $entries = @($archive.Entries)
    $entryNames = @($entries | ForEach-Object { $_.FullName })
    if ($entries.Count -eq 0) { throw 'ZIP 没有任何条目' }
    foreach ($required in $requiredEntries) {
      if ($entryNames -notcontains $required) { throw "ZIP 缺少必要文件：$required" }
    }
    $forbiddenEntries = $entryNames | Where-Object {
      ($_ -match '(^|/)\.env(\.|$)' -and $_ -notmatch '\.env\.example$') -or
      $_ -match '(^|/)(node_modules|\.venv|\.git|dist|\.tmp-audit|\.ai-reviews|test-results|playwright-report|coverage|\.vercel|\.netlify)/' -or
      $_ -match '\.(db|sqlite3?)($|\.)' -or
      $_ -match '\.bak($|-)' -or
      $_ -match '\.(pem|key|pfx|p12|jks|keystore|zip|7z|rar|tar|tgz|gz|bundle)$'
    }
    if ($forbiddenEntries) {
      throw ('ZIP 自检发现禁止条目：' + (($forbiddenEntries | Select-Object -First 5) -join '; '))
    }

    $manifestEntry = $entries | Where-Object { $_.FullName -eq 'submission_manifest.json' } | Select-Object -First 1
    if (-not $manifestEntry) { throw 'ZIP 缺少 submission_manifest.json' }
    $reader = New-Object System.IO.StreamReader($manifestEntry.Open(), [System.Text.Encoding]::UTF8)
    try { $manifestText = $reader.ReadToEnd() } finally { $reader.Dispose() }
    $parsedManifest = $manifestText | ConvertFrom-Json
    if ([int]$parsedManifest.file_count -ne @($parsedManifest.files).Count) { throw 'manifest 文件计数不一致' }
    if ($entries.Count -ne (@($parsedManifest.files).Count + 1)) { throw 'ZIP 条目数量与 manifest 不一致' }
    $entryByName = @{}
    foreach ($entry in $entries) { $entryByName[$entry.FullName] = $entry }
    foreach ($item in $parsedManifest.files) {
      $entry = $entryByName[$item.path]
      if (-not $entry) { throw "manifest 条目不在 ZIP 中：$($item.path)" }
      if ([int64]$entry.Length -ne [int64]$item.bytes) { throw "ZIP 条目大小不一致：$($item.path)" }
      $stream = $entry.Open()
      try { $actualHash = Get-StreamSha256 $stream } finally { $stream.Dispose() }
      if ($actualHash -ne [string]$item.sha256) { throw "ZIP 条目哈希不一致：$($item.path)" }
    }
  } finally {
    $archive.Dispose()
  }

  # 原子发布：临时 ZIP 与正式 ZIP 位于同一目录；File.Replace/Move 不会产生半写入的正式包。
  $tempHash = (Get-FileHash -LiteralPath $tempResolved -Algorithm SHA256).Hash.ToLowerInvariant()
  $finalResolved = Assert-UnderOutput $finalZip
  if (Test-Path -LiteralPath $finalResolved) {
    $backupZip = Join-Path $outputDir ('_previous_' + [guid]::NewGuid().ToString('N') + '.zip')
    [System.IO.File]::Replace($tempResolved, $finalResolved, $backupZip, $true)
    $finalHash = (Get-FileHash -LiteralPath $finalResolved -Algorithm SHA256).Hash.ToLowerInvariant()
    if ($finalHash -ne $tempHash) { throw '发布后的 ZIP 哈希与已自检临时包不一致' }
    if (Test-Path -LiteralPath $backupZip) { Remove-Item -LiteralPath $backupZip -Force }
  } else {
    [System.IO.File]::Move($tempResolved, $finalResolved)
    $finalHash = (Get-FileHash -LiteralPath $finalResolved -Algorithm SHA256).Hash.ToLowerInvariant()
    if ($finalHash -ne $tempHash) { throw '发布后的 ZIP 哈希与已自检临时包不一致' }
  }
  Write-Host ('ZIP: {0}' -f $finalZip)
  Write-Host ('SIZE: {0:N2} MB' -f $sizeMb)
  Write-Host ('ENTRIES: {0}' -f $entryNames.Count)
  Write-Host ('SHA256: {0}' -f $finalHash)
} finally {
  $stagingResolved = [IO.Path]::GetFullPath($staging)
  if ($stagingResolved.StartsWith($resolvedOutput, [StringComparison]::OrdinalIgnoreCase) -and (Test-Path -LiteralPath $stagingResolved)) {
    Remove-Item -LiteralPath $stagingResolved -Recurse -Force
  }
  $tempResolved = [IO.Path]::GetFullPath($tempZip)
  if ($tempResolved.StartsWith($resolvedOutput, [StringComparison]::OrdinalIgnoreCase) -and (Test-Path -LiteralPath $tempResolved)) {
    Remove-Item -LiteralPath $tempResolved -Force
  }
}
