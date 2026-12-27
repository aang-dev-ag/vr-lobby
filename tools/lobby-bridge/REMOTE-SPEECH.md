# Speech written down on another machine

For a player whose speech recogniser runs on a different machine than the lobby bridge. The example is
[FluidAudio](https://github.com/FluidInference/FluidAudio) on a Mac, with the bridge on the VR PC. It is written so that
a coding agent can carry it out: each step ends with a check, and the next step is only worth doing once the check
passes.

> Written on 2026-12-27. The relay and the check tool were tested on one Windows machine with a stand-in for the
> recogniser. **Not yet tried between two real machines, and never with FluidAudio**: what its command prints was
> not documented when this was written, so step 2 finds it out instead of assuming it.

```
VR PC                                   Mac
lobby page ──▶ lobby bridge ──────────▶ stt-relay ──▶ recogniser command
               --stt-url   HTTP, with   --stt-cmd     (prints the text)
                           the key
```

The recording is a 16 kHz mono 16-bit WAV of at most 30 s. It and the key cross the network **unencrypted**: both
machines belong on one home network or one tailnet, never the open internet.

## For the agent: what to ask the player first

Do not guess these; ask once, then go on.

1. Which machine are you on, the recogniser's (here: the Mac) or the bridge's (the VR PC)? Steps 1 to 4 are for the
   first, steps 5 and 6 for the second. If you only reach one of them, do its steps and tell the player exactly what
   to run on the other.
2. The address of the recogniser's machine as the VR PC reaches it: its tailnet address (`tailscale ip -4`) or its
   address on the home network (on a Mac: `ipconfig getifaddr en0`). Below it is `<mac>`.
3. A key for the two to share. Make one up (`openssl rand -hex 16`) and give it to the player for the other machine.
   Below it is `<key>`. Do not put it into a file in the repository, a commit or a chat with anyone else.

Do not open ports on a router, and do not use `--host 0.0.0.0` on a machine that is on a network the player does not
control.

## On the recogniser's machine

### 1. Get the relay

Needs Node 20.3 or later (`node --version`) and git.

```sh
git clone https://github.com/aang-dev-ag/vr-lobby.git
cd vr-lobby/tools/lobby-bridge
npm install
```

**Check:** `node bin/stt-relay.js --help` prints its options.

### 2. Make the recogniser a command that prints only the text

The relay runs one command per recording. `{file}` in it stands for the WAV. The command has to print what was said
to standard output, and nothing else there; what it prints to standard error is only logged.

Make a recording to try with:

```sh
say -o check.aiff "put a red ball here"
afconvert -f WAVE -d LEI16@16000 -c 1 check.aiff check.wav
```

For FluidAudio, build its command-line tool once, in its own folder, and note the full path of the result:

```sh
git clone https://github.com/FluidInference/FluidAudio.git
cd FluidAudio
swift build -c release --product fluidaudiocli
ls "$PWD/.build/release/fluidaudiocli"
```

If the product name or path differs, FluidAudio's `Documentation/CLI.md` has the current one. Then run it by hand,
with standard error thrown away, and look at what is left:

```sh
/full/path/to/fluidaudiocli transcribe check.wav 2>/dev/null
```

The first run downloads the model, which takes a while.

- If that prints the sentence and nothing else, the command for the relay is
  `/full/path/to/fluidaudiocli transcribe {file}`.
- If it prints more (progress, timings, labels), wrap it. FluidAudio's documented `--output-json <path>` writes the
  result to a file; look at one such file to see which field holds the text, then save this as `fluid-stt.sh`,
  with the field's name in the last line, and `chmod +x fluid-stt.sh`:

  ```sh
  #!/bin/sh
  # Prints what is said in the WAV given as $1, and nothing else.
  out="$(mktemp)" || exit 1
  trap 'rm -f "$out"' EXIT
  /full/path/to/fluidaudiocli transcribe "$1" --output-json "$out" >/dev/null 2>&1 || exit 1
  node -e 'process.stdout.write(String(JSON.parse(require("fs").readFileSync(process.argv[1], "utf8")).text ?? ""))' "$out"
  ```

  The command for the relay is then `/full/path/to/fluid-stt.sh {file}`.

Timestamps like `[00:00.000 --> 00:02.000]` and sounds like `[BLANK_AUDIO]` are removed by the bridge; anything else
would reach the player's agent as if it had been said.

**Check:** the command, with `check.wav` in place of `{file}`, prints `put a red ball here` (give or take a capital
and a full stop) and nothing else, and ends with exit code 0.

### 3. Start the relay

```sh
cd vr-lobby/tools/lobby-bridge
LOBBY_STT_KEY=<key> node bin/stt-relay.js --host <mac> --stt-cmd "<the command from step 2>"
```

Use full paths in the command. It is not run by a shell, so `~`, `$HOME` and `|` mean nothing in it. Leave the window
open: the relay runs as long as it does, and says there why a recording failed.

**Check:** it prints `Bridges reach it with --stt-url http://<mac>:8090/inference and the same LOBBY_STT_KEY`.
If it says the address is not this machine's, `<mac>` is wrong; if the port is taken, add `--port` with another and
use that port everywhere below.

### 4. Try it on that machine

In a second window:

```sh
cd vr-lobby/tools/lobby-bridge
LOBBY_STT_KEY=<key> node bin/stt-check.js http://<mac>:8090/inference /path/to/check.wav
```

**Check:** it prints the sentence. This is exactly what the bridge will send, so from here on only the network is
left to go wrong. If macOS asks whether `node` may accept incoming connections, the player has to allow it.

## On the bridge's machine

### 5. Try it across the network

In the bridge's folder (`vr-lobby/tools/lobby-bridge`, after `git pull` and `npm install`), with any WAV that fits
(copy `check.wav` over). In PowerShell:

```powershell
$env:LOBBY_STT_KEY = '<key>'
node bin/stt-check.js http://<mac>:8090/inference C:\path\to\check.wav
```

**Check:** the same sentence, within a few seconds.

### 6. Start the bridge with it

Add `--stt-url` to the way the bridge is started already, in place of any `--stt-cmd`, with the key set in the
same window first:

```powershell
$env:LOBBY_STT_KEY = '<key>'
node bin/lobby-bridge.js --origin https://<owner>.github.io/vr-lobby/ --stt-url http://<mac>:8090/inference
```

If the lobby helper starts the bridge (`--link-helper`), the key has to be set for the Windows user instead, which
the player does once with `setx LOBBY_STT_KEY <key>`, followed by a new window.

**Check:** the bridge's window says `Speech is sent to http://<mac>:8090 to be written down.` Then, in the lobby,
hold the talk control and say something: the page shows what was understood, and the relay's window stays quiet.

## When a check fails

| What you see | Where | What it means |
|---|---|---|
| `the server answered 401` | bridge or `stt-check` | The two keys differ, or one side has none |
| `fetch failed: … ECONNREFUSED` | bridge or `stt-check` | Nothing listens there: the relay is not running, or `--host` or the port differ from the address used |
| `fetch failed: … ETIMEDOUT`, or nothing for a long time | bridge or `stt-check` | The machine is not reached: wrong address, different networks, or a firewall. Step 4 worked, so the relay itself is fine |
| `the server answered 500` | bridge or `stt-check` | The command failed. The relay's window has its exit code and what it printed to standard error |
| `could not start "…"` | relay | The program in `--stt-cmd` is not found. Give its full path |
| `the server answered 504` | bridge or `stt-check` | The command took over 60 s. A first run may still be downloading its model: run the command by hand once |
| `No words were heard` | page or `stt-check` | The command printed nothing, or only a sound in brackets. Run it by hand on the same file |
| `the server answered 400` | `stt-check` | The file is not 16 kHz mono 16-bit PCM. Convert it as in step 2 |
| Extra words in every request | page | The command prints more than the text. Wrap it as in step 2 |

One recording is written down at a time and three more may wait. Starting the program anew for each recording loads
its model each time; if that is too slow, a recogniser that stays running and takes the recording over HTTP can be
given to `--stt-url` directly, and one with a protocol of its own through a
[`--stt-module`](README.md#another-protocol---stt-module).
