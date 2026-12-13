<#
.SYNOPSIS
  Registers the HomeFleet rig bridge scheduled task on THIS node.

.DESCRIPTION
  Run once per node, by Hugo, from his own terminal (not from a Claude
  desktop app shell). It:
    1. installs a copy of runner.mjs into <BridgeDir>\bin and records its
       sha256 (install.mjs);
    2. registers an on-demand task (no trigger) that runs that installed copy
       as the current user, only while that user is logged on (no stored
       password), without highest privileges. The task's arguments carry the
       sha256, so an edited copy refuses to start.

  Re-run it after changing runner.mjs, after moving Node, or after
  reinstalling homefleet somewhere else: it replaces the task.

  This is a guardrail against accidents by the same Windows user, not a
  security boundary: that user can edit the copy and re-register the task.
  See docs/reference/rig-bridge.md.

.EXAMPLE
  powershell -ExecutionPolicy Bypass -File scripts\rig-bridge\register-task.ps1
#>
[CmdletBinding()]
param(
  [string]$BridgeDir = 'D:\HomeFleetRig',
  [string]$TaskName = 'HomeFleet Rig Bridge',
  # The installed CLI entry; defaults to <npm root -g>\homefleet\dist\bin\homefleet.js.
  [string]$HomefleetJs
)

$ErrorActionPreference = 'Stop'

. (Join-Path $PSScriptRoot 'bridge-path.ps1')
$BridgeDir = Resolve-BridgeDir $BridgeDir

$node = (Get-Command node -CommandType Application -ErrorAction Stop |
  Select-Object -First 1).Source
if (-not $HomefleetJs) {
  $npmRoot = (& npm.cmd root -g).Trim()
  $HomefleetJs = Join-Path $npmRoot 'homefleet\dist\bin\homefleet.js'
}
if (-not (Test-Path -LiteralPath $HomefleetJs -PathType Leaf)) {
  throw "homefleet CLI not found at $HomefleetJs (install HomeFleet with npm i -g, or pass -HomefleetJs)"
}

$installer = Join-Path $PSScriptRoot 'install.mjs'
$installedJson = & $node $installer --bridge-dir $BridgeDir
if ($LASTEXITCODE -ne 0) { throw "install.mjs failed (exit $LASTEXITCODE)" }
$installed = $installedJson | ConvertFrom-Json
if ($installed.sha256 -notmatch '^[0-9a-f]{64}$') {
  throw "install.mjs returned no sha256: $installedJson"
}

function Format-Arg([string]$value) {
  if ($value -match '"') { throw "unsupported character in argument: $value" }
  # A trailing backslash would escape the closing quote.
  if ($value.EndsWith('\')) { throw "argument must not end with a backslash: $value" }
  return '"' + $value + '"'
}
$arguments = @(
  (Format-Arg $installed.runner),
  '--bridge-dir', (Format-Arg $BridgeDir),
  '--expect-sha256', $installed.sha256,
  '--homefleet-js', (Format-Arg $HomefleetJs)
) -join ' '

$user = "$env:USERDOMAIN\$env:USERNAME"
$action = New-ScheduledTaskAction -Execute $node -Argument $arguments -WorkingDirectory $BridgeDir
$principal = New-ScheduledTaskPrincipal -UserId $user -LogonType Interactive -RunLevel Limited
$settings = New-ScheduledTaskSettingsSet `
  -MultipleInstances IgnoreNew `
  -ExecutionTimeLimit (New-TimeSpan -Hours 2) `
  -AllowStartIfOnBatteries `
  -DontStopIfGoingOnBatteries

Register-ScheduledTask -TaskName $TaskName `
  -Description 'HomeFleet rig bridge: runs one allowlisted request from the bridge dir (docs/reference/rig-bridge.md). On demand only.' `
  -Action $action -Principal $principal -Settings $settings -Force | Out-Null

Write-Host "Registered task '$TaskName' for $user"
Write-Host "  node:        $node"
Write-Host "  runner:      $($installed.runner)"
Write-Host "  sha256:      $($installed.sha256)"
Write-Host "  homefleet:   $HomefleetJs"
Write-Host "  bridge dir:  $BridgeDir"
