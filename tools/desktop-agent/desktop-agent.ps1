<#
.SYNOPSIS
  vr-lobby desktop input agent (Windows).

.DESCRIPTION
  A web page cannot move the mouse. This small local helper accepts pointer events from the
  vr-lobby page (over a WebSocket on localhost only) and injects them as real mouse input, so
  you can click and scroll the window or monitor you are sharing from inside VR. Only your
  own page talks to it: a friend in the lobby cannot control your desktop.

  Works with the built-in Windows PowerShell 5.1 or PowerShell 7. Nothing to install.

.PARAMETER Port
  Localhost port to listen on (default 47800).

.PARAMETER Token
  Shared secret the page must present. Generated and printed when omitted.

.PARAMETER AllowedOrigin
  Extra page origins allowed to connect, e.g. https://example.com. GitHub Pages
  (https://*.github.io) and http://localhost / http://127.0.0.1 are always allowed.

.PARAMETER TrustedOrigin
  Exact page origins (e.g. https://example.github.io) that may connect WITHOUT a token. The
  installer sets this to the site it was downloaded from, so the page pairs with the
  helper automatically. A browser always sends the true origin, so other websites cannot
  pretend to be it.

.PARAMETER Monitor
  1-based monitor number to control when a whole screen is shared and it cannot be matched by
  resolution. Default: the primary monitor.

.PARAMETER ExitAfterIdle
  Seconds to keep running with no page connected before the helper stops by itself. Counted
  from the moment the last page disconnects (a reload or live update reconnects well within
  it). With this set, the helper also stops at once when the page says sharing was stopped. Before any page has connected the helper waits at least 10 minutes. 0 = run until closed.

.PARAMETER RemoveOnExit
  With -ExitAfterIdle: when the helper stops by itself it also deletes its own files (only
  when it runs from a folder named VRLobbyHelper, i.e. the installed copy) and any startup
  entry. For a helper that should leave nothing behind after a session.

.PARAMETER DryRun
  Log the input that would be injected instead of injecting it.

.EXAMPLE
  powershell -ExecutionPolicy Bypass -File desktop-agent.ps1
#>
param(
  [int]$Port = 47800,
  [string]$Token = '',
  [string[]]$AllowedOrigin = @(),
  [string[]]$TrustedOrigin = @(),
  [int]$Monitor = 0,
  [int]$ExitAfterIdle = 0,
  [switch]$RemoveOnExit,
  [switch]$DryRun
)

$ErrorActionPreference = 'Stop'
$ProtocolVersion = 1

$IsWin = $true
if ($PSVersionTable.PSVersion.Major -ge 6) { $IsWin = $IsWindows }
if (-not $IsWin -and -not $DryRun) {
  throw 'Input injection is only implemented for Windows. Use -DryRun elsewhere.'
}

if ($IsWin) {
  Add-Type -AssemblyName System.Windows.Forms
  Add-Type @'
using System;
using System.Runtime.InteropServices;

public static class VrLobbyNative {
  [StructLayout(LayoutKind.Sequential)]
  public struct RECT { public int Left; public int Top; public int Right; public int Bottom; }

  [StructLayout(LayoutKind.Sequential)]
  public struct MOUSEINPUT {
    public int dx; public int dy; public uint mouseData; public uint dwFlags; public uint time; public IntPtr dwExtraInfo;
  }

  // INPUT is a tagged union; MOUSEINPUT is its largest member on both x86 and x64.
  [StructLayout(LayoutKind.Sequential)]
  public struct INPUT { public uint type; public MOUSEINPUT mi; }

  [DllImport("user32.dll", SetLastError = true)]
  public static extern uint SendInput(uint nInputs, INPUT[] pInputs, int cbSize);
  [DllImport("user32.dll")] public static extern int GetSystemMetrics(int nIndex);
  [DllImport("user32.dll")] public static extern bool IsWindow(IntPtr hWnd);
  [DllImport("user32.dll")] public static extern bool IsIconic(IntPtr hWnd);
  [DllImport("user32.dll")] public static extern bool GetWindowRect(IntPtr hWnd, out RECT rect);
  [DllImport("user32.dll")] public static extern bool SetForegroundWindow(IntPtr hWnd);
  [DllImport("user32.dll")] public static extern IntPtr GetForegroundWindow();
  [DllImport("user32.dll")] public static extern IntPtr SetThreadDpiAwarenessContext(IntPtr ctx);
  [DllImport("dwmapi.dll")]
  public static extern int DwmGetWindowAttribute(IntPtr hWnd, int attr, out RECT rect, int size);

  public static uint Mouse(int dx, int dy, uint data, uint flags) {
    INPUT[] inputs = new INPUT[1];
    inputs[0].type = 0; // INPUT_MOUSE
    inputs[0].mi.dx = dx;
    inputs[0].mi.dy = dy;
    inputs[0].mi.mouseData = data;
    inputs[0].mi.dwFlags = flags;
    return SendInput(1, inputs, Marshal.SizeOf(typeof(INPUT)));
  }
}
'@
  # Per-monitor-v2 DPI awareness for this thread, so window and monitor rectangles are in the
  # same physical pixels that SendInput uses.
  try { [void][VrLobbyNative]::SetThreadDpiAwarenessContext([IntPtr](-4)) } catch { }
}

$MOUSEEVENTF_MOVE = 0x0001
$MOUSEEVENTF_ABSOLUTE = 0x8000
$MOUSEEVENTF_VIRTUALDESK = 0x4000
$MOUSEEVENTF_WHEEL = 0x0800
$ButtonFlags = @{
  left   = @{ down = 0x0002; up = 0x0004 }
  right  = @{ down = 0x0008; up = 0x0010 }
  middle = @{ down = 0x0020; up = 0x0040 }
}

function Write-Log([string]$Message) {
  Write-Host ("[{0}] {1}" -f (Get-Date -Format 'HH:mm:ss'), $Message)
}

function New-Token {
  $bytes = New-Object byte[] 18
  $rng = [System.Security.Cryptography.RandomNumberGenerator]::Create()
  $rng.GetBytes($bytes)
  $rng.Dispose()
  return ([Convert]::ToBase64String($bytes)).Replace('+', '-').Replace('/', '_')
}

function Test-TokenEqual([string]$A, [string]$B) {
  # Constant-time comparison.
  $ba = [Text.Encoding]::UTF8.GetBytes($A)
  $bb = [Text.Encoding]::UTF8.GetBytes($B)
  $diff = $ba.Length -bxor $bb.Length
  $n = [Math]::Min($ba.Length, $bb.Length)
  for ($i = 0; $i -lt $n; $i++) { $diff = $diff -bor ($ba[$i] -bxor $bb[$i]) }
  return ($diff -eq 0)
}

function Test-OriginAllowed([string]$Origin) {
  if ([string]::IsNullOrEmpty($Origin)) { return $false }
  if ($AllowedOrigin -contains $Origin) { return $true }
  if ($Origin -match '^https://[a-z0-9-]+\.github\.io$') { return $true }
  if ($Origin -match '^http://(localhost|127\.0\.0\.1)(:\d+)?$') { return $true }
  return $false
}

# --- Target (what the shared screen shows) -> desktop rectangle in physical pixels ---

$script:Target = $null
$script:Held = @{}
$script:QuitRequested = $false

function Get-MonitorRect([int]$Width, [int]$Height) {
  if (-not $IsWin) { return @{ X = 0; Y = 0; W = 1920; H = 1080 } }
  $screens = [System.Windows.Forms.Screen]::AllScreens
  $pick = $null
  if ($Monitor -ge 1 -and $Monitor -le $screens.Length) {
    $pick = $screens[$Monitor - 1]
  } elseif ($Width -gt 0 -and $Height -gt 0) {
    # A shared monitor is identified by its resolution when that is unambiguous.
    $sameSize = @($screens | Where-Object { $_.Bounds.Width -eq $Width -and $_.Bounds.Height -eq $Height })
    if ($sameSize.Count -eq 1) { $pick = $sameSize[0] }
  }
  if ($null -eq $pick) { $pick = [System.Windows.Forms.Screen]::PrimaryScreen }
  return @{ X = $pick.Bounds.X; Y = $pick.Bounds.Y; W = $pick.Bounds.Width; H = $pick.Bounds.Height }
}

function Get-WindowRectPx([IntPtr]$Hwnd) {
  $r = New-Object VrLobbyNative+RECT
  # Extended frame bounds exclude the invisible resize border / drop shadow, matching what
  # window capture shows. 9 = DWMWA_EXTENDED_FRAME_BOUNDS, 16 = sizeof(RECT).
  $ok = ([VrLobbyNative]::DwmGetWindowAttribute($Hwnd, 9, [ref]$r, 16) -eq 0)
  if (-not $ok) { $ok = [VrLobbyNative]::GetWindowRect($Hwnd, [ref]$r) }
  if (-not $ok) { return $null }
  $w = $r.Right - $r.Left
  $h = $r.Bottom - $r.Top
  if ($w -le 0 -or $h -le 0) { return $null }
  return @{ X = $r.Left; Y = $r.Top; W = $w; H = $h }
}

function Get-TargetRect {
  $t = $script:Target
  if ($null -eq $t) { return $null }
  if ($t.surface -eq 'window') {
    if (-not $IsWin) { return @{ X = 100; Y = 100; W = 1280; H = 720 } }
    $hwnd = [IntPtr]([long]$t.id)
    if (-not [VrLobbyNative]::IsWindow($hwnd)) { return $null }
    if ([VrLobbyNative]::IsIconic($hwnd)) { return $null }
    return (Get-WindowRectPx $hwnd)
  }
  return (Get-MonitorRect $t.width $t.height)
}

function Set-Target($Msg) {
  $surface = [string]$Msg.surface
  if ($surface -eq 'window' -and $null -ne $Msg.id) {
    $script:Target = @{ surface = 'window'; id = [long]$Msg.id; width = 0; height = 0 }
    Write-Log ("Target: window 0x{0:X}" -f [long]$Msg.id)
  } elseif ($surface -eq 'monitor' -or $surface -eq 'unknown') {
    $w = 0; $h = 0
    if ($null -ne $Msg.width) { $w = [int]$Msg.width }
    if ($null -ne $Msg.height) { $h = [int]$Msg.height }
    $script:Target = @{ surface = 'monitor'; id = 0; width = $w; height = $h }
    $r = Get-TargetRect
    Write-Log ("Target: monitor at ({0},{1}) {2}x{3}" -f $r.X, $r.Y, $r.W, $r.H)
  } else {
    Release-Buttons
    $script:Target = $null
    Write-Log "Target: none (surface '$surface'; input ignored until a window or monitor is shared)"
  }
}

# --- Input injection ---

function Send-Mouse([int]$Dx, [int]$Dy, [uint32]$Data, [uint32]$Flags, [string]$What) {
  if ($DryRun) { Write-Log "DRYRUN $What"; return }
  [void][VrLobbyNative]::Mouse($Dx, $Dy, $Data, $Flags)
}

# Moves the pointer to u,v on the target and applies $Flags (a button or the wheel) in the SAME
# injected event. Doing the move and the click as two events lets another pointer device (the
# physical mouse, a remote-desktop client) move the cursor in between, so the click lands
# somewhere else.
function Send-MouseAt([double]$U, [double]$V, [uint32]$Data, [uint32]$Flags, [string]$What) {
  $rect = Get-TargetRect
  if ($null -eq $rect) { return $false }
  $cu = [Math]::Min(1.0, [Math]::Max(0.0, $U))
  $cv = [Math]::Min(1.0, [Math]::Max(0.0, $V))
  $px = [int][Math]::Round($rect.X + $cu * ($rect.W - 1))
  $py = [int][Math]::Round($rect.Y + $cv * ($rect.H - 1))
  if ($DryRun) {
    Write-Log "DRYRUN move $px,$py"
    if ($What) { Write-Log "DRYRUN $What" }
    return $true
  }
  # Absolute coordinates are normalised to 0..65535 across the whole virtual desktop.
  $vx = [VrLobbyNative]::GetSystemMetrics(76)
  $vy = [VrLobbyNative]::GetSystemMetrics(77)
  $vw = [Math]::Max(2, [VrLobbyNative]::GetSystemMetrics(78))
  $vh = [Math]::Max(2, [VrLobbyNative]::GetSystemMetrics(79))
  $nx = [int][Math]::Round(($px - $vx) * 65535.0 / ($vw - 1))
  $ny = [int][Math]::Round(($py - $vy) * 65535.0 / ($vh - 1))
  $all = [uint32]($MOUSEEVENTF_MOVE -bor $MOUSEEVENTF_ABSOLUTE -bor $MOUSEEVENTF_VIRTUALDESK -bor $Flags)
  [void][VrLobbyNative]::Mouse($nx, $ny, $Data, $all)
  return $true
}

function Move-Pointer([double]$U, [double]$V) {
  return (Send-MouseAt $U $V 0 0 '')
}

function Focus-Target {
  $t = $script:Target
  if ($DryRun -or $null -eq $t -or $t.surface -ne 'window') { return }
  $hwnd = [IntPtr]([long]$t.id)
  if ([VrLobbyNative]::GetForegroundWindow() -ne $hwnd) { [void][VrLobbyNative]::SetForegroundWindow($hwnd) }
}

function Release-Buttons {
  foreach ($name in @($script:Held.Keys)) {
    Send-Mouse 0 0 0 $ButtonFlags[$name].up "button $name up (release)"
  }
  $script:Held = @{}
}

function Invoke-Input($Msg) {
  switch ([string]$Msg.t) {
    'target' { Set-Target $Msg; return }
    'release' { Release-Buttons; return }
    'quit' {
      # The page says the session is over (Stop Sharing). Only an on-demand helper obeys; a
      # script started by hand keeps running until it is closed.
      if ($ExitAfterIdle -gt 0) { $script:QuitRequested = $true }
      return
    }
    'move' { [void](Move-Pointer ([double]$Msg.u) ([double]$Msg.v)); return }
    'button' {
      $name = [string]$Msg.button
      if (-not $ButtonFlags.ContainsKey($name)) { return }
      $down = [bool]$Msg.down
      if ($down) {
        if ($null -eq (Get-TargetRect)) { return }
        Focus-Target
        if (-not (Send-MouseAt ([double]$Msg.u) ([double]$Msg.v) 0 $ButtonFlags[$name].down "button $name down")) { return }
        $script:Held[$name] = $true
      } elseif ($script:Held.ContainsKey($name)) {
        $script:Held.Remove($name)
        # If the target has gone away the button must still come up, wherever the pointer is.
        if (-not (Send-MouseAt ([double]$Msg.u) ([double]$Msg.v) 0 $ButtonFlags[$name].up "button $name up")) {
          Send-Mouse 0 0 0 $ButtonFlags[$name].up "button $name up"
        }
      }
      return
    }
    'scroll' {
      $notches = [Math]::Min(10.0, [Math]::Max(-10.0, [double]$Msg.dy))
      $delta = [int][Math]::Round($notches * 120)
      if ($delta -eq 0) { return }
      # mouseData is a DWORD carrying a signed wheel delta.
      $data = [BitConverter]::ToUInt32([BitConverter]::GetBytes([int]$delta), 0)
      [void](Send-MouseAt ([double]$Msg.u) ([double]$Msg.v) $data $MOUSEEVENTF_WHEEL "wheel $delta")
      return
    }
  }
}

# --- WebSocket server (localhost only) ---

function Send-Text($Socket, [string]$Text) {
  $bytes = [Text.Encoding]::UTF8.GetBytes($Text)
  $seg = New-Object 'System.ArraySegment[byte]' -ArgumentList @(, $bytes)
  [void]$Socket.SendAsync($seg, [System.Net.WebSockets.WebSocketMessageType]::Text, $true,
    [System.Threading.CancellationToken]::None).GetAwaiter().GetResult()
}

function Get-QueryToken([Uri]$Url) {
  foreach ($pair in $Url.Query.TrimStart('?').Split('&')) {
    $kv = $pair.Split('=', 2)
    if ($kv.Length -eq 2 -and $kv[0] -eq 'token') { return [Uri]::UnescapeDataString($kv[1]) }
  }
  return ''
}

function Receive-Loop($Socket) {
  $buffer = New-Object byte[] 8192
  $seg = New-Object 'System.ArraySegment[byte]' -ArgumentList @(, $buffer)
  $sb = New-Object System.Text.StringBuilder
  while ($Socket.State -eq [System.Net.WebSockets.WebSocketState]::Open -and -not $script:QuitRequested) {
    $task = $Socket.ReceiveAsync($seg, [System.Threading.CancellationToken]::None)
    # Wait in short slices so Ctrl+C stays responsive.
    while (-not $task.Wait(200)) { }
    $res = $task.Result
    if ($res.MessageType -eq [System.Net.WebSockets.WebSocketMessageType]::Close) { break }
    if ($res.MessageType -ne [System.Net.WebSockets.WebSocketMessageType]::Text) { continue }
    [void]$sb.Append([Text.Encoding]::UTF8.GetString($buffer, 0, $res.Count))
    if ($sb.Length -gt 65536) { [void]$sb.Clear(); continue }
    if (-not $res.EndOfMessage) { continue }
    $text = $sb.ToString()
    [void]$sb.Clear()
    try {
      Invoke-Input (ConvertFrom-Json $text)
    } catch {
      Write-Log "Ignored bad message: $($_.Exception.Message)"
    }
  }
}

# --- Stopping (and removing) itself once the session is over ---

$script:IdleSince = Get-Date
$script:EverConnected = $false

function Test-IdleExpired {
  if ($ExitAfterIdle -le 0) { return $false }
  $limit = $ExitAfterIdle
  # Right after setup the user still has to go back to the page and start sharing.
  if (-not $script:EverConnected) { $limit = [Math]::Max($limit, 600) }
  return (((Get-Date) - $script:IdleSince).TotalSeconds -ge $limit)
}

function Remove-Self {
  $dir = $PSScriptRoot
  # Only ever delete the installed copy, never a checkout the script is being run from.
  if ([string]::IsNullOrEmpty($dir) -or (Split-Path -Leaf $dir) -ne 'VRLobbyHelper') { return }
  Remove-ItemProperty -Path 'HKCU:\Software\Microsoft\Windows\CurrentVersion\Run' -Name 'VRLobbyHelper' -ErrorAction SilentlyContinue
  foreach ($name in 'start-helper.vbs', 'uninstall.cmd', 'desktop-agent.ps1') {
    Remove-Item -LiteralPath (Join-Path $dir $name) -Force -ErrorAction SilentlyContinue
  }
  # The folder itself goes only if nothing else is in it.
  if (@(Get-ChildItem -LiteralPath $dir -Force -ErrorAction SilentlyContinue).Count -eq 0) {
    Remove-Item -LiteralPath $dir -Force -ErrorAction SilentlyContinue
  }
}

if ([string]::IsNullOrEmpty($Token)) { $Token = New-Token }

$listener = New-Object System.Net.HttpListener
$listener.Prefixes.Add("http://localhost:$Port/")
try {
  $listener.Start()
} catch {
  # Another copy already owns the port (e.g. the installed helper): nothing more to do.
  Write-Host "Port $Port is already in use - is the helper already running? ($($_.Exception.Message))"
  exit 1
}

Write-Host ''
Write-Host "vr-lobby desktop agent listening on ws://localhost:$Port"
Write-Host "Token: $Token"
if ($TrustedOrigin.Count -gt 0) { Write-Host "Paired (no token needed) with: $($TrustedOrigin -join ', ')" }
Write-Host 'Paste the token into the page under "Desktop Control" (Advanced), then share a screen.'
if ($DryRun) { Write-Host 'DRY RUN: input is logged, not injected.' }
if ($ExitAfterIdle -gt 0) { Write-Host "Stops by itself $ExitAfterIdle s after the page disconnects." }
Write-Host 'Press Ctrl+C to stop.'
Write-Host ''

$expired = $false
try {
  while ($listener.IsListening) {
    $ctxTask = $listener.GetContextAsync()
    while (-not $ctxTask.Wait(200)) {
      if (Test-IdleExpired) { $expired = $true; break }
    }
    if ($expired) { Write-Log 'No page connected: session over, stopping'; break }
    $ctx = $ctxTask.Result
    $origin = $ctx.Request.Headers['Origin']
    $reject = 0
    if (-not $ctx.Request.IsWebSocketRequest) { $reject = 400 }
    elseif (-not [string]::IsNullOrEmpty($origin) -and ($TrustedOrigin -ccontains $origin)) { }
    elseif (-not (Test-OriginAllowed $origin)) { $reject = 403; Write-Log "Rejected origin '$origin' (allow it with -AllowedOrigin)" }
    elseif (-not (Test-TokenEqual (Get-QueryToken $ctx.Request.Url) $Token)) { $reject = 401; Write-Log "Rejected connection from $origin (wrong token)" }
    if ($reject -ne 0) {
      $ctx.Response.StatusCode = $reject
      $ctx.Response.Close()
      continue
    }

    $socket = $null
    try {
      $wsCtx = $ctx.AcceptWebSocketAsync([NullString]::Value).GetAwaiter().GetResult()
      $socket = $wsCtx.WebSocket
      Write-Log "Page connected from $origin"
      Send-Text $socket (ConvertTo-Json -Compress @{ t = 'hello'; version = $ProtocolVersion; dryRun = [bool]$DryRun })
      Receive-Loop $socket
    } catch {
      Write-Log "Connection error: $($_.Exception.Message)"
    } finally {
      # Never leave a button held down or a stale target behind when the page goes away.
      Release-Buttons
      $script:Target = $null
      if ($null -ne $socket) { $socket.Dispose(); $script:EverConnected = $true }
      $script:IdleSince = Get-Date
      Write-Log 'Page disconnected'
    }
    if ($script:QuitRequested) { Write-Log 'Page stopped sharing: stopping'; break }
  }
} finally {
  Release-Buttons
  $listener.Stop()
  $listener.Close()
  if ($expired -and $RemoveOnExit) { Remove-Self }
}
