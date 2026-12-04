param(
  [string]$ProjectRoot = (Resolve-Path (Join-Path $PSScriptRoot "..\..")).Path,
  [string]$BackupRoot = "C:\Backups\Analytics",
  [int]$KeepDays = 30,
  [string]$OffsiteCopyPath = ""
)

$ErrorActionPreference = 'Stop'
Set-StrictMode -Version Latest

function Write-Info {
  param([string]$Message)
  Write-Host "[$(Get-Date -Format 'yyyy-MM-dd HH:mm:ss')] $Message"
}

function Read-DotEnvFile {
  param([string]$Path)

  $values = @{}
  if (-not (Test-Path -LiteralPath $Path)) {
    return $values
  }

  foreach ($line in Get-Content -LiteralPath $Path) {
    $trimmed = $line.Trim()
    if ([string]::IsNullOrWhiteSpace($trimmed)) { continue }
    if ($trimmed.StartsWith('#')) { continue }

    $idx = $trimmed.IndexOf('=')
    if ($idx -lt 1) { continue }

    $key = $trimmed.Substring(0, $idx).Trim()
    $value = $trimmed.Substring($idx + 1).Trim()

    if (($value.StartsWith('"') -and $value.EndsWith('"')) -or ($value.StartsWith("'") -and $value.EndsWith("'"))) {
      $value = $value.Substring(1, $value.Length - 2)
    }

    $values[$key] = $value
  }

  return $values
}

function Get-DatabaseUrl {
  param([string]$Root)
  $local = Read-DotEnvFile (Join-Path $Root '.env.local')
  $base = Read-DotEnvFile (Join-Path $Root '.env')
  foreach ($key in @('DIRECT_DATABASE_URL', 'DIRECT_URL', 'DATABASE_URL')) {
    $value = [Environment]::GetEnvironmentVariable($key)
    if (!$value) { $value = $local[$key] }
    if (!$value) { $value = $base[$key] }
    if (!$value) { continue }
    $uri = $null
    if ([Uri]::TryCreate($value, [UriKind]::Absolute, [ref]$uri) -and
        $uri.Scheme -in @('postgres', 'postgresql') -and $uri.Host) {
      return $uri
    }
  }
  throw 'Configure a native PostgreSQL connection in DIRECT_DATABASE_URL.'
}

function New-SafeDirectory {
  param([string]$Path)
  if (-not (Test-Path -LiteralPath $Path)) {
    New-Item -ItemType Directory -Path $Path -Force | Out-Null
  }
}

function Get-PgDumpCommand {
  $cmd = Get-Command pg_dump -ErrorAction SilentlyContinue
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

    $candidate = Get-ChildItem -LiteralPath $root -Recurse -Filter pg_dump.exe -ErrorAction SilentlyContinue |
      Sort-Object FullName -Descending |
      Select-Object -First 1

    if ($candidate) {
      return $candidate.FullName
    }
  }

  return $null
}

Write-Info "Starting backup"
Write-Info "ProjectRoot: $ProjectRoot"
Write-Info "BackupRoot:  $BackupRoot"
Write-Info "KeepDays:    $KeepDays"

New-SafeDirectory -Path $BackupRoot

$timestamp = Get-Date -Format 'yyyy-MM-dd_HH-mm-ss'
$runDir = Join-Path $BackupRoot $timestamp
New-Item -ItemType Directory -Path $runDir -ErrorAction Stop | Out-Null
# The default Windows drive ACL can grant every local user read or modify access.
# Set the new directory's inheritable rules before writing any database data.
$acl = Get-Acl -LiteralPath $runDir
$acl.SetAccessRuleProtection($true, $false)
foreach ($sid in @([Security.Principal.WindowsIdentity]::GetCurrent().User.Value, 'S-1-5-18', 'S-1-5-32-544')) {
  $rule = [Security.AccessControl.FileSystemAccessRule]::new(
    [Security.Principal.SecurityIdentifier]::new($sid), 'FullControl', 'ContainerInherit,ObjectInherit', 'None', 'Allow')
  $acl.AddAccessRule($rule)
}
Set-Acl -LiteralPath $runDir -AclObject $acl

$dbUrl = Get-DatabaseUrl -Root $ProjectRoot
$pgDumpPath = Get-PgDumpCommand
if (-not $pgDumpPath) {
  throw "pg_dump was not found in PATH. Install PostgreSQL client tools and ensure pg_dump is available."
}

$dbDumpPath = Join-Path $runDir 'database.dump'
$plainSqlPath = Join-Path $runDir 'database.sql'

