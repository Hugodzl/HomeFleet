<#
.SYNOPSIS
  Resolve-BridgeDir: the bridge dir as an absolute, normalized path with no
  trailing backslash. Dot-sourced by register-task.ps1.

.DESCRIPTION
  A trailing backslash before the closing quote of a task argument ("D:\x\")
  escapes the quote, so the runner would get shifted flags and exit with a
  usage error (review finding 6). Refuses relative paths, UNC paths and
  drive roots.
#>
function Resolve-BridgeDir([string]$Path) {
  if ($Path -notmatch '^[A-Za-z]:[\\/]') {
    throw "bridge dir must be an absolute path on a drive, like D:\HomeFleetRig (got '$Path')"
  }
  $full = [System.IO.Path]::GetFullPath($Path).TrimEnd('\')
  if ($full -match '^[A-Za-z]:$') {
    throw "bridge dir must be a folder, not a drive root (got '$Path')"
  }
  return $full
}
