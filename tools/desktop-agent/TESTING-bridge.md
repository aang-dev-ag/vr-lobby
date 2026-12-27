# Checking on Windows that the helper starts the lobby bridge

Helper version 7 starts, stops and pairs the player's lobby bridge ([README](README.md#the-lobby-bridge-of-your-ai-agent)).
It was written on 2026-12-27 on a machine without Windows and without PowerShell. **First carried out on 2026-12-27** on
a Windows 11 PC with Windows PowerShell 5.1.26100 and Node 24: steps 1 to 9 and 12 passed; step 10 (PowerShell 7) and
step 11 (installed helper, real page) were not done. Run it again after any change to that part of `desktop-agent.ps1`.

This is for a Claude session, or a person, at a Windows PC. It stands alone. Everything is done in a temporary folder and
on ports of its own (47900 for the helper, 47910 for the bridge), so an installed helper and a running bridge are left
alone. Nothing here moves the mouse. **Fix nothing on the way**: note what happened and go on where possible.

Needed: a checkout of the repository with this file in it, Node 20.3 or newer, Windows PowerShell 5.1 (part of Windows)
and, if it is installed, PowerShell 7 (`pwsh`). Do not install PowerShell 7 for this.

## 1. Prepare

All commands are for one Windows PowerShell window, which stays open. Set `$repo` to the checkout.

```powershell
$repo = 'C:\path\to\vr-lobby'
$t = Join-Path $env:TEMP 'vrl bridge test'      # the space in the name is part of the test
New-Item -ItemType Directory -Force $t, "$t\my stt" | Out-Null
$env:VRL_REPO = $repo; $env:VRL_T = $t
$PSVersionTable.PSVersion; node --version; Get-Command pwsh -ErrorAction SilentlyContinue
[Environment]::OSVersion.Version
Push-Location "$repo\tools\lobby-bridge"; npm ci; npm test; npm run typecheck; Pop-Location
```

Expected: all tests pass. Note the versions, and any test that fails.

Save these three files in the folder `$t`.

`echo.cjs`, into the subfolder `my stt`. It stands in for a speech program and prints the arguments it was given:

```js
const [a, b, c, file] = process.argv.slice(2);
console.log([a, b, c, require('node:path').basename(file)].join(' | '));
```

`link.mjs`, which links the bridge. It goes through Node because Windows PowerShell 5.1 loses quotes inside arguments:

```js
import { spawnSync } from 'node:child_process';
const { VRL_REPO: repo, VRL_T: t } = process.env;
const stt = `node "${t}\\my stt\\echo.cjs" "two words" "say \\"hi\\"" 'C:\\end slash\\' {file}`;
const args = [`${repo}/tools/lobby-bridge/bin/lobby-bridge.js`, '--link-helper', '--helper-dir', `${t}\\helper`, '--config-dir', `${t}\\config`,
  '--port', '47910', '--origin', 'http://localhost:4173', '--stt-cmd', stt];
process.exit(spawnSync(process.execPath, args, { stdio: 'inherit' }).status);
```

`page.mjs`, which stands in for the lobby page. Its arguments are steps: `on`, `off`, `quit`, `speak`, or a number of
seconds to wait. It prints what the helper answers, with the token left out:

```js
import { createRequire } from 'node:module';
const { WebSocket } = createRequire(`${process.env.VRL_REPO}/tools/lobby-bridge/package.json`)('ws');
const origin = 'http://localhost:4173';
const t0 = Date.now();
const say = (...a) => console.log(`${((Date.now() - t0) / 1000).toFixed(2)}s`, ...a);
const next = (ws, ok, ms = 25000) => new Promise((done) => {
  const timer = setTimeout(() => { ws.off('message', on); say('NO ANSWER'); done(null); }, ms);
  const on = (d) => { const m = JSON.parse(d); if (!ok(m)) return; clearTimeout(timer); ws.off('message', on); done(m); };
  ws.on('message', on);
});
const helper = new WebSocket('ws://localhost:47900/', { origin });
helper.on('error', (e) => { say('helper:', e.message); process.exit(1); });
helper.on('close', () => say('helper closed the connection'));
say('hello', JSON.stringify(await next(helper, (m) => m.t === 'hello')));
let bridge;
for (const step of process.argv.slice(2)) {
  say('>', step);
  if (Number(step)) await new Promise((r) => setTimeout(r, step * 1000));
  else if (step === 'quit') { helper.send('{"t":"quit"}'); await new Promise((r) => helper.once('close', r)); }
  else if (step === 'on' || step === 'off') {
    helper.send(JSON.stringify({ t: 'bridge', on: step === 'on' }));
    const m = await next(helper, (m) => m.t === 'bridge');
    if (step === 'on') bridge = m;
    say(JSON.stringify(m && { ...m, token: m.token ? `(${m.token.length} characters)` : '' }));
  } else if (step === 'speak') {
    const page = new WebSocket(`${bridge.url}?token=${bridge.token}`, { origin });
    page.on('error', (e) => { say('bridge:', e.message); process.exit(1); });
    say('bridge says', JSON.stringify(await next(page, (m) => m.event === 'agents')));
    const wav = Buffer.alloc(44 + 32000, 1);
    wav.write('RIFF', 0); wav.writeUInt32LE(wav.length - 8, 4); wav.write('WAVEfmt ', 8); wav.writeUInt32LE(16, 16);
    wav.writeUInt16LE(1, 20); wav.writeUInt16LE(1, 22); wav.writeUInt32LE(16000, 24); wav.writeUInt32LE(32000, 28);
    wav.writeUInt16LE(2, 32); wav.writeUInt16LE(16, 34); wav.write('data', 36); wav.writeUInt32LE(32000, 40);
    page.send(JSON.stringify({ event: 'speech', audio_b64: wav.toString('base64'), peer_id: 0, at_ms: Date.now() }));
    say('heard', JSON.stringify(await next(page, (m) => m.event === 'transcript')));
    page.close();
  }
}
process.exit(0);
```