Write-Info "Creating PostgreSQL custom-format backup"
$pgRestore = Join-Path (Split-Path $pgDumpPath) 'pg_restore.exe'
$connection = [UriBuilder]::new($dbUrl)
$oldPassword = $env:PGPASSWORD
$oldSslMode = $env:PGSSLMODE
try {
  if ($connection.Password) { $env:PGPASSWORD = [Uri]::UnescapeDataString($connection.Password) }
  $connection.Password = ''
  $env:PGSSLMODE = 'require'
  & $pgDumpPath --format=custom --no-owner --no-privileges --file $dbDumpPath --dbname $connection.Uri.AbsoluteUri
  if ($LASTEXITCODE -ne 0 -or (Get-Item -LiteralPath $dbDumpPath).Length -le 0) {
    throw 'pg_dump failed. No completed backup was published.'
  }
} finally {
  $env:PGPASSWORD = $oldPassword
  $env:PGSSLMODE = $oldSslMode
}
Write-Info "Reading the complete archive to create the matching plain SQL backup"
& $pgRestore --exit-on-error --no-owner --no-privileges --file $plainSqlPath $dbDumpPath
if ($LASTEXITCODE -ne 0 -or (Get-Item -LiteralPath $plainSqlPath).Length -le 0) {
  throw 'pg_restore could not read the complete archive.'
}

$artifactPaths = @()
$artifactPaths += $dbDumpPath
$artifactPaths += $plainSqlPath

$extraPaths = @(
  (Join-Path $ProjectRoot 'prisma'),
  (Join-Path $ProjectRoot 'public\job-titles.json'),
  (Join-Path $ProjectRoot 'logs\audit.log'),
  (Join-Path $ProjectRoot '.env.local.example')
)

$stagingDir = Join-Path $runDir 'site-artifacts'
New-SafeDirectory -Path $stagingDir

foreach ($extraPath in $extraPaths) {
  if (-not (Test-Path -LiteralPath $extraPath)) {
    continue
  }

  $name = Split-Path -Path $extraPath -Leaf
  $dest = Join-Path $stagingDir $name

  if ((Get-Item -LiteralPath $extraPath).PSIsContainer) {
    Copy-Item -LiteralPath $extraPath -Destination $dest -Recurse -Force
  } else {
    Copy-Item -LiteralPath $extraPath -Destination $dest -Force
  }
}

$siteArchive = Join-Path $runDir 'site-artifacts.zip'
if ((Get-ChildItem -LiteralPath $stagingDir -Force | Measure-Object).Count -gt 0) {
  Write-Info "Compressing site artifacts"
  Compress-Archive -Path (Join-Path $stagingDir '*') -DestinationPath $siteArchive -Force
  Remove-Item -LiteralPath $stagingDir -Recurse -Force
  $artifactPaths += $siteArchive
} else {
  Remove-Item -LiteralPath $stagingDir -Recurse -Force
}

$manifest = [ordered]@{
  createdAt = (Get-Date).ToString('o')
  hostName = $env:COMPUTERNAME
  projectRoot = $ProjectRoot
  backupRoot = $BackupRoot
  keepDays = $KeepDays
  artifacts = @()
}

foreach ($artifact in $artifactPaths) {
  if (-not (Test-Path -LiteralPath $artifact)) {
    continue
  }

  $item = Get-Item -LiteralPath $artifact
  $hash = (Get-FileHash -Algorithm SHA256 -LiteralPath $artifact).Hash

  $manifest.artifacts += [ordered]@{
    file = $item.Name
    bytes = $item.Length
    sha256 = $hash
  }
}

$manifestPath = Join-Path $runDir 'manifest.json'
$manifest | ConvertTo-Json -Depth 6 | Out-File -LiteralPath $manifestPath -Encoding utf8

if (-not [string]::IsNullOrWhiteSpace($OffsiteCopyPath)) {
  New-SafeDirectory -Path $OffsiteCopyPath
  $offsiteTarget = Join-Path $OffsiteCopyPath $timestamp
  Write-Info "Copying backup to offsite path: $offsiteTarget"
  Copy-Item -LiteralPath $runDir -Destination $offsiteTarget -Recurse -Force
}

$cutoff = (Get-Date).AddDays(-1 * [Math]::Abs($KeepDays))
Write-Info "Applying retention policy for backups older than $($cutoff.ToString('yyyy-MM-dd HH:mm:ss'))"

Get-ChildItem -LiteralPath $BackupRoot -Directory |
  Where-Object { $_.LastWriteTime -lt $cutoff -and $_.Name -match '^\d{4}-\d{2}-\d{2}_\d{2}-\d{2}-\d{2}$' -and
    !($_.Attributes -band [IO.FileAttributes]::ReparsePoint) -and
    $_.Parent.FullName -eq (Get-Item -LiteralPath $BackupRoot).FullName -and
    (Test-Path -LiteralPath (Join-Path $_.FullName 'manifest.json') -PathType Leaf) } |
  ForEach-Object {
    Write-Info "Removing old backup: $($_.FullName)"
    Remove-Item -LiteralPath $_.FullName -Recurse -Force
  }

Write-Info "Backup completed successfully"
Write-Info "Output folder: $runDir"
