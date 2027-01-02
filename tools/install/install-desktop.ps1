# Compatibility wrapper for the former quit-first Desktop installer.
#
# All work now happens in tools/install/install-local.mjs: it packs/verifies and
# stages the tarball, lets DSH's native plugin manager add the plugin (even while
# DSH Desktop is running), and verifies the profile from disk. This file only
# forwards parameters; it never checks for running processes, removes the plugin
# record, deletes node_modules entries, or keeps backup/runtime state.
param(
  [string]$Profile = 'desktop',
  [string]$Tarball = '',
  [string]$DshCli = '',
  [string]$DshHome = '',
  [string]$App = '',
  [string]$CliEntry = '',
  [switch]$Repair,
  [switch]$Json,
  [switch]$Help
)

$ErrorActionPreference = 'Stop'

$nodeCommand = Get-Command node -CommandType Application -ErrorAction SilentlyContinue | Select-Object -First 1
if ($null -eq $nodeCommand -or [string]::IsNullOrWhiteSpace($nodeCommand.Source)) {
  [Console]::Error.WriteLine('install-desktop: node was not found on PATH. Install Node.js and run tools/install/install-local.mjs directly.')
  exit 2
}

$installer = Join-Path $PSScriptRoot 'install-local.mjs'
$forward = @($installer)

if ($Help) {
  $forward += '--help'
} else {
  if (-not [string]::IsNullOrWhiteSpace($Profile)) { $forward += @('--profile', $Profile) }
  if (-not [string]::IsNullOrWhiteSpace($Tarball)) { $forward += @('--tarball', $Tarball) }
  if (-not [string]::IsNullOrWhiteSpace($DshHome)) { $forward += @('--dsh-home', $DshHome) }
  if (-not [string]::IsNullOrWhiteSpace($App)) { $forward += @('--app', $App) }
  if (-not [string]::IsNullOrWhiteSpace($CliEntry)) { $forward += @('--cli-entry', $CliEntry) }
  if ($Repair) { $forward += '--repair' }
  if ($Json) { $forward += '--json' }
}

# The old -DshCli parameter named a launcher; the Node entry uses DSH_CLI for
# layout discovery. Do not invoke it here.
if (-not [string]::IsNullOrWhiteSpace($DshCli)) {
  $env:DSH_CLI = $DshCli
}

& $nodeCommand.Source @forward
exit $LASTEXITCODE
