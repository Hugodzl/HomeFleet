<#
.SYNOPSIS
  Removes the HomeFleet rig bridge scheduled task from THIS node.

.DESCRIPTION
  Run by Hugo from his own terminal. Leaves the bridge dir (requests, out,
  runs.log, bin) in place; delete it by hand if you no longer want it.
  See docs/reference/rig-bridge.md.

.EXAMPLE
  powershell -ExecutionPolicy Bypass -File scripts\rig-bridge\unregister-task.ps1
#>
[CmdletBinding()]
param(
  [string]$TaskName = 'HomeFleet Rig Bridge'
)

$ErrorActionPreference = 'Stop'

if (-not (Get-ScheduledTask -TaskName $TaskName -ErrorAction SilentlyContinue)) {
  Write-Host "No task named '$TaskName'; nothing to do."
  return
}
Unregister-ScheduledTask -TaskName $TaskName -Confirm:$false
Write-Host "Unregistered task '$TaskName'. The bridge dir was left in place."