Then these helpers for the window:

```powershell
$agent = "$repo\tools\desktop-agent\desktop-agent.ps1"
function Start-Helper([string]$Exe = 'powershell.exe', [string]$More = '') {
  if ($script:h -and -not $script:h.HasExited) { Stop-Process -Id $script:h.Id -Force; Start-Sleep 2 }
  $a = "-NoProfile -ExecutionPolicy Bypass -File `"$agent`" -Port 47900 -TrustedOrigin http://localhost:4173 -ExitAfterIdle 20 -BridgeFile `"$t\helper\bridge.json`" $More"
  $script:h = Start-Process $Exe $a -PassThru -NoNewWindow -RedirectStandardOutput "$t\helper.log" -RedirectStandardError "$t\helper-errors.log"
  Start-Sleep 6
}
function Show-State {
  "helper running: $($null -ne $h -and -not $h.HasExited)"
  Get-NetTCPConnection -State Listen -LocalPort 47910 -ErrorAction SilentlyContinue | ForEach-Object { "port 47910: process $($_.OwningProcess)" }
  Get-CimInstance Win32_Process -Filter "Name='node.exe'" | Where-Object { $_.CommandLine -like '*lobby-bridge.js*47910*' } | ForEach-Object { "bridge process $($_.ProcessId): $($_.CommandLine)" }
}
# The helper's own token is on a line of the log: leave it out of anything that is passed on.
function Show-Log { Get-Content "$t\helper.log" -Tail 25 | Where-Object { $_ -notmatch '^Token:' }; Get-Content "$t\helper-errors.log" }
```

## 2. The script is well-formed

```powershell
$tokens = $null; $errors = $null
[void][Management.Automation.Language.Parser]::ParseFile($agent, [ref]$tokens, [ref]$errors); "errors: $($errors.Count)"; $errors
```

Expected: `errors: 0`. If `pwsh` exists, run the same there. With an error, report it and stop here.

## 3. Without a link

```powershell
Start-Helper; node "$t\page.mjs" on off quit; Start-Sleep 2; Show-State; Show-Log
```

Expected: `hello` with `"version":7` and `"bridge":false`. For `on`: `"ok":false` and a message that no bridge is linked.
For `off`: `"on":false` and `"ok":true`. The helper stops at `quit`.

## 4. Dry run

```powershell
node "$t\link.mjs"; Get-ChildItem "$t\helper", "$t\config"
Start-Helper -More '-DryRun'; node "$t\page.mjs" on off quit; Start-Sleep 2; Show-State; Show-Log
```

Expected: `hello` has `"bridge":true`. `on` is answered with `"ok":true`, `"running":false`, `"started":false`, the address
`ws://127.0.0.1:47910/page` and a token of 43 characters. The log has a line `DRYRUN start bridge: …`. No bridge runs.
Copy that line into the report.

## 5. A real start, the quoting, and a stop

```powershell
Start-Helper; node "$t\page.mjs" on speak on 1; Show-State
node "$t\page.mjs" on off; Show-State; Get-Content "$t\helper\bridge.log"; Show-Log
```

Expected, in this order:

1. `on`: `"ok":true,"running":true,"started":true`. Note how many seconds it took.
2. `heard`: exactly `two words | say "hi" | C:\end slash\ | speech.wav`. **This is the check of the quoting**: anything else is
   an error, so copy it as it is, with the bridge's command line from `Show-State`.
3. The second `on` is answered at once, also with `"started":true`, and there is one bridge process.
4. No window appeared at any time, neither for the bridge nor for the speech program. Look for one: that needs eyes.
5. After `off` the port is free and the process is gone. Note how long `off` took to be answered (under 1 s is expected; about
   3 s means that the bridge did not react to its input being closed and had to be killed).
6. `bridge.log` has *Lobby page connected.* and does not contain the token (compare with `config\token`).

## 6. The bridge ends with the helper, however that ends

Start the helper anew each time. After each, `Show-State` must show no bridge.

```powershell
# a) the page says quit
Start-Helper; node "$t\page.mjs" on quit; Start-Sleep 3; Show-State; Show-Log
# b) nobody comes back: the helper stops by itself after 20 seconds
Start-Helper; node "$t\page.mjs" on; Show-State; Start-Sleep 30; Show-State; Show-Log
# c) the helper is killed
Start-Helper; node "$t\page.mjs" on; Show-State; Stop-Process -Id $h.Id -Force; Start-Sleep 4; Show-State
```

