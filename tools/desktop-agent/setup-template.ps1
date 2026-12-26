# vr-lobby helper: one-time setup (Windows). This file is the PowerShell half of
# vr-lobby-helper-setup.cmd, which the web build assembles (see web/vite.config.ts):
#   __VRL_AGENT_B64__  -> desktop-agent.ps1, base64
#   __VRL_ORIGIN__     -> the site the installer was downloaded from (filled in by the page)
# It installs for the current user only (no administrator rights): copies the helper to
# %LOCALAPPDATA%\VRLobbyHelper, starts it hidden at every login, and starts it now.
$ErrorActionPreference = 'Stop'
$origin = '__VRL_ORIGIN__'
$dir = Join-Path $env:LOCALAPPDATA 'VRLobbyHelper'
$runKey = 'HKCU:\Software\Microsoft\Windows\CurrentVersion\Run'
$runName = 'VRLobbyHelper'

function Stop-Helper {
  Get-CimInstance Win32_Process -Filter "Name='powershell.exe'" |
    Where-Object { $_.ProcessId -ne $PID -and $_.CommandLine -like '*VRLobbyHelper*desktop-agent.ps1*' } |
    ForEach-Object { Stop-Process -Id $_.ProcessId -Force -ErrorAction SilentlyContinue }
}

if ($env:VRL_ARG -eq 'uninstall') {
  Remove-ItemProperty -Path $runKey -Name $runName -ErrorAction SilentlyContinue
  Stop-Helper
  Remove-Item -LiteralPath $dir -Recurse -Force -ErrorAction SilentlyContinue
  Write-Host 'vr-lobby helper removed.'
  return
}

if ($origin -notmatch '^https?://[A-Za-z0-9.\-]+(:\d+)?$') {
  throw 'This installer was not downloaded from the vr-lobby page. Use "Download helper" under Desktop Control.'
}

New-Item -ItemType Directory -Force -Path $dir | Out-Null
$agent = Join-Path $dir 'desktop-agent.ps1'
[IO.File]::WriteAllBytes($agent, [Convert]::FromBase64String('__VRL_AGENT_B64__'))

# wscript starts PowerShell with no window at all (-WindowStyle Hidden alone still flashes one).
$launcher = Join-Path $dir 'start-helper.vbs'
$cmd = 'powershell.exe -NoProfile -WindowStyle Hidden -ExecutionPolicy Bypass -File ""' + $agent + '"" -TrustedOrigin ""' + $origin + '""'
Set-Content -LiteralPath $launcher -Encoding ASCII -Value ('CreateObject("WScript.Shell").Run "' + $cmd + '", 0, False')

$uninstall = @(
  '@echo off',
  'reg delete "HKCU\Software\Microsoft\Windows\CurrentVersion\Run" /v VRLobbyHelper /f >nul 2>&1',
  'powershell -NoProfile -Command "Get-CimInstance Win32_Process -Filter \"Name=''powershell.exe''\" | Where-Object { $_.ProcessId -ne $PID -and $_.CommandLine -like ''*VRLobbyHelper*desktop-agent.ps1*'' } | ForEach-Object { Stop-Process -Id $_.ProcessId -Force }"',
  'echo vr-lobby helper stopped and removed from startup. You can delete this folder.',
  'pause'
)
Set-Content -LiteralPath (Join-Path $dir 'uninstall.cmd') -Encoding ASCII -Value $uninstall

Set-ItemProperty -Path $runKey -Name $runName -Value ('wscript.exe "' + $launcher + '"')

Stop-Helper
Start-Process -FilePath 'wscript.exe' -ArgumentList ('"' + $launcher + '"')

Write-Host ''
Write-Host 'vr-lobby helper installed.'
Write-Host "  Paired with: $origin"
Write-Host '  It starts automatically when you sign in to Windows and runs in the background.'
Write-Host "  To remove it: run uninstall.cmd in $dir"
Write-Host ''
Write-Host 'Go back to the vr-lobby page and share a window - clicking now works.'
