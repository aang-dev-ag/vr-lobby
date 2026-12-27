# vr-lobby helper: one-time setup (Windows). This file is the PowerShell half of
# vr-lobby-helper-setup.cmd, which the web build assembles (see web/vite.config.ts):
#   __VRL_AGENT_B64__  -> desktop-agent.ps1, base64
#   __VRL_ORIGIN__     -> the site the installer was downloaded from (filled in by the page)
#   __VRL_UPDATE_URL__ -> where that site publishes desktop-agent.ps1 (filled in by the page)
# It installs for the current user only (no administrator rights): copies the helper to
# %LOCALAPPDATA%\VRLobbyHelper and registers the link type vrlobby-helper:// so the page can
# start it on demand when a screen is shared. The helper stops by itself once the page has
# been disconnected for a while (-ExitAfterIdle), so nothing runs between sessions and nothing
# is added to Windows startup.
$ErrorActionPreference = 'Stop'
$origin = '__VRL_ORIGIN__'
$updateUrl = '__VRL_UPDATE_URL__'
$dir = Join-Path $env:LOCALAPPDATA 'VRLobbyHelper'
$runKey = 'HKCU:\Software\Microsoft\Windows\CurrentVersion\Run'
$runName = 'VRLobbyHelper'
$protoKey = 'HKCU:\Software\Classes\vrlobby-helper'

function Stop-Helper {
  Get-CimInstance Win32_Process -Filter "Name='powershell.exe'" |
    Where-Object { $_.ProcessId -ne $PID -and $_.CommandLine -like '*VRLobbyHelper*desktop-agent.ps1*' } |
    ForEach-Object { Stop-Process -Id $_.ProcessId -Force -ErrorAction SilentlyContinue }
}

if ($env:VRL_ARG -eq 'uninstall') {
  Remove-ItemProperty -Path $runKey -Name $runName -ErrorAction SilentlyContinue
  Remove-Item -Path $protoKey -Recurse -Force -ErrorAction SilentlyContinue
  Stop-Helper
  Remove-Item -LiteralPath $dir -Recurse -Force -ErrorAction SilentlyContinue
  Write-Host 'vr-lobby helper removed.'
  return
}

if ($origin -notmatch '^https?://[A-Za-z0-9.\-]+(:\d+)?$') {
  throw 'This installer was not downloaded from the vr-lobby page. Use "Download helper" under Desktop Control.'
}

if ($updateUrl -notmatch '^https?://[A-Za-z0-9.\-]+(:\d+)?(/[A-Za-z0-9._~\-]+)*/desktop-agent\.ps1$') { $updateUrl = '' }

New-Item -ItemType Directory -Force -Path $dir | Out-Null
$agent = Join-Path $dir 'desktop-agent.ps1'
[IO.File]::WriteAllBytes($agent, [Convert]::FromBase64String('__VRL_AGENT_B64__'))

# wscript starts PowerShell with no window at all (-WindowStyle Hidden alone still flashes one).
$launcher = Join-Path $dir 'start-helper.vbs'
$cmd = 'powershell.exe -NoProfile -WindowStyle Hidden -ExecutionPolicy Bypass -File ""' + $agent + '"" -TrustedOrigin ""' + $origin + '"" -ExitAfterIdle 120'
# Lets the page's "Update helper" button (also on the wrist menu) replace the helper from this address.
if ($updateUrl) { $cmd += ' -UpdateUrl ""' + $updateUrl + '""' }
Set-Content -LiteralPath $launcher -Encoding ASCII -Value ('CreateObject("WScript.Shell").Run "' + $cmd + '", 0, False')

$uninstall = @(
  '@echo off',
  'reg delete "HKCU\Software\Microsoft\Windows\CurrentVersion\Run" /v VRLobbyHelper /f >nul 2>&1',
  'powershell -NoProfile -Command "Get-CimInstance Win32_Process -Filter \"Name=''powershell.exe''\" | Where-Object { $_.ProcessId -ne $PID -and $_.CommandLine -like ''*VRLobbyHelper*desktop-agent.ps1*'' } | ForEach-Object { Stop-Process -Id $_.ProcessId -Force }"',
  'reg delete "HKCU\Software\Classes\vrlobby-helper" /f >nul 2>&1',
  'echo vr-lobby helper stopped and unregistered. You can delete this folder.',
  'pause'
)
Set-Content -LiteralPath (Join-Path $dir 'uninstall.cmd') -Encoding ASCII -Value $uninstall

# Earlier versions started the helper at every sign-in; the page now starts it on demand.
Remove-ItemProperty -Path $runKey -Name $runName -ErrorAction SilentlyContinue

# vrlobby-helper:// link type. The command never includes the link text itself (no %1), so a
# web page can only ask for the helper to be started, never pass it anything.
New-Item -Path "$protoKey\shell\open\command" -Force | Out-Null
Set-ItemProperty -Path $protoKey -Name '(Default)' -Value 'URL:VR Lobby Helper'
Set-ItemProperty -Path $protoKey -Name 'URL Protocol' -Value ''
# Shown by the browser as "Open VR Lobby Helper?" instead of the script host's own name.
Set-ItemProperty -Path "$protoKey\shell\open" -Name 'FriendlyAppName' -Value 'VR Lobby Helper'
Set-ItemProperty -Path "$protoKey\shell\open\command" -Name '(Default)' -Value ('wscript.exe "' + $launcher + '"')

Stop-Helper
Start-Process -FilePath 'wscript.exe' -ArgumentList ('"' + $launcher + '"')

Write-Host ''
Write-Host 'vr-lobby helper installed.'
Write-Host "  Paired with: $origin"
Write-Host '  You only need to do this once. The page starts the helper when you share a screen'
Write-Host '  (your browser asks "Open VR Lobby Helper?" - tick "Always allow" to skip that), and'
Write-Host '  the helper stops by itself when you stop sharing.'
Write-Host "  To remove it: run uninstall.cmd in $dir"
Write-Host ''
Write-Host 'Go back to the vr-lobby page and share a window - clicking now works.'
