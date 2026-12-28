# Runs a Node script with Electron's embedded Node runtime so app.asar paths are readable.
# Usage: & 'E:\Workspace\Developing\boost-teamwork\tools\asar.ps1' -Script 'tools\probe\list.cjs' -ScriptArgs 'a','b'
param(
  [Parameter(Mandatory = $true)][string]$Script,
  [string[]]$ScriptArgs = @()
)
$ErrorActionPreference = 'Stop'
[Console]::OutputEncoding = [System.Text.UTF8Encoding]::new($false)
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
