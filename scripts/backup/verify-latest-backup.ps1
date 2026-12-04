param(
  [string]$BackupRoot = "C:\Backups\Analytics"
)

$ErrorActionPreference = 'Stop'
Set-StrictMode -Version Latest

function Write-Info {
  param([string]$Message)
  Write-Host "[$(Get-Date -Format 'yyyy-MM-dd HH:mm:ss')] $Message"
}

function Get-PgRestoreCommand {
  $cmd = Get-Command pg_restore -ErrorAction SilentlyContinue
  if ($cmd) {
    return $cmd.Source
  }

  $commonRoots = @(
    'C:\Program Files\PostgreSQL',
    'C:\Program Files (x86)\PostgreSQL'
  )

  foreach ($root in $commonRoots) {
    if (-not (Test-Path -LiteralPath $root)) {
      continue
    }

    $candidate = Get-ChildItem -LiteralPath $root -Recurse -Filter pg_restore.exe -ErrorAction SilentlyContinue |
      Sort-Object FullName -Descending |
      Select-Object -First 1

    if ($candidate) {
      return $candidate.FullName
    }
  }

  return $null
}

if (-not (Test-Path -LiteralPath $BackupRoot)) {
  throw "Backup root does not exist: $BackupRoot"
}

$candidateRuns = Get-ChildItem -LiteralPath $BackupRoot -Directory |
  Where-Object { $_.Name -match '^\d{4}-\d{2}-\d{2}_\d{2}-\d{2}-\d{2}$' }

$latest = $candidateRuns |
  Sort-Object Name -Descending |
  Select-Object -First 1

if (-not $latest) {
  throw "No valid backup runs found under: $BackupRoot"
}

$runDir = $latest.FullName
$manifestPath = Join-Path $runDir 'manifest.json'
if (-not (Test-Path -LiteralPath $manifestPath)) {
  throw "Manifest not found: $manifestPath"
}

Write-Info "Verifying backup run: $runDir"

try {
  $manifest = Get-Content -LiteralPath $manifestPath -Raw | ConvertFrom-Json
} catch {
  throw @"
Failed to parse manifest.json at: $manifestPath

If you are passing JSON values manually, this usually means an unescaped Windows path.
Use either:
  - Escaped backslashes: C:\\Users\\ToddGilmore\\...
  - Forward slashes:      C:/Users/ToddGilmore/...

Original parser error: $($_.Exception.Message)
"@
}

foreach ($name in @('database.dump', 'database.sql')) {
  if (@($manifest.artifacts | Where-Object { $_.file -eq $name -and $_.bytes -gt 0 }).Count -ne 1) {
    throw "Backup manifest requires a nonempty $name"
  }
}
foreach ($artifact in $manifest.artifacts) {
  if ([IO.Path]::GetFileName($artifact.file) -ne $artifact.file) { throw 'Invalid artifact name' }
  $artifactPath = Join-Path $runDir $artifact.file
  if (-not (Test-Path -LiteralPath $artifactPath)) {
    throw "Missing artifact: $($artifact.file)"
  }

  $hash = (Get-FileHash -Algorithm SHA256 -LiteralPath $artifactPath).Hash
  if ($hash -ne $artifact.sha256 -or (Get-Item -LiteralPath $artifactPath).Length -ne $artifact.bytes) {
    throw "Hash mismatch for $($artifact.file)"
  }

  Write-Info "OK: $($artifact.file) ($($artifact.bytes) bytes)"
}

$dumpPath = Join-Path $runDir 'database.dump'
if (Test-Path -LiteralPath $dumpPath) {
  $pgRestorePath = Get-PgRestoreCommand
  if ($pgRestorePath) {
    Write-Info "Reading every archive entry with pg_restore"
    & $pgRestorePath --exit-on-error --file NUL $dumpPath
    if ($LASTEXITCODE -ne 0) { throw 'pg_restore archive verification failed.' }
    Write-Info "OK: database.dump passed pg_restore validation"
  } else {
    throw 'pg_restore is required to verify the database archive.'
  }
}

Write-Info "Backup verification completed successfully"
