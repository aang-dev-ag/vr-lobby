<#
.SYNOPSIS
  vr-lobby desktop input agent (Windows).

.DESCRIPTION
  A web page cannot move the mouse. This small local helper accepts pointer events from the
  vr-lobby page (over a WebSocket on localhost only) and injects them as real mouse input, so
  you can click and scroll the window or monitor you are sharing from inside VR. Only your
  own page talks to it: a friend in the lobby cannot control your desktop.

  For the game shelf it also tells the page which Steam games are installed on this PC (names,
  AppIDs and their cover pictures from Steam's local cache) and starts one of those games when
  the page asks. It can only start games from that list, through Steam itself, and programs the
  player has picked in a file dialog on this PC.

  While a page is connected it also watches whether a game on this PC is using the microphone, so
  the page can pause the lobby's voice chat until that game is closed. It never records anything.

  When the player's AI agent is turned on in the page, it starts the lobby bridge
  (tools/lobby-bridge) that the player has linked on this PC with "lobby-bridge --link-helper",
  hidden, gives the page the bridge's address and pairing token, and stops it again when the agent
  is turned off or the helper stops. The page can only ask for that one bridge: what is started is
  in a file that only programs on this PC can write.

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

.PARAMETER UpdateUrl
  Where this script is published, set by the installer to the site it was downloaded from. When
  the page asks for an update, the helper fetches its own replacement from this address only and
  restarts. The page can ask for that, but cannot supply the address or any code. Works only for
  the installed copy (a folder named VRLobbyHelper). Empty = updating from the page is off.

.PARAMETER SteamPath
  Steam's install folder, when it cannot be found from the registry (used for the game shelf).

.PARAMETER ProgramsFile
  Where the programs added to the game shelf are remembered. Default: programs.json in
  %LOCALAPPDATA%\VRLobbyHelper.

.PARAMETER BridgeFile
  Where "lobby-bridge --link-helper" has written how to start the lobby bridge. Default:
  bridge.json in %LOCALAPPDATA%\VRLobbyHelper. The bridge's messages go to bridge.log beside it.

.PARAMETER DryRun
  Log the input that would be injected, and the games and the bridge that would be started,
  instead of doing it.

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
  [string]$SteamPath = '',
  [string]$UpdateUrl = '',
  [string]$ProgramsFile = '',
  [string]$BridgeFile = '',
  [switch]$DryRun
)

$ErrorActionPreference = 'Stop'
# 2: game shelf (library / art / launch).
# 3: the game shelf lists VR games only and leaves out games hidden in Steam.
# 4: can replace itself with the published version when the page asks (update).
# 5: keeps programs other than Steam games, picked in a file dialog (program_add, program_remove).
# 6: tells the page while a game with its own voice chat is running (voice).
# 7: starts and stops the lobby bridge linked on this PC, for the page's AI agent (bridge).
# Raise this with EVERY change to this script, together with AGENT_LATEST_VERSION in
# web/src/screen/desktopAgent.ts: it is how the page and the helper tell that an update exists.
$ProtocolVersion = 8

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

  // The padding makes it as large as MOUSEINPUT on both x86 and x64, so that INPUT's size is right.
  [StructLayout(LayoutKind.Sequential)]
  public struct KEYBDINPUT {
    public ushort wVk; public ushort wScan; public uint dwFlags; public uint time; public IntPtr dwExtraInfo;
    public uint pad1; public uint pad2;
  }

  [StructLayout(LayoutKind.Sequential)]
  public struct KINPUT { public uint type; public KEYBDINPUT ki; }

  [DllImport("user32.dll", EntryPoint = "SendInput", SetLastError = true)]
  public static extern uint SendKeyInput(uint nInputs, KINPUT[] pInputs, int cbSize);
  [DllImport("user32.dll")] public static extern int GetSystemMetrics(int nIndex);
  [DllImport("user32.dll")] public static extern bool IsWindow(IntPtr hWnd);
  [DllImport("user32.dll")] public static extern bool IsIconic(IntPtr hWnd);
  [DllImport("user32.dll")] public static extern bool GetWindowRect(IntPtr hWnd, out RECT rect);
  [DllImport("user32.dll")] public static extern bool SetForegroundWindow(IntPtr hWnd);
  [DllImport("user32.dll")] public static extern IntPtr GetForegroundWindow();
  [DllImport("user32.dll")] public static extern IntPtr SetThreadDpiAwarenessContext(IntPtr ctx);
  [DllImport("dwmapi.dll")]
  public static extern int DwmGetWindowAttribute(IntPtr hWnd, int attr, out RECT rect, int size);

  // One key going down or up: a virtual key, or with KEYEVENTF_UNICODE (4) a UTF-16 unit in $scan.
  public static uint Key(ushort vk, ushort scan, uint flags) {
    KINPUT[] inputs = new KINPUT[1];
    inputs[0].type = 1; // INPUT_KEYBOARD
    inputs[0].ki.wVk = vk;
    inputs[0].ki.wScan = scan;
    inputs[0].ki.dwFlags = flags;
    return SendKeyInput(1, inputs, Marshal.SizeOf(typeof(KINPUT)));
  }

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
$script:RestartRequested = $false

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

# --- Dictated text. Control characters go as spaces, so that nothing presses Enter. ---

$MaxTyped = 2000
$KEYEVENTF_KEYUP = 0x0002
$KEYEVENTF_UNICODE = 0x0004

# $Vk is a virtual key, or 0 with KEYEVENTF_UNICODE and a UTF-16 unit in $Scan.
function Send-Key([int]$Vk, [int]$Scan, [int]$Flags) {
  [void][VrLobbyNative]::Key([uint16]$Vk, [uint16]$Scan, [uint32]$Flags)
}

function Send-Tap([int]$Vk) {
  Send-Key $Vk 0 0
  Send-Key $Vk 0 $KEYEVENTF_KEYUP
}

# True when there is a shared window or monitor to type into; a shared window is brought forward.
function Test-CanType {
  if ($null -eq (Get-TargetRect)) { return $false }
  Focus-Target
  return $true
}

function Send-Typed([string]$Text) {
  $clean = [regex]::Replace($Text, '\p{Cc}', ' ')
  if ($clean.Length -gt $MaxTyped) { $clean = $clean.Substring(0, $MaxTyped) }
  if ($clean.Length -eq 0 -or -not (Test-CanType)) { return }
  if ($DryRun) { Write-Log "DRYRUN type $($clean.Length) characters"; return }
  foreach ($unit in $clean.ToCharArray()) {
    Send-Key 0 ([int]$unit) $KEYEVENTF_UNICODE
    Send-Key 0 ([int]$unit) ($KEYEVENTF_UNICODE -bor $KEYEVENTF_KEYUP)
  }
}

function Send-Erase([int]$Count) {
  $n = [Math]::Min($MaxTyped, $Count)
  if ($n -le 0 -or -not (Test-CanType)) { return }
  if ($DryRun) { Write-Log "DRYRUN backspace x$n"; return }
  for ($i = 0; $i -lt $n; $i++) { Send-Tap 0x08 }
}

# Ctrl+A, then Backspace.
function Send-ClearField {
  if (-not (Test-CanType)) { return }
  if ($DryRun) { Write-Log 'DRYRUN clear field'; return }
  Send-Key 0x11 0 0
  Send-Tap 0x41
  Send-Key 0x11 0 $KEYEVENTF_KEYUP
  Send-Tap 0x08
}

# --- Game shelf: installed Steam games, their covers, and starting one ---

