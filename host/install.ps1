<#
.SYNOPSIS
  Registers the StreamGrab local download engine (native messaging host) for Chrome and Edge.

.EXAMPLE
  .\install.ps1 -ExtensionId abcdefghijklmnopabcdefghijklmnop
  .\install.ps1 -Uninstall
#>
param(
  [string]$ExtensionId,
  [switch]$Uninstall
)

$ErrorActionPreference = 'Stop'
$HostName = 'com.streamgrab.host'
$RegPaths = @(
  "HKCU:\Software\Google\Chrome\NativeMessagingHosts\$HostName",
  "HKCU:\Software\Microsoft\Edge\NativeMessagingHosts\$HostName"
)
$HostDir = $PSScriptRoot
$ManifestPath = Join-Path $HostDir "$HostName.json"
$LauncherPath = Join-Path $HostDir 'streamgrab_host.bat'

if ($Uninstall) {
  foreach ($p in $RegPaths) { if (Test-Path $p) { Remove-Item $p -Force } }
  foreach ($f in @($ManifestPath, $LauncherPath)) { if (Test-Path $f) { Remove-Item $f -Force } }
  Write-Host 'StreamGrab host unregistered.'
  return
}

if ($ExtensionId -notmatch '^[a-p]{32}$') {
  throw 'Pass -ExtensionId: the 32-letter ID shown for StreamGrab on chrome://extensions'
}

$python = (Get-Command python -ErrorAction SilentlyContinue).Source
if (-not $python) { $python = (Get-Command py -ErrorAction SilentlyContinue).Source }
if (-not $python) { throw 'Python 3 not found on PATH. Install it from python.org first.' }

if (-not (Get-Command ffmpeg -ErrorAction SilentlyContinue)) {
  Write-Warning 'ffmpeg not found on PATH. HLS/DASH, merging and MP3 need it: winget install Gyan.FFmpeg'
}

# Chrome launches the host through this file; @echo off keeps stdout clean for the protocol.
Set-Content -Path $LauncherPath -Encoding ascii -Value @(
  '@echo off',
  "`"$python`" `"%~dp0streamgrab_host.py`""
)

$manifest = [ordered]@{
  name            = $HostName
  description     = 'StreamGrab local download engine'
  path            = $LauncherPath
  type            = 'stdio'
  allowed_origins = @("chrome-extension://$ExtensionId/")
}
# No BOM: Chrome rejects a host manifest that starts with one (PowerShell 5.1 utf8 adds it).
$NoBom = New-Object System.Text.UTF8Encoding($false)
[IO.File]::WriteAllText($ManifestPath, ($manifest | ConvertTo-Json), $NoBom)

foreach ($p in $RegPaths) {
  New-Item -Path $p -Force | Out-Null
  Set-ItemProperty -Path $p -Name '(default)' -Value $ManifestPath
}

$configDir = Join-Path $env:LOCALAPPDATA 'StreamGrab'
$configPath = Join-Path $configDir 'host_config.json'
if (-not (Test-Path $configPath)) {
  New-Item -ItemType Directory -Force -Path $configDir | Out-Null
  # default_dir: where downloads go (blank = your Downloads folder)
  # allowed_dirs: extra folders the extension may save into
  # ffmpeg: full path to ffmpeg.exe (blank = find on PATH)
  $config = [ordered]@{ default_dir = ''; allowed_dirs = @(); ffmpeg = '' } | ConvertTo-Json
  [IO.File]::WriteAllText($configPath, $config, $NoBom)
}

Write-Host "StreamGrab host registered for extension $ExtensionId"
Write-Host "Config: $configPath"
Write-Host 'Reload the extension on chrome://extensions to connect.'