In b) the first `Show-State` must show the bridge still running, although the page has gone.

d) Ctrl+C. In a second PowerShell window, set `$repo` and `$t` and run the script itself, without `Start-Helper`:

```powershell
powershell -ExecutionPolicy Bypass -File "$repo\tools\desktop-agent\desktop-agent.ps1" -Port 47900 -TrustedOrigin http://localhost:4173 -BridgeFile "$t\helper\bridge.json"
```

In the first window: `node "$t\page.mjs" on`, then press Ctrl+C in the second, then `Show-State`. Skip this if you cannot
press keys in a window, and say so.

## 7. A bridge started by hand is left alone

```powershell
$l = Get-Content "$t\helper\bridge.json" -Raw | ConvertFrom-Json
$b = Start-Process $l.node "`"$($l.script)`" --port 47910 --origin http://localhost:4173 --config-dir `"$t\config`"" -PassThru -WindowStyle Hidden
Start-Sleep 3; Start-Helper; node "$t\page.mjs" on off quit; Start-Sleep 3; Show-State; "by hand still running: $(-not $b.HasExited)"; Show-Log
Stop-Process -Id $b.Id
```

Expected: `on` gives `"running":true,"started":false`, and the bridge still runs at the end.

## 8. What must be refused

Each time, `on` must be answered with `"ok":false` and a message without any path in it, and no process may start.

```powershell
$file = "$t\helper\bridge.json"; $good = Get-Content $file -Raw
function Try-Link([string]$What, [scriptblock]$Change) {
  "--- $What"; $d = $good | ConvertFrom-Json; & $Change $d
  [IO.File]::WriteAllText($file, (ConvertTo-Json $d -Depth 4)); node "$t\page.mjs" on; Show-State
}
Start-Helper
Try-Link 'another program' { param($d) $d.node = "$env:WINDIR\System32\cmd.exe" }
Try-Link 'another script' { param($d) $d.script = "$env:VRL_T\my stt\echo.cjs" }
Try-Link 'Node gone' { param($d) $d.node = 'C:\nowhere\node.exe' }
Try-Link 'a relative path' { param($d) $d.node = 'node.exe' }
Try-Link 'a server path' { param($d) $d.script = '\\localhost\c$\lobby-bridge.js' }
Try-Link 'port 80' { param($d) $d.port = 80 }
Try-Link 'args not text' { param($d) $d.args = @(1, 2) }
Try-Link 'an option the bridge does not know' { param($d) $d.args = @('--nonsense') }
"--- not JSON"; [IO.File]::WriteAllText($file, '{'); node "$t\page.mjs" on
[IO.File]::WriteAllText($file, $good)
Show-Log
```

`an option the bridge does not know` does start a process, which ends at once: the message then points to `bridge.log`.

## 9. Who gets the token

```powershell
Start-Helper
(Get-Content "$t\page.mjs" -Raw).Replace('http://localhost:4173', 'http://localhost:9999') | Set-Content "$t\other.mjs"
node "$t\other.mjs" on; Show-Log
icacls "$t\helper\bridge.json"; icacls "$t\config\token"
```

Expected: the helper refuses this page (401) before it says anything, and logs *wrong token*. `icacls` lists nobody but you,
SYSTEM and Administrators.

## 10. PowerShell 7, if it exists

Repeat steps 3 to 6 with `Start-Helper -Exe pwsh.exe`. Say so if it does not exist.

## 11. The installed helper and the real page: only if the owner of the PC asks for it

This changes their set-up. The page must already offer helper version 7.

1. Update the helper from the lobby page, then run the real `lobby-bridge --link-helper` with their options, as in the
   [guide](../../docs/AGENT-WORLD-GUIDE.md#link-the-bridge-to-the-helper-windows).
2. See in Explorer that `%LOCALAPPDATA%\VRLobbyHelper\bridge.json` is there. A shell inside an app from the Microsoft Store may
   be given a private copy of that folder instead; the helper would then not find the file. Report it if so.
3. In the page: turn the agent on. It should get connected without a pairing link. Then reload the page; press **Update
   helper** when there is a newer version; turn the agent off, and see that the bridge is gone.
4. Say whether a Claude Code session that was open before found the bridge by itself or only after `/mcp`.

## 12. Clean up and report

```powershell
Show-State; Stop-Process -Id $h.Id -Force -ErrorAction SilentlyContinue; Remove-Item $t -Recurse -Force
```

Report, for every step: passed, failed or not done and why. For a failure, the exact output, and `helper.log`. Also: the
versions of Windows, both PowerShells and Node; the seconds that `on` and `off` took in step 5; whether a window or a
warning from Windows Security appeared. Leave out user names, machine names and local paths, as the repository may be
public. Whoever changes the documents afterwards: what was and was not run on Windows is stated in this file, `README.md` here, the
bridge's README, `docs/AGENT-WORLD.md`, the guide, `NOTES.md` and `agents/memory/agent-world.md`.
