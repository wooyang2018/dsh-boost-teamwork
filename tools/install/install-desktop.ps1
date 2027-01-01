param(
  [string]$Profile = 'desktop',
  [string]$Tarball = (Join-Path $env:USERPROFILE '.dsh\boost-teamwork-dist\dsh-boost-teamwork-0.1.1.tgz'),
  [string]$DshCli = $env:DSH_CLI,
  [string]$DshHome = (Join-Path $env:USERPROFILE '.dsh')
)

# Install the packed dsh-boost-teamwork tarball into a DSH profile using DSH's own
# `dsh plugin` commands. Run this only AFTER DSH Desktop has fully exited:
# Windows pnpm cannot replace package directories that a running DSH holds open
# (skill-filesystem watchers), and pnpm may leave a stale link junction behind
# when switching a plugin from link: to a tarball.

$ErrorActionPreference = 'Stop'
$pkg = 'dsh-boost-teamwork'

$running = Get-CimInstance Win32_Process -Filter "Name='DeepSeek Harness.exe'" -ErrorAction SilentlyContinue
if ($running) {
  Write-Host 'DSH Desktop is still running (DeepSeek Harness.exe). Quit DSH completely, then run this script again.' -ForegroundColor Yellow
  exit 2
}
if ([string]::IsNullOrWhiteSpace($DshCli)) {
  $onPath = Get-Command dsh -ErrorAction SilentlyContinue
  if ($onPath) { $DshCli = $onPath.Source }
}
if ([string]::IsNullOrWhiteSpace($DshCli)) {
  throw "DSH CLI not found. Pass -DshCli '<DSH install>\resources\runtime\cli\bin\dsh.cmd' or set DSH_CLI."
}
if (-not (Test-Path -LiteralPath $Tarball)) { throw "tarball not found: $Tarball" }
if (-not (Test-Path -LiteralPath $DshCli)) { throw "DSH CLI not found: $DshCli" }
$profileDir = Join-Path $DshHome "profiles\$Profile"
$manifestPath = Join-Path $profileDir 'package.json'
if (-not (Test-Path -LiteralPath $manifestPath)) { throw "profile not found: $profileDir" }
$manifest = Get-Content -LiteralPath $manifestPath -Raw | ConvertFrom-Json
$existingSpec = $null
if ($manifest.PSObject.Properties['dependencies'] -and $manifest.dependencies) {
  $existingSpec = $manifest.dependencies.$pkg
}
$hasExisting = -not [string]::IsNullOrWhiteSpace([string]$existingSpec)

$stamp = Get-Date -Format 'yyyyMMdd-HHmmss'
$backupDir = Join-Path $profileDir ".plugin-manager\boost-teamwork-install-backup-$stamp"
New-Item -ItemType Directory -Force -Path $backupDir | Out-Null
Copy-Item -LiteralPath $manifestPath (Join-Path $backupDir 'package.json')
$lockPath = Join-Path $profileDir 'pnpm-lock.yaml'
if (Test-Path -LiteralPath $lockPath) { Copy-Item -LiteralPath $lockPath (Join-Path $backupDir 'pnpm-lock.yaml') }
Write-Host "backup: $backupDir"

$env:DSH_HOME = $DshHome
Write-Host '1/4 removing the existing plugin record (dsh plugin remove)...'
if ($hasExisting) {
  & $DshCli plugin --profile $Profile remove $pkg
  if ($LASTEXITCODE -ne 0) { throw "dsh plugin remove failed (exit $LASTEXITCODE). Backup: $backupDir" }
} else {
  Write-Host '1/4 no existing plugin record; skipping remove'
}

Write-Host '2/4 cleaning stale node_modules entry left by the link dependency...'
$entry = Join-Path $profileDir "node_modules\$pkg"
if (Test-Path -LiteralPath $entry) {
  $item = Get-Item -LiteralPath $entry -Force
  if ($item.LinkType -eq 'Junction' -or $item.LinkType -eq 'SymbolicLink') {
    cmd /c rmdir "$entry" | Out-Null
  } else {
    Remove-Item -LiteralPath $entry -Recurse -Force
  }
}
if (Test-Path -LiteralPath $entry) { throw "could not clear $entry. Close every DSH process and retry. Backup: $backupDir" }

Write-Host '3/4 installing the tarball (dsh plugin add)...'
& $DshCli plugin --profile $Profile add $Tarball
if ($LASTEXITCODE -ne 0) { throw "dsh plugin add failed (exit $LASTEXITCODE). Backup: $backupDir" }

Write-Host '4/4 verifying the profile record...'
$manifest = Get-Content -LiteralPath $manifestPath -Raw | ConvertFrom-Json
$spec = $manifest.dependencies.$pkg
$bundles = @($manifest.dsh.profile.bundles)
if ([string]::IsNullOrWhiteSpace($spec) -or -not $spec.StartsWith('file:')) { throw "dependency is not a file: tarball spec: $spec" }
if ($bundles -notcontains $pkg) { throw "bundle list does not contain $pkg; backup: $backupDir" }
$installed = Join-Path $entry 'package.json'
if (-not (Test-Path -LiteralPath $installed)) { throw "installed package missing: $installed" }
$installedItem = Get-Item -LiteralPath $entry -Force
if ($installedItem.LinkType -eq 'Junction' -or $installedItem.LinkType -eq 'SymbolicLink') { throw "installed entry is still a link: $entry" }
$installedManifest = Get-Content -LiteralPath $installed -Raw | ConvertFrom-Json

Write-Host "OK: $pkg $($installedManifest.version) installed in profile '$Profile'"
Write-Host "dependency: $spec"
Write-Host "entry: $entry (regular directory)"
Write-Host 'You can now start DSH Desktop again.'
