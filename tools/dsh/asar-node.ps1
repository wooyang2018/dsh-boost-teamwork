# Runs a Node script with Electron's embedded Node runtime so app.asar paths are readable.
# Dev-only probe wrapper; it reads the installed DSH app but never modifies it.
# Requires $env:DSH_NODE_EXECUTABLE to point at the Electron executable.
# Usage (from the repo root):
#   & .\tools\dsh\asar-node.ps1 -Script .\tools\dsh\probe\ls.cjs -ScriptArgs '<path-inside-app.asar>'
#   & .\tools\dsh\asar-node.ps1 -Script .\tools\dsh\probe\grep.cjs -ScriptArgs '<file-inside-app.asar>' '<regex>' 40 2
param(
  [Parameter(Mandatory = $true)][string]$Script,
  [string[]]$ScriptArgs = @()
)
$ErrorActionPreference = 'Stop'
[Console]::OutputEncoding = [System.Text.UTF8Encoding]::new($false)
if ([string]::IsNullOrWhiteSpace($env:DSH_NODE_EXECUTABLE) -or -not (Test-Path -LiteralPath $env:DSH_NODE_EXECUTABLE -PathType Leaf)) {
  [Console]::Error.WriteLine('asar-node.ps1: set DSH_NODE_EXECUTABLE to the DeepSeek Harness executable (Electron) before running.')
  exit 2
}
if (-not (Test-Path -LiteralPath $Script -PathType Leaf)) {
  [Console]::Error.WriteLine("asar-node.ps1: script not found: $Script")
  exit 2
}
$start = [System.Diagnostics.ProcessStartInfo]::new($env:DSH_NODE_EXECUTABLE)
foreach ($argument in @($Script) + $ScriptArgs) { $start.ArgumentList.Add($argument) }
$start.Environment['ELECTRON_RUN_AS_NODE'] = '1'
$start.UseShellExecute = $false
$start.RedirectStandardOutput = $true
$start.RedirectStandardError = $true
$start.StandardOutputEncoding = [System.Text.Encoding]::UTF8
$start.StandardErrorEncoding = [System.Text.Encoding]::UTF8
$process = [System.Diagnostics.Process]::Start($start)
$stderr = $process.StandardError.ReadToEndAsync()
$stdout = $process.StandardOutput.ReadToEnd()
$process.WaitForExit()
[Console]::Out.Write($stdout)
if ($stderr.Result) { [Console]::Error.Write($stderr.Result) }
exit $process.ExitCode
