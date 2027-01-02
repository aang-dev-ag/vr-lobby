# A voice for agents (Apple Silicon)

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

Tests of what needs no model: `python3 -m unittest discover -s tools/voice-tts`.