$script:GameIds = $null
# Install folder name under steamapps\common -> AppID, for the games in $GameIds only.
$script:GameFolders = @{}

function Get-SteamRoot {
  if (-not [string]::IsNullOrEmpty($SteamPath)) {
    if (Test-Path -LiteralPath $SteamPath) { return $SteamPath }
    return $null
  }
  if (-not $IsWin) { return $null }
  foreach ($probe in @(
      @{ Key = 'HKCU:\Software\Valve\Steam'; Name = 'SteamPath' },
      @{ Key = 'HKLM:\SOFTWARE\WOW6432Node\Valve\Steam'; Name = 'InstallPath' },
      @{ Key = 'HKLM:\SOFTWARE\Valve\Steam'; Name = 'InstallPath' })) {
    try {
      $p = [string](Get-ItemProperty -Path $probe.Key -Name $probe.Name -ErrorAction Stop).($probe.Name)
      if (-not [string]::IsNullOrEmpty($p) -and (Test-Path -LiteralPath $p)) { return $p }
    } catch { }
  }
  return $null
}

# Steam's own folder plus every extra library folder listed in libraryfolders.vdf.
function Get-SteamLibraryDirs([string]$Root) {
  $dirs = New-Object 'System.Collections.Generic.List[string]'
  $dirs.Add($Root)
  $vdf = Join-Path (Join-Path $Root 'steamapps') 'libraryfolders.vdf'
  if (Test-Path -LiteralPath $vdf) {
    $text = [IO.File]::ReadAllText($vdf, [Text.Encoding]::UTF8)
    foreach ($m in [regex]::Matches($text, '"path"\s+"((?:[^"\\]|\\.)*)"')) {
      $p = $m.Groups[1].Value.Replace('\\', '\')
      $known = $false
      foreach ($d in $dirs) {
        if ([string]::Equals($d.TrimEnd('\', '/'), $p.TrimEnd('\', '/'), [StringComparison]::OrdinalIgnoreCase)) { $known = $true }
      }
      if (-not $known -and (Test-Path -LiteralPath $p)) { $dirs.Add($p) }
    }
  }
  return $dirs
}

# AppIDs the player has hidden in their Steam library, over every Steam account on this PC.
# Returns @{ Ok; Ids }. Ok is false when the hidden list could not be read with certainty; the
# game shelf then shares nothing, rather than risk showing a game the player chose to hide.
function Get-SteamHiddenIds([string]$Root) {
  $ids = @{}
  $readable = 0
  $failed = $false
  $userdata = Join-Path $Root 'userdata'
  $accounts = @()
  if (Test-Path -LiteralPath $userdata) {
    $accounts = @(Get-ChildItem -LiteralPath $userdata -Directory -ErrorAction SilentlyContinue |
        Where-Object { $_.Name -match '^\d+$' -and $_.Name -ne '0' })
  }
  foreach ($acct in $accounts) {
    # Current Steam clients: collections (including "hidden") as JSON, synced with Steam Cloud.
    $cloud = Join-Path (Join-Path (Join-Path $acct.FullName 'config') 'cloudstorage') 'cloud-storage-namespace-1.json'
    if (Test-Path -LiteralPath $cloud) {
      try {
        $entries = ConvertFrom-Json ([IO.File]::ReadAllText($cloud, [Text.Encoding]::UTF8))
        foreach ($entry in @($entries)) {
          $rec = $null
          foreach ($part in @($entry)) {
            if ($null -ne $part -and $part -isnot [string] -and $null -ne $part.PSObject.Properties['key']) { $rec = $part }
          }
          if ($null -eq $rec -or [string]$rec.key -ne 'user-collections.hidden') { continue }
          if ($null -ne $rec.PSObject.Properties['is_deleted'] -and $rec.is_deleted -eq $true) { continue }
          if ($null -eq $rec.PSObject.Properties['value'] -or [string]::IsNullOrEmpty([string]$rec.value)) { continue }
          $coll = ConvertFrom-Json ([string]$rec.value)
          if ($null -ne $coll.PSObject.Properties['added']) {
            foreach ($a in @($coll.added)) { if ($null -ne $a) { $ids[[long]$a] = $true } }
          }
        }
        $readable++
      } catch { $failed = $true }
    }
    # Older Steam clients: "hidden" "1" under each app in sharedconfig.vdf.
    $shared = Join-Path (Join-Path (Join-Path $acct.FullName '7') 'remote') 'sharedconfig.vdf'
    if (Test-Path -LiteralPath $shared) {
      try {
        $stack = New-Object 'System.Collections.Generic.List[string]'
        $pending = ''
        foreach ($line in [IO.File]::ReadAllLines($shared, [Text.Encoding]::UTF8)) {
          $t = $line.Trim()
          if ($t -eq '{') { $stack.Add($pending); $pending = ''; continue }
          if ($t -eq '}') { if ($stack.Count -gt 0) { $stack.RemoveAt($stack.Count - 1) }; continue }
          $m = [regex]::Match($t, '^"([^"]*)"(?:\s+"([^"]*)")?$')
          if (-not $m.Success) { continue }
          if (-not $m.Groups[2].Success) { $pending = $m.Groups[1].Value; continue }
          if ($m.Groups[1].Value -ieq 'hidden' -and $m.Groups[2].Value -eq '1' -and $stack.Count -gt 0) {
            $app = $stack[$stack.Count - 1]
            if ($app -match '^\d{1,10}$') { $ids[[long]$app] = $true }
          }
        }
        $readable++
      } catch { $failed = $true }
    }
  }
  return @{ Ok = (-not $failed -and $readable -gt 0); Ids = $ids }
}

# AppIDs of installed games that can run in VR. SteamVR keeps a list of them
# (config\steamapps.vrmanifest, keys "steam.app.<AppID>"). Without that list, a game counts as
# VR when its install folder ships a VR runtime library.
function Get-SteamVrIds([string]$Root, $InstallDirs) {
  $ids = @{}
  $manifest = Join-Path (Join-Path $Root 'config') 'steamapps.vrmanifest'
  if (Test-Path -LiteralPath $manifest) {
    try {
      $doc = ConvertFrom-Json ([IO.File]::ReadAllText($manifest, [Text.Encoding]::UTF8))
      foreach ($app in @($doc.applications)) {
        $m = [regex]::Match([string]$app.app_key, '^steam\.app\.(\d{1,10})$')
        if ($m.Success) { $ids[[long]$m.Groups[1].Value] = $true }
      }
    } catch { }
  }
  if ($ids.Count -gt 0) { return $ids }
  foreach ($id in @($InstallDirs.Keys)) {
    $dir = $InstallDirs[$id]
    if (-not (Test-Path -LiteralPath $dir)) { continue }
    $hit = Get-ChildItem -LiteralPath $dir -Recurse -Depth 5 -File -ErrorAction SilentlyContinue |
      Where-Object { @('openvr_api.dll', 'openxr_loader.dll', 'OVRPlugin.dll', 'LibOVRRT64_1.dll') -contains $_.Name } |
      Select-Object -First 1
    if ($null -ne $hit) { $ids[[long]$id] = $true }
  }
  return $ids
}

# Why the last list is empty, for the page: '' (nothing wrong), or 'hidden' (the hidden-games
# list could not be checked, so nothing is shared).
$script:GameProblem = ''
# How many installed VR games were left out because they are hidden in Steam (a count only).
$script:GameHiddenCount = 0

# Installed VR games that are not hidden in Steam, as @{ id; name }, sorted by name.
# $null when Steam is not on this PC.
function Get-SteamGames {
  $root = Get-SteamRoot
  if ($null -eq $root) { return $null }
  $script:GameProblem = ''
  $script:GameHiddenCount = 0
  $hidden = Get-SteamHiddenIds $root
  if (-not $hidden.Ok) {
    # Fail closed: no list, and nothing can be started from the shelf either.
    $script:GameProblem = 'hidden'
    $script:GameIds = @{}
    $script:GameFolders = @{}
    return , @()
  }
  $byId = @{}
  $installDirs = @{}
  foreach ($dir in (Get-SteamLibraryDirs $root)) {
    $apps = Join-Path $dir 'steamapps'
    if (-not (Test-Path -LiteralPath $apps)) { continue }
    foreach ($file in (Get-ChildItem -LiteralPath $apps -Filter 'appmanifest_*.acf' -File -ErrorAction SilentlyContinue)) {
      try {
        $text = [IO.File]::ReadAllText($file.FullName, [Text.Encoding]::UTF8)
        $idMatch = [regex]::Match($text, '"appid"\s+"(\d{1,10})"')
        $nameMatch = [regex]::Match($text, '"name"\s+"((?:[^"\\]|\\.)*)"')
        if (-not $idMatch.Success -or -not $nameMatch.Success) { continue }
        $id = [long]$idMatch.Groups[1].Value
        $name = $nameMatch.Groups[1].Value.Replace('\"', '"').Replace('\\', '\').Trim()
        if ($id -le 0 -or $id -gt 4294967295 -or [string]::IsNullOrEmpty($name)) { continue }
        # Only fully installed apps (StateFlags bit 4), and not Steam's own runtimes and tools.
        $flags = [regex]::Match($text, '"StateFlags"\s+"(\d+)"')
        if ($flags.Success -and (([long]$flags.Groups[1].Value) -band 4) -eq 0) { continue }
        if ($id -eq 228980 -or $id -eq 250820) { continue }
        if ($name -match '^(Steamworks Common|Steam Linux Runtime|Proton\b|SteamVR\b)') { continue }
        if ($name.Length -gt 128) { $name = $name.Substring(0, 128) }
        $byId[$id] = $name
        $dirMatch = [regex]::Match($text, '"installdir"\s+"((?:[^"\\]|\\.)*)"')
        if ($dirMatch.Success) {
          $installDirs[$id] = Join-Path (Join-Path $apps 'common') $dirMatch.Groups[1].Value.Replace('\\', '\')
        }
      } catch { }
    }
  }
  $vr = Get-SteamVrIds $root $installDirs
  foreach ($id in @($byId.Keys)) {
    if (-not $vr.ContainsKey([long]$id)) { $byId.Remove($id); continue }
    if ($hidden.Ids.ContainsKey([long]$id)) { $byId.Remove($id); $script:GameHiddenCount++ }
  }
  $list = @($byId.GetEnumerator() | Sort-Object -Property Value, Name | Select-Object -First 200 |
      ForEach-Object { @{ id = $_.Name; name = $_.Value } })
  $ids = @{}
  foreach ($g in $list) { $ids[[long]$g.id] = $true }
  $script:GameIds = $ids
  $folders = @{}
  foreach ($id in $ids.Keys) {
    if ($installDirs.ContainsKey($id)) { $folders[(Split-Path -Leaf $installDirs[$id])] = $id }
  }
  $script:GameFolders = $folders
  # The comma keeps an empty or one-item list an array instead of unrolling it.
  return , $list
}

# The cover Steam has already downloaded for a game, if any (portrait cover preferred).
function Get-SteamArtFile([long]$Id) {
  $root = Get-SteamRoot
  if ($null -eq $root) { return $null }
  $cache = Join-Path (Join-Path $root 'appcache') 'librarycache'
  $wanted = @('library_600x900.jpg', 'library_capsule.jpg', 'library_header.jpg', 'header.jpg')
  $appDir = Join-Path $cache ([string]$Id)
  if (Test-Path -LiteralPath $appDir) {
    # Newer Steam clients keep each picture in a per-version subfolder.
    $files = @(Get-ChildItem -LiteralPath $appDir -Recurse -File -ErrorAction SilentlyContinue)
    foreach ($name in $wanted) {
      $hit = $files | Where-Object { $_.Name -eq $name } | Select-Object -First 1
      if ($null -ne $hit) { return $hit.FullName }
    }
  }
  foreach ($name in @('library_600x900.jpg', 'header.jpg')) {
    $flat = Join-Path $cache ("{0}_{1}" -f $Id, $name)
    if (Test-Path -LiteralPath $flat) { return $flat }
  }
  return $null
}

function Send-Json($Socket, $Value) {
  Send-Text $Socket (ConvertTo-Json -Compress -Depth 4 $Value)
}

# --- Game shelf: programs other than Steam games ---
# The player picks them in a file dialog on this PC. The page can ask for that dialog, and later
# for a program by its id, but it never supplies or learns a path.

if ([string]::IsNullOrEmpty($ProgramsFile) -and -not [string]::IsNullOrEmpty($env:LOCALAPPDATA)) {
  $ProgramsFile = Join-Path (Join-Path $env:LOCALAPPDATA 'VRLobbyHelper') 'programs.json'
}
$ProgramTypes = @('.exe', '.lnk', '.url', '.bat', '.cmd')
# Steam's own AppIDs are far below this, so a program's id can never be taken for a game's.
$FirstProgramId = [long]2147483648
$MaxPrograms = 50
$script:Programs = $null
$script:ProgramPick = $null

# The saved programs, as a list of @{ id; name; path }.
function Get-Programs {
  if ($null -ne $script:Programs) { return , $script:Programs }
  $list = New-Object 'System.Collections.Generic.List[object]'
  if (-not [string]::IsNullOrEmpty($ProgramsFile) -and (Test-Path -LiteralPath $ProgramsFile)) {
    # Left to throw if unreadable, so that saving never replaces a list that was not understood.
    $doc = ConvertFrom-Json ([IO.File]::ReadAllText($ProgramsFile, [Text.Encoding]::UTF8))
    foreach ($p in @($doc.programs)) {
      if ($null -eq $p -or [long]$p.id -lt $FirstProgramId -or [long]$p.id -gt 4294967295) { continue }
      if ($ProgramTypes -notcontains [IO.Path]::GetExtension([string]$p.path)) { continue }
      $list.Add(@{ id = [long]$p.id; name = [string]$p.name; path = [string]$p.path })
    }
  }
  $script:Programs = $list
  return , $list
}

function Save-Programs($List) {
  if ([string]::IsNullOrEmpty($ProgramsFile)) { throw 'there is no place to save programs' }
  [void][IO.Directory]::CreateDirectory((Split-Path -Parent $ProgramsFile))
  $staged = "$ProgramsFile.new"
  $json = ConvertTo-Json -Depth 4 @{ programs = @($List.ToArray()) }
  [IO.File]::WriteAllText($staged, $json, (New-Object Text.UTF8Encoding $false))
  Move-Item -LiteralPath $staged -Destination $ProgramsFile -Force
  $script:Programs = $List
}

# What the page gets to see: never the path.
function Get-ProgramSummaries {
  try {
    (Get-Programs).ToArray() | ForEach-Object { @{ id = $_.id; name = $_.name } }
  } catch {
    Write-Log "Programs: could not read ${ProgramsFile}: $($_.Exception.Message)"
  }
}

function Get-ProgramName([string]$Path) {
  $name = ''
  if ([IO.Path]::GetExtension($Path) -eq '.exe') {
    try { $name = [string][Diagnostics.FileVersionInfo]::GetVersionInfo($Path).FileDescription } catch { }
  }
  if ([string]::IsNullOrWhiteSpace($name)) { $name = [IO.Path]::GetFileNameWithoutExtension($Path) }
  $name = ($name -replace ' - Shortcut$', '').Trim()
  if ($name.Length -gt 128) { $name = $name.Substring(0, 128) }
  return $name
}

# Remembers a program and returns its id. The id comes from the name, so that the same program
# is recognised as such on both players' PCs.
function Add-Program([string]$Path) {
  if ($ProgramTypes -notcontains [IO.Path]::GetExtension($Path)) { throw 'that is not a program or shortcut' }
  if (-not [IO.File]::Exists($Path)) { throw 'that file does not exist' }
  $list = New-Object 'System.Collections.Generic.List[object]'
  foreach ($p in (Get-Programs)) {
    if ([string]::Equals($p.path, $Path, [StringComparison]::OrdinalIgnoreCase)) { return $p.id }
    $list.Add($p)
  }
  if ($list.Count -ge $MaxPrograms) { throw "no more than $MaxPrograms programs fit; remove one first" }
  $name = Get-ProgramName $Path
  $sha = [Security.Cryptography.SHA256]::Create()
  $hash = $sha.ComputeHash([Text.Encoding]::UTF8.GetBytes($name.ToLowerInvariant()))
  $sha.Dispose()
  $offset = [long][BitConverter]::ToUInt32($hash, 0) % $FirstProgramId
  while (@($list | Where-Object { $_.id -eq ($FirstProgramId + $offset) }).Count -gt 0) {
    $offset = ($offset + 1) % $FirstProgramId
  }
  $id = $FirstProgramId + $offset
  $list.Add(@{ id = $id; name = $name; path = $Path })
  Save-Programs $list
  return $id
}

function Remove-Program([long]$Id) {
  $list = New-Object 'System.Collections.Generic.List[object]'
  foreach ($p in (Get-Programs)) { if ($p.id -ne $Id) { $list.Add($p) } }
  Save-Programs $list
}

function Find-Program([long]$Id) {
  try {
    foreach ($p in (Get-Programs)) { if ($p.id -eq $Id) { return $p } }
  } catch { }
  return $null
}

function Send-Programs($Socket, [long]$Added, [string]$Message) {
  Send-Json $Socket @{ t = 'programs'; programs = @(Get-ProgramSummaries); added = $Added; message = $Message }
}

# Opens the file dialog on a thread of its own, so the pointer keeps working while it is up (it
# can be operated from VR on a shared screen). Complete-ProgramPick collects the answer.
function Start-ProgramPick {
  if ($null -ne $script:ProgramPick) { throw 'the file dialog is already open on this PC' }
  if (-not $IsWin) { throw 'programs can only be picked on Windows' }
  $runspace = [Management.Automation.Runspaces.RunspaceFactory]::CreateRunspace()
  $runspace.ApartmentState = [Threading.ApartmentState]::STA
  $runspace.Open()
  $ps = [PowerShell]::Create()
  $ps.Runspace = $runspace
  [void]$ps.AddScript({
      Add-Type -AssemblyName System.Windows.Forms
      # The helper has no window: without an owner on top the dialog could open behind the browser.
      $owner = New-Object System.Windows.Forms.Form
      $owner.TopMost = $true
      $owner.ShowInTaskbar = $false
      $owner.Opacity = 0
      $owner.StartPosition = 'CenterScreen'
      $dialog = New-Object System.Windows.Forms.OpenFileDialog
      $dialog.Title = 'VR Lobby: choose a program for your game shelf'
      $dialog.Filter = 'Programs and shortcuts|*.exe;*.lnk;*.url;*.bat;*.cmd'
      # Keep a shortcut as it is: it may carry options the program needs.
      $dialog.DereferenceLinks = $false
      $dialog.InitialDirectory = [Environment]::GetFolderPath('CommonPrograms')
      try {
        $owner.Show()
        $owner.Activate()
        if ($dialog.ShowDialog($owner) -eq [System.Windows.Forms.DialogResult]::OK) { $dialog.FileName }
      } finally {
        $dialog.Dispose()
        $owner.Dispose()
      }
    })
  $script:ProgramPick = @{ ps = $ps; runspace = $runspace; async = $ps.BeginInvoke() }
}

# Called regularly. $Socket is $null when no page is connected; the program is kept all the same.
function Complete-ProgramPick($Socket) {
  $pick = $script:ProgramPick
  if ($null -eq $pick -or -not $pick.async.IsCompleted) { return }
  $script:ProgramPick = $null
  $added = [long]0
  $message = ''
  try {
    $path = [string](@($pick.ps.EndInvoke($pick.async)) | Select-Object -First 1)
    if ($pick.ps.Streams.Error.Count -gt 0) { throw $pick.ps.Streams.Error[0].Exception }
    if (-not [string]::IsNullOrEmpty($path)) {
      $added = [long](Add-Program $path)
      Write-Log "Programs: added $path"
    }
  } catch {
    $message = $_.Exception.Message
    Write-Log "Programs: nothing added: $message"
  } finally {
    $pick.ps.Dispose()
    $pick.runspace.Dispose()
  }
  if ($null -ne $Socket) { Send-Programs $Socket $added $message }
}

function Invoke-Shelf($Msg, $Socket) {
  switch ([string]$Msg.t) {
    'library' {
      $games = Get-SteamGames
      if ($null -eq $games) {
        Write-Log 'Game shelf: Steam was not found on this PC'
        Send-Json $Socket @{ t = 'library'; steam = $false; games = @(); programs = @(Get-ProgramSummaries) }
      } else {
        if ($script:GameProblem -eq 'hidden') {
          Write-Log 'Game shelf: could not check which games are hidden in Steam; sharing none'
        } else {
          Write-Log "Game shelf: $($games.Count) installed VR games ($($script:GameHiddenCount) hidden in Steam left out)"
        }
        Send-Json $Socket @{ t = 'library'; steam = $true; games = @($games); programs = @(Get-ProgramSummaries); problem = $script:GameProblem; hidden = $script:GameHiddenCount }
      }
      return $true
    }
    'art' {
      $id = [long]$Msg.id
      $data = ''
      if ($null -eq $script:GameIds) { [void](Get-SteamGames) }
      if ($null -ne $script:GameIds -and $script:GameIds.ContainsKey($id)) {
        $file = Get-SteamArtFile $id
        # Covers are a few hundred KB at most; never send anything larger.
        if ($null -ne $file -and (Get-Item -LiteralPath $file).Length -le 2MB) {
          $data = [Convert]::ToBase64String([IO.File]::ReadAllBytes($file))
        }
      }
      Send-Json $Socket @{ t = 'art'; id = $id; mime = 'image/jpeg'; data = $data }
      return $true
    }
    'program_add' {
      # Anything else in the message is ignored: what gets added is only ever up to the player.
      try { Start-ProgramPick } catch { Send-Programs $Socket 0 $_.Exception.Message }
      return $true
    }
    'program_remove' {
      $message = ''
      try { Remove-Program ([long]$Msg.id) } catch { $message = $_.Exception.Message }
      Send-Programs $Socket 0 $message
      return $true
    }
    'launch' {
      $id = [long]$Msg.id
      if ($id -ge $FirstProgramId) {
        $program = Find-Program $id
        $ok = ($null -ne $program)
        if (-not $ok) {
          Write-Log "Game shelf: refused to start program $id (not one that was added here)"
        } elseif ($DryRun) {
          Write-Log "DRYRUN start $($program.path)"
        } else {
          try {
            # As if it had been double-clicked.
            $start = New-Object Diagnostics.ProcessStartInfo $program.path
            $start.UseShellExecute = $true
            $start.WorkingDirectory = Split-Path -Parent $program.path
            [void][Diagnostics.Process]::Start($start)
            Write-Log "Game shelf: started $($program.path)"
          } catch {
            $ok = $false
            Write-Log "Game shelf: could not start $($program.path): $($_.Exception.Message)"
          }
        }
        Send-Json $Socket @{ t = 'launched'; id = $id; ok = [bool]$ok }
        return $true
      }
      if ($null -eq $script:GameIds) { [void](Get-SteamGames) }
      $ok = ($null -ne $script:GameIds -and $script:GameIds.ContainsKey($id))
      if (-not $ok) {
        Write-Log "Game shelf: refused to start app $id (not an installed game)"
      } elseif ($DryRun) {
        Write-Log "DRYRUN launch steam://rungameid/$id"
      } else {
        try {
          # Steam starts the game exactly as if it had been clicked in the library.
          Start-Process "steam://rungameid/$id"
          Write-Log "Game shelf: started app $id"
        } catch {
          $ok = $false
          Write-Log "Game shelf: could not start app ${id}: $($_.Exception.Message)"
        }
      }
      Send-Json $Socket @{ t = 'launched'; id = $id; ok = [bool]$ok }
      return $true
    }
  }
  return $false
}

# --- Games with their own voice chat ---
# Windows' audio system knows which programs are recording right now. (Its privacy record in the
# registry, ConsentStore, does not do: Windows 11 build 26300 was seen to leave it untouched.)
# A game that opens the microphone counts as having voice chat from then on until it is closed,
# so push-to-talk or a pause between matches does not switch the lobby's voice back on in the
# middle of a game.

if ($IsWin) {
  Add-Type @'
using System;
using System.Collections.Generic;
using System.Runtime.InteropServices;
using System.Text;

public static class VrLobbyMic {
  [ComImport, Guid("BCDE0395-E52F-467C-8E3D-C4579291692E")]
  class DeviceEnumerator { }

  // Only the methods used here are spelled out; the others just hold their place in the vtable.
  [ComImport, InterfaceType(ComInterfaceType.InterfaceIsIUnknown), Guid("A95664D2-9614-4F35-A746-DE8DB63617E6")]
  interface IMMDeviceEnumerator {
    [PreserveSig] int EnumAudioEndpoints(int flow, int stateMask, out IMMDeviceCollection devices);
  }
  [ComImport, InterfaceType(ComInterfaceType.InterfaceIsIUnknown), Guid("0BD7A1BE-7A1A-44DB-8397-CC5392387B5E")]
  interface IMMDeviceCollection {
    [PreserveSig] int GetCount(out int count);
    [PreserveSig] int Item(int index, out IMMDevice device);
  }
  [ComImport, InterfaceType(ComInterfaceType.InterfaceIsIUnknown), Guid("D666063F-1587-4E43-81F1-B948E807363F")]
  interface IMMDevice {
    [PreserveSig] int Activate(ref Guid iid, int context, IntPtr args, [MarshalAs(UnmanagedType.IUnknown)] out object result);
  }
  [ComImport, InterfaceType(ComInterfaceType.InterfaceIsIUnknown), Guid("77AA99A0-1BD6-484F-8BC7-2C654C9A9B6F")]
  interface IAudioSessionManager2 {
    void GetAudioSessionControl();
    void GetSimpleAudioVolume();
    [PreserveSig] int GetSessionEnumerator(out IAudioSessionEnumerator sessions);
  }
  [ComImport, InterfaceType(ComInterfaceType.InterfaceIsIUnknown), Guid("E2F5BB11-0570-40CA-ACDD-3AA01277DEE8")]
  interface IAudioSessionEnumerator {
    [PreserveSig] int GetCount(out int count);
    [PreserveSig] int GetSession(int index, [MarshalAs(UnmanagedType.IUnknown)] out object session);
  }
  [ComImport, InterfaceType(ComInterfaceType.InterfaceIsIUnknown), Guid("BFB7FF88-7239-4FC9-8FA2-07C950BE9C6D")]
  interface IAudioSessionControl2 {
    [PreserveSig] int GetState(out int state);
    void GetDisplayName();
    void SetDisplayName();
    void GetIconPath();
    void SetIconPath();
    void GetGroupingParam();
    void SetGroupingParam();
    void RegisterAudioSessionNotification();
    void UnregisterAudioSessionNotification();
    void GetSessionIdentifier();
    void GetSessionInstanceIdentifier();
    [PreserveSig] int GetProcessId(out uint pid);
  }

  [DllImport("kernel32.dll")] static extern IntPtr OpenProcess(uint access, bool inherit, uint pid);
  [DllImport("kernel32.dll")] static extern bool CloseHandle(IntPtr handle);
  [DllImport("kernel32.dll", CharSet = CharSet.Unicode)]
  static extern bool QueryFullProcessImageName(IntPtr process, uint flags, StringBuilder path, ref uint size);

  static void Release(object com) { if (com != null) Marshal.ReleaseComObject(com); }

  // The processes that are recording from any microphone at this moment. Opens none itself.
  public static uint[] RecordingProcesses() {
    List<uint> pids = new List<uint>();
    object enumerator = new DeviceEnumerator();
    IMMDeviceCollection devices = null;
    try {
      // 1 = eCapture, 1 = DEVICE_STATE_ACTIVE
      if (((IMMDeviceEnumerator)enumerator).EnumAudioEndpoints(1, 1, out devices) != 0) return pids.ToArray();
      int count;
      devices.GetCount(out count);
      for (int i = 0; i < count; i++) AddRecording(devices, i, pids);
    } finally { Release(devices); Release(enumerator); }
    return pids.ToArray();
  }

  static void AddRecording(IMMDeviceCollection devices, int index, List<uint> pids) {
    IMMDevice device = null;
    object manager = null;
    IAudioSessionEnumerator sessions = null;
    try {
      Guid iid = typeof(IAudioSessionManager2).GUID;
      // 23 = CLSCTX_ALL. A device can be unplugged at any point: skip it then.
      if (devices.Item(index, out device) != 0 || device.Activate(ref iid, 23, IntPtr.Zero, out manager) != 0) return;
      if (((IAudioSessionManager2)manager).GetSessionEnumerator(out sessions) != 0) return;
      int count;
      sessions.GetCount(out count);
      for (int i = 0; i < count; i++) {
        object session;
        if (sessions.GetSession(i, out session) != 0) continue;
        try {
          IAudioSessionControl2 control = (IAudioSessionControl2)session;
          int state;
          uint pid;
          // 1 = AudioSessionStateActive
          if (control.GetState(out state) != 0 || state != 1) continue;
          if (control.GetProcessId(out pid) >= 0 && pid != 0 && !pids.Contains(pid)) pids.Add(pid);
        } finally { Release(session); }
      }
    } finally { Release(sessions); Release(manager); Release(device); }
  }

  // Unlike Process.MainModule this needs only the limited right that Windows also grants for
  // programs run as administrator and most games with anti-cheat. '' when it is refused.
  public static string ProcessPath(uint pid) {
    IntPtr process = OpenProcess(0x1000, false, pid); // PROCESS_QUERY_LIMITED_INFORMATION
    if (process == IntPtr.Zero) return "";
    try {
      StringBuilder path = new StringBuilder(32768);
      uint size = (uint)path.Capacity;
      return QueryFullProcessImageName(process, 0, path, ref size) ? path.ToString() : "";
    } finally { CloseHandle(process); }
  }
}
'@
}
# Installed through Steam or added to the shelf, but not games with voice chat. The lobby itself
# runs in a browser and holds the microphone the whole time.
$NotGameFolders = @('SteamVR', 'Steamworks Shared', 'OBS Studio', 'Soundpad', 'VoiceMod', 'fpsVR', 'XSOverlay', 'OVR Toolkit', 'OVR_AdvancedSettings')
$BrowserExes = @('chrome.exe', 'msedge.exe', 'firefox.exe', 'brave.exe', 'vivaldi.exe', 'opera.exe', 'chromium.exe')
$VoiceScanSeconds = 2
# Running games that have used the microphone, by the path of the program with every \ written as #.
$script:VoiceGames = @{}
$script:VoiceSent = $null
$script:NextVoiceScan = [DateTime]::MinValue
$script:ProgramFolders = $null
$script:ProgramFoldersFor = $null

# Folder (or, for a program in a folder shared with others, file) of each added program -> its id.
function Get-ProgramFolders {
  $list = $null
  try { $list = Get-Programs } catch { return @{} }
  if ($null -ne $script:ProgramFolders -and [object]::ReferenceEquals($list, $script:ProgramFoldersFor)) { return $script:ProgramFolders }
  $folders = @{}
  foreach ($p in $list) {
    $exe = $p.path
    if ([IO.Path]::GetExtension($exe) -eq '.lnk') {
      try { $exe = [string](New-Object -ComObject WScript.Shell).CreateShortcut($exe).TargetPath } catch { $exe = '' }
    }
    if ([IO.Path]::GetExtension($exe) -ne '.exe') { continue }
    $key = $exe.Replace('\', '#')
    $folder = $key.Substring(0, $key.LastIndexOf('#') + 1)
    # The game proper often sits in a subfolder of its launcher. Not for C:\ or C:\Program Files,
    # which hold much else.
    if ($folder.Split('#').Count -ge 4) { $folders[$folder] = $p.id } else { $folders[$key] = $p.id }
  }
  $script:ProgramFolders = $folders
  $script:ProgramFoldersFor = $list
  return $folders
}

# The id of the game a program belongs to, 0 for a game the page has not been told about (for
# example one hidden in Steam), or -1 when it is not a game.
function Get-VoiceGameId([string]$Key) {
  if ($BrowserExes -contains $Key.Substring($Key.LastIndexOf('#') + 1)) { return -1 }
  $m = [regex]::Match($Key, '#steamapps#common#([^#]+)#', 'IgnoreCase')
  if ($m.Success) {
    $folder = $m.Groups[1].Value
    if ($NotGameFolders -contains $folder) { return -1 }
    if ($script:GameFolders.ContainsKey($folder)) { return [long]$script:GameFolders[$folder] }
    return 0
  }
  $folders = Get-ProgramFolders
  foreach ($prefix in $folders.Keys) {
    if ($Key.StartsWith($prefix, [StringComparison]::OrdinalIgnoreCase)) { return [long]$folders[$prefix] }
  }
  return -1
}

# Games that have the microphone open right now.
function Get-MicrophoneGames {
  if (-not $IsWin) { return }
  foreach ($id in [VrLobbyMic]::RecordingProcesses()) {
    $path = [VrLobbyMic]::ProcessPath($id)
    if ([string]::IsNullOrEmpty($path)) { continue }
    $key = $path.Replace('\', '#')
    if ((Get-VoiceGameId $key) -ge 0) { $key }
  }
}

function Test-ProgramRunning([string]$Key) {
  $file = $Key.Substring($Key.LastIndexOf('#') + 1)
  $running = $false
  foreach ($proc in [Diagnostics.Process]::GetProcessesByName([IO.Path]::GetFileNameWithoutExtension($file))) {
    $path = ''
    # If a program does not reveal its path, the name has to do.
    try { if ($IsWin) { $path = [VrLobbyMic]::ProcessPath([uint32]$proc.Id) } else { $path = [string]$proc.MainModule.FileName } } catch { }
    if ([string]::IsNullOrEmpty($path) -or $path.Replace('\', '#') -eq $Key) { $running = $true }
    $proc.Dispose()
  }
  return $running
}

# Called regularly while a page is connected; tells it when the list of such games changes.
function Update-GameVoice($Socket) {
  $now = [DateTime]::UtcNow
  if ($now -lt $script:NextVoiceScan) { return }
  $script:NextVoiceScan = $now.AddSeconds($VoiceScanSeconds)
  try {
    foreach ($key in @(Get-MicrophoneGames)) {
      # It may have closed since it was seen recording.
      if (-not $script:VoiceGames.ContainsKey($key) -and (Test-ProgramRunning $key)) {
        $script:VoiceGames[$key] = $true
        Write-Log "Voice: $($key.Replace('#', '\')) is using the microphone"
      }
    }
    foreach ($key in @($script:VoiceGames.Keys)) {
      if (-not (Test-ProgramRunning $key)) {
        $script:VoiceGames.Remove($key)
        Write-Log "Voice: $($key.Replace('#', '\')) was closed"
      }
    }
  } catch {
    Write-Log "Voice: could not check for games: $($_.Exception.Message)"
  }
  # A program removed from the shelf while it runs is still a game the page does not know (0).
  $ids = @($script:VoiceGames.Keys | ForEach-Object { [Math]::Max([long]0, [long](Get-VoiceGameId $_)) } | Sort-Object -Unique)
  $text = $ids -join ','
  if ($text -ceq $script:VoiceSent) { return }
  Send-Json $Socket @{ t = 'voice'; games = $ids }
  $script:VoiceSent = $text
}

# --- The lobby bridge, for the player's AI agent ---
# "lobby-bridge --link-helper", run by the player on this PC, writes $BridgeFile. The page can ask
# for that bridge to be started or stopped, but it never supplies or learns the command. Pages get
# the pairing token only over a connection that has been accepted below, and such a page can already
# move the mouse.

if ([string]::IsNullOrEmpty($BridgeFile)) {
  if (-not [string]::IsNullOrEmpty($env:LOCALAPPDATA)) {
    $BridgeFile = Join-Path (Join-Path $env:LOCALAPPDATA 'VRLobbyHelper') 'bridge.json'
  }
} else {
  # The bridge runs in another folder, so its log needs a full path.
  $BridgeFile = $ExecutionContext.SessionState.Path.GetUnresolvedProviderPathFromPSPath($BridgeFile)
}
$BridgeStartSeconds = 15
# The bridge this helper has started, if any. One that was started by hand is never in here.
$script:Bridge = $null
# While it is starting: @{ link; until }.
$script:BridgeStarting = $null

function Test-BridgeLinked {
  return (-not [string]::IsNullOrEmpty($BridgeFile) -and [IO.File]::Exists($BridgeFile))
}

# A full path with a drive letter: not a relative one, and not one on a server (\\server\share).
function Test-LocalPath([string]$Path) {
  if ($IsWin) { return ($Path -match '^[A-Za-z]:\\') }
  return $Path.StartsWith('/')
}

# The link file, checked. Throws a message fit for the page, so without any path in it.
function Get-BridgeLink {
  if (-not (Test-BridgeLinked)) { throw 'no lobby bridge is linked to the helper on this PC' }
  $bad = 'the link to the lobby bridge is damaged; run lobby-bridge --link-helper again'
  if ((New-Object IO.FileInfo $BridgeFile).Length -gt 64KB) { throw $bad }
  $doc = $null
  try { $doc = ConvertFrom-Json ([IO.File]::ReadAllText($BridgeFile, [Text.Encoding]::UTF8)) } catch { }
  if ($null -eq $doc) { throw $bad }
  foreach ($path in @($doc.node, $doc.script, $doc.cwd, $doc.tokenFile)) {
    if ($path -isnot [string] -or $path.Length -gt 1024 -or -not (Test-LocalPath $path)) { throw $bad }
  }
  if ($doc.port -isnot [int] -and $doc.port -isnot [long]) { throw $bad }
  if ($doc.port -lt 1024 -or $doc.port -gt 65535) { throw $bad }
  if ($null -eq $doc.args) { throw $bad }
  $list = @($doc.args)
  if ($list.Count -gt 100) { throw $bad }
  foreach ($a in $list) {
    if ($a -isnot [string] -or $a.Length -gt 8192 -or $a.IndexOf([char]0) -ge 0) { throw $bad }
  }
  if (-not [IO.File]::Exists($doc.node)) { throw 'Node is no longer where it was; run lobby-bridge --link-helper again' }
  if (-not [IO.File]::Exists($doc.script)) { throw 'the lobby bridge is no longer where it was; run lobby-bridge --link-helper again' }
  if (-not [IO.Directory]::Exists($doc.cwd)) { throw 'the folder the lobby bridge was linked from is gone; run lobby-bridge --link-helper again' }
  if (@('node.exe', 'node') -notcontains [IO.Path]::GetFileName($doc.node)) { throw $bad }
  if ([IO.Path]::GetFileName($doc.script) -ne 'lobby-bridge.js') { throw $bad }
  return @{ node = $doc.node; script = $doc.script; cwd = $doc.cwd; tokenFile = $doc.tokenFile; port = [int]$doc.port; arguments = $list }
}

# One argument, quoted so that a Windows program reads it back unchanged (CommandLineToArgvW).
# Keep in step with the copy in tools/lobby-bridge/test/winArgument.js, which is what gets tested.
function ConvertTo-WinArgument([string]$Value) {
  if ($Value -ne '' -and $Value -notmatch '[\s"]') { return $Value }
  # Backslashes only count in front of a quote: there each is doubled, and the quote gets one of its own.
  $escaped = [regex]::Replace($Value, '(\\*)"', '$1$1\"')
  $escaped = [regex]::Replace($escaped, '(\\+)\z', '$1$1')
  return ('"' + $escaped + '"')
}

# Whether something on this PC answers on the port. Looked up, not tried: Windows takes a while to
# refuse a connection, and the pointer has to keep moving meanwhile.
function Test-BridgePort([int]$Number) {
  try {
    foreach ($end in [Net.NetworkInformation.IPGlobalProperties]::GetIPGlobalProperties().GetActiveTcpListeners()) {
      if ($end.Port -eq $Number -and @('127.0.0.1', '0.0.0.0') -contains $end.Address.ToString()) { return $true }
    }
  } catch { Write-Log "Bridge: could not look up port ${Number}: $($_.Exception.Message)" }
  return $false
}

function Test-OwnBridge {
  return ($null -ne $script:Bridge -and -not $script:Bridge.HasExited)
}

function Start-Bridge($Link) {
  $log = Join-Path (Split-Path -Parent $BridgeFile) 'bridge.log'
  $words = @($Link.script) + @($Link.arguments) + @('--from-helper', $log)
  $line = @($words | ForEach-Object { ConvertTo-WinArgument $_ }) -join ' '
  # Windows allows 32767 characters for all of it.
  if ($line.Length -gt 30000) { throw 'the options of the lobby bridge are too long' }
  if ($DryRun) { Write-Log "DRYRUN start bridge: $($Link.node) $line"; return }
  $start = New-Object Diagnostics.ProcessStartInfo $Link.node
  $start.Arguments = $line
  $start.WorkingDirectory = $Link.cwd
  # No shell, no window. The bridge stops when this end of its input closes, which Windows also
  # does if the helper is killed: a bridge never outlives the helper that started it.
  $start.UseShellExecute = $false
  $start.CreateNoWindow = $true
  $start.RedirectStandardInput = $true
  try {
    # What the log says is about this start, or nothing at all.
    [IO.File]::Delete($log)
    $script:Bridge = [Diagnostics.Process]::Start($start)
  } catch {
    # Its text can name the paths, which are not for the page.
    Write-Log "Bridge: could not start it: $($_.Exception.Message)"
    throw 'Windows did not let the helper start the lobby bridge'
  }
  $script:BridgeStarting = @{ link = $Link; until = [DateTime]::UtcNow.AddSeconds($BridgeStartSeconds) }
  Write-Log "Bridge: starting $($Link.script)"
}

# Stops the bridge if this helper started it, and no other.
function Stop-Bridge {
  $script:BridgeStarting = $null
  $process = $script:Bridge
  if ($null -eq $process) { return }
  $script:Bridge = $null
  try {
    try { $process.StandardInput.Close() } catch { }
    if (-not $process.WaitForExit(3000)) { $process.Kill(); [void]$process.WaitForExit(1000) }
    Write-Log 'Bridge: stopped'
  } catch {
    Write-Log "Bridge: could not stop it: $($_.Exception.Message)"
  } finally {
    $process.Dispose()
  }
}

# Answers a page that asked for the bridge. $Problem is '' when all is well.
function Send-Bridge($Socket, $Link, [bool]$Running, [string]$Problem) {
  $token = ''
  $url = ''
  if ($Problem -eq '') {
    try {
      if ((New-Object IO.FileInfo $Link.tokenFile).Length -le 1KB) { $token = [IO.File]::ReadAllText($Link.tokenFile).Trim() }
    } catch { }
    if ($token -match '^[A-Za-z0-9_-]{32,256}$') {
      $url = "ws://127.0.0.1:$($Link.port)/page"
    } else {
      $token = ''
      $Problem = 'the pairing token of the lobby bridge could not be read; run lobby-bridge --link-helper again'
    }
  }
  if ($Problem -ne '') { Write-Log "Bridge: $Problem" }
  if ($null -eq $Socket) { return }
  Send-Json $Socket @{ t = 'bridge'; on = $true; ok = ($Problem -eq ''); running = $Running; started = [bool](Test-OwnBridge); url = $url; token = $token; message = $Problem }
}

function Invoke-Bridge($Msg, $Socket) {
  # Anything else in the message is ignored: what gets started is never up to the page.
  if ($Msg.on -ne $true) {
    Stop-Bridge
    Send-Json $Socket @{ t = 'bridge'; on = $false; ok = $true; running = $false; started = $false; url = ''; token = ''; message = '' }
    return
  }
  # On its way already: Update-Bridge answers.
  if ($null -ne $script:BridgeStarting) { return }
  $link = $null
  $running = $false
  $problem = ''
  try {
    $link = Get-BridgeLink
    $running = Test-BridgePort $link.port
    if (-not $running) {
      # One that has ended, or was linked with another port.
      Stop-Bridge
      Start-Bridge $link
    }
  } catch {
    $problem = $_.Exception.Message
  }
  if ($null -eq $script:BridgeStarting) { Send-Bridge $Socket $link $running $problem }
}

# Called regularly. $Socket is $null when no page is connected; the bridge starts all the same.
function Update-Bridge($Socket) {
  $starting = $script:BridgeStarting
  if ($null -eq $starting) { return }
  $problem = ''
  $running = $false
  if (-not (Test-OwnBridge)) {
    $problem = 'the lobby bridge stopped right after it was started; bridge.log in the helper''s folder may say why'
  } elseif (Test-BridgePort $starting.link.port) {
    $running = $true
  } elseif ([DateTime]::UtcNow -lt $starting.until) {
    return
  } else {
    $problem = 'the lobby bridge was started but did not get ready; bridge.log in the helper''s folder may say why'
  }
  $script:BridgeStarting = $null
  if ($problem -ne '') { Stop-Bridge }
  Send-Bridge $Socket $starting.link $running $problem
}

# --- Updating itself ---

function Test-CanUpdate {
  if ([string]::IsNullOrEmpty($UpdateUrl) -or [string]::IsNullOrEmpty($PSScriptRoot)) { return $false }
  if ((Split-Path -Leaf $PSScriptRoot) -ne 'VRLobbyHelper') { return $false }
  if (-not (Test-Path -LiteralPath (Join-Path $PSScriptRoot 'start-helper.vbs'))) { return $false }
  # HTTPS only, except for a page served from this same PC.
  return ($UpdateUrl -match '^(https://[A-Za-z0-9.\-]+(:\d+)?|http://(localhost|127\.0\.0\.1)(:\d+)?)(/[A-Za-z0-9._~\-]+)*/desktop-agent\.ps1$')
}

# Fetches the published script and puts it in place of this one. Throws, leaving the installed
# copy as it was, unless the download is a complete and newer helper. Returns its version.
function Install-Update {
  if (-not (Test-CanUpdate)) { throw 'this helper cannot update itself; run the setup again' }
  [Net.ServicePointManager]::SecurityProtocol = [Net.ServicePointManager]::SecurityProtocol -bor [Net.SecurityProtocolType]::Tls12
  # The query keeps a web cache from answering with the previous version.
  $req = [Net.HttpWebRequest][Net.WebRequest]::Create("${UpdateUrl}?v=$([DateTime]::UtcNow.Ticks)")
  $req.AllowAutoRedirect = $false
  $req.Timeout = 15000
  $req.ReadWriteTimeout = 15000
  $res = $req.GetResponse()
  $mem = New-Object IO.MemoryStream
  try {
    if ([int]$res.StatusCode -ne 200) { throw "the site answered $([int]$res.StatusCode)" }
    $stream = $res.GetResponseStream()
    $buf = New-Object byte[] 16384
    while (($n = $stream.Read($buf, 0, $buf.Length)) -gt 0) {
      $mem.Write($buf, 0, $n)
      if ($mem.Length -gt 1MB) { throw 'the download is too large' }
    }
  } finally { $res.Close() }
  $bytes = $mem.ToArray()
  $text = [Text.Encoding]::UTF8.GetString($bytes)
  $tokens = $null
  $errors = $null
  [void][Management.Automation.Language.Parser]::ParseInput($text, [ref]$tokens, [ref]$errors)
  $m = [regex]::Match($text, '(?m)^\$ProtocolVersion = (\d{1,6})\r?$')
  if (@($errors).Count -gt 0 -or -not $m.Success) { throw 'the download is not a complete helper' }
  $version = [int]$m.Groups[1].Value
  if ($version -le $ProtocolVersion) { throw 'no newer version is published yet' }
  $target = Join-Path $PSScriptRoot 'desktop-agent.ps1'
  $staged = "$target.new"
  [IO.File]::WriteAllBytes($staged, $bytes)
  Move-Item -LiteralPath $staged -Destination $target -Force
  return $version
}

function Invoke-Input($Msg, $Socket) {
  if (Invoke-Shelf $Msg $Socket) { return }
  switch ([string]$Msg.t) {
    'update' {
      # Anything else in the message is ignored: what gets installed is never up to the page.
      try {
        $version = Install-Update
        Write-Log "Updated to version $version; restarting"
        $script:RestartRequested = $true
        Send-Json $Socket @{ t = 'updated'; ok = $true; version = $version }
      } catch {
        Write-Log "Update failed: $($_.Exception.Message)"
        Send-Json $Socket @{ t = 'updated'; ok = $false; message = $_.Exception.Message }
      }
      return
    }
    'bridge' { Invoke-Bridge $Msg $Socket; return }
    'target' { Set-Target $Msg; return }
    'release' { Release-Buttons; return }
    'quit' {
      # The page says the session is over (it no longer shares a screen, uses the game shelf or
      # needs the bridge). Only an on-demand helper obeys; a script started by hand keeps running until
      # it is closed.
      if ($ExitAfterIdle -gt 0) { $script:QuitRequested = $true }
      return
    }
    'text' { Send-Typed ([string]$Msg.text); return }
    'erase' { Send-Erase ([int]$Msg.count); return }
    'clear' { Send-ClearField; return }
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
  while ($Socket.State -eq [System.Net.WebSockets.WebSocketState]::Open -and -not $script:QuitRequested -and -not $script:RestartRequested) {
    Complete-ProgramPick $Socket
    Update-GameVoice $Socket
    Update-Bridge $Socket
    $task = $Socket.ReceiveAsync($seg, [System.Threading.CancellationToken]::None)
    # Wait in short slices so Ctrl+C stays responsive.
    while (-not $task.Wait(200)) { Complete-ProgramPick $Socket; Update-GameVoice $Socket; Update-Bridge $Socket }
    $res = $task.Result
    if ($res.MessageType -eq [System.Net.WebSockets.WebSocketMessageType]::Close) { break }
    if ($res.MessageType -ne [System.Net.WebSockets.WebSocketMessageType]::Text) { continue }
    [void]$sb.Append([Text.Encoding]::UTF8.GetString($buffer, 0, $res.Count))
    if ($sb.Length -gt 65536) { [void]$sb.Clear(); continue }
    if (-not $res.EndOfMessage) { continue }
    $text = $sb.ToString()
    [void]$sb.Clear()
    try {
      Invoke-Input (ConvertFrom-Json $text) $Socket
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
  foreach ($name in 'start-helper.vbs', 'uninstall.cmd', 'desktop-agent.ps1', 'bridge.log') {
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
      Complete-ProgramPick $null
      Update-Bridge $null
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
      Send-Text $socket (ConvertTo-Json -Compress @{ t = 'hello'; version = $ProtocolVersion; canUpdate = [bool](Test-CanUpdate); bridge = [bool](Test-BridgeLinked); dryRun = [bool]$DryRun })
      # Every page is told the current state once, right after the greeting.
      $script:VoiceSent = $null
      $script:NextVoiceScan = [DateTime]::MinValue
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
    if ($script:RestartRequested) { break }
    if ($script:QuitRequested) { Write-Log 'Page stopped sharing: stopping'; break }
  }
} finally {
  # Before the restart below too: the new version starts the bridge again when the page asks.
  Stop-Bridge
  Release-Buttons
  $listener.Stop()
  $listener.Close()
  if ($expired -and $RemoveOnExit) { Remove-Self }
  # Only now is the port free for the new version.
  if ($script:RestartRequested -and $IsWin) {
    Start-Process -FilePath 'wscript.exe' -ArgumentList ('"' + (Join-Path $PSScriptRoot 'start-helper.vbs') + '"')
  }
}
