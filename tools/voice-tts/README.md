# A voice for agents

On Apple Silicon: `server.py`, below. On a PC with an NVIDIA card, in your own voice:
[`luxtts_server.py`](#your-own-voice-on-an-nvidia-card-luxtts).

## On Apple Silicon

A local server that speaks the OpenAI speech protocol (`/v1/audio/speech`), running
a text-to-speech model on MLX. Needs [uv](https://docs.astral.sh/uv/).

```sh
tools/voice-tts/server.py                       # Kokoro 82M, 127.0.0.1:47791
tools/voice-tts/server.py --engine qwen         # Qwen3-TTS: takes directions, much slower
tools/voice-tts/server.py --engine chatterbox   # Chatterbox Turbo: laughs, sighs, voice cloning
```

In the `config.toml` of the [Minimal Bridge](../../minimal-bridge/README.md) on the same Mac, then restart the
bridge:

```toml
[[features.endpoints]]
id = "kokoro-tts"
protocol = "http"
url = "http://127.0.0.1:47791/v1/audio/speech"
```

The bridge only forwards to it; which voice speaks is chosen in the lobby. The server has to be running, unless the
bridge is given the program that serves it
([Voices that run only while they are used](../../minimal-bridge/README.md#voices-that-run-only-while-they-are-used)).

Kokoro's voices are named for accent and sex: `af_` American woman, `am_` American man, `bf_` British
woman, `bm_` British man. It has no directions, and takes tags out. A voice an engine does not have is
spoken in its usual one.

| Kokoro, M4 Pro (2026-12-28) | |
| --- | --- |
| 100 / 600 characters | 0.3 / 1.1 s |
| Memory at the peak | 3.0 GB |

## Words a voice says wrong

The page spells them for every voice, this one or another, just before they are spoken; what is shown in writing stays as
it is. The list is [`web/src/speech/pronunciations.json`](../../web/src/speech/pronunciations.json): `match` is the
word, `say` how to spell it for the voice, `case_sensitive` if capitals matter. `ipa` is only a note of the sound `say`
aims at, as none of the servers here takes phonemes.

## Saying how (`qwen` and `chatterbox`)

The bridge passes on the text and a voice's name, so directions go in the text. Agents do not know
this by themselves: tell yours. The tags also show in the written caption.

| | `qwen` | `chatterbox` |
| --- | --- | --- |
| Direction | first in the line, free words: `[sad and hesitant] It didn't hold.` | tags only: `[happy]`, `[angry]`, `[surprised]`, `[fear]`, `[crying]`, `[whispering]`, `[sarcastic]`, `[dramatic]` |
| Sounds | taken out | where they happen: `[laugh]`, `[chuckle]`, `[sigh]`, `[cough]`, `[gasp]`, `[groan]`; other tags are taken out |
| Voices | `ryan`, `aiden` (English); `serena`, `vivian`, others are Chinese speakers | its own, or `<name>` for `~/.config/vr-lobby/voices/<name>.wav` (more than 5 s; add the name to `voices`) |
| License | Apache-2.0 | Apache-2.0 (MLX conversion) |

Use square brackets: the bridge removes `<`, `>` and `*`.

## The other engines, measured (M4 Pro, 2026-12-28)

The bridge plays a line only when all of it is made, so these are the delays heard, plus the network.

| | `qwen` | `chatterbox` |
| --- | --- | --- |
| 17 / 78 / 229 characters | 0.65 / 1.6 / 7.0 s | 0.64 / 1.5 / 4.3 s |
| Memory, settled (peak) | 3.6 GB (9.0 GB) | 3.1 GB (5.7 GB) |

- Transcribed back, the words were right, and excited and sad lines were heard as such by
  a speech-to-text program (`kitten-stt`, not in this repository). That is a machine's opinion: listen for yourself.
- **Accents are weak.** Neither has a setting for one. Chatterbox kept a Welsh speaker's accent from a
  reference clip and lost a Scottish speaker's.
- Others tried: Fish Audio S2 Pro (slower than speech, 13 GB, research license), Ming-3.0 0.5B
  (about as fast, 3.3 GB, MIT; its UK voices did not sound British to the same judge).

## Your own voice on an NVIDIA card (LuxTTS)

`luxtts_server.py` speaks in the voice of a recording of 1 to 10 s, with
[LuxTTS](https://github.com/ysharma3501/LuxTTS) (Apache-2.0). The lobby's voice recorder saves voices to it.
Measured on an RTX 3090 with a made-up voice (2027-01-01); **not yet tried from the lobby**, and nobody has judged how
alike a voice sounds.

In PowerShell, with Python 3.12 and Git. `server.py` has to be beside `luxtts_server.py`.

```powershell
py -3.12 -m venv D:\VRLobby\voice-clone\venv
$py = 'D:\VRLobby\voice-clone\venv\Scripts\python.exe'
& $py -m pip install torch==2.11.0 torchaudio==2.11.0 --index-url https://download.pytorch.org/whl/cu128
& $py -m pip install -r tools\voice-tts\requirements-luxtts.txt
& $py -m pip install --no-deps "git+https://github.com/ysharma3501/LinaCodec@c0ae7c7285e121475c27592cfbb600624b714290" "git+https://github.com/ysharma3501/LuxTTS@2f83316ffc177a72c728e28d155f1f683d7906ca"
Copy-Item tools\voice-tts\server.py, tools\voice-tts\luxtts_server.py D:\VRLobby\voice-clone
& $py D:\VRLobby\voice-clone\luxtts_server.py --cache D:\VRLobby\voice-clone\model   # the first start downloads the model
```

Once it says `ready`, stop it, add this to the bridge's `config.toml` and restart the bridge. The lobby then starts the
server when the voice is used:

```toml
[[features.endpoints]]
id = "my-voice-tts"
protocol = "http"
url = "http://127.0.0.1:47792/v1/audio/speech"
provides = ["tts"]

[[features.executables]]
id = "my-voice-tts"
kind = "stdio-bytes"
command = 'D:/VRLobby/voice-clone/venv/Scripts/python.exe -u D:/VRLobby/voice-clone/luxtts_server.py --cache D:/VRLobby/voice-clone/model'
cwd = "D:/VRLobby/voice-clone"
provides = ["tts"]   # the page goes by this one where both have it
```

Then, in the lobby: All settings, **Record a voice template**. Read the line shown, save it under a name, and choose that
name as a persona's voice. Recordings are `<name>.wav` and `<name>.txt` in `~/.config/vr-lobby/voices`; one without its
transcript is not offered.

| LuxTTS, RTX 3090 (2027-01-01) | |
| --- | --- |
| 20 / 82 / 229 characters | 0.4 s each; the first lines after a start up to 1 s, or 6 s when no voice was saved at the start |
| Start until it answers | 12 s (the lobby waits 30 s); the first, with the download, 4 minutes |
| Graphics memory; disk | about 1.2 GB; 6 GB |

## Tests

Of what needs no model: `python3 -m unittest discover -s tools/voice-tts`.
