#!/usr/bin/env -S uv run --script
# /// script
# requires-python = ">=3.11,<3.13"
# dependencies = [
#     "mlx-audio==0.6.13",
#     "mlx==0.33.0",
#     "transformers==5.27.1",
#     "huggingface_hub",
#     "numpy",
#     "soundfile",
#     "librosa",
#     "sentencepiece",
#     "tiktoken",
#     "misaki==0.9.4",
#     "num2words",
#     "spacy",
#     "phonemizer-fork",
#     "espeakng-loader",
#     "en-core-web-sm @ https://github.com/explosion/spacy-models/releases/download/en_core_web_sm-3.8.0/en_core_web_sm-3.8.0-py3-none-any.whl",
# ]
# ///
"""An expressive voice for the lobby bridge's agents, on an Apple Silicon Mac.

The part of OpenAI's `/v1/audio/speech` that the bridge's `openai` voice protocol uses, with one
of three models on MLX:

kokoro (default) Kokoro 82M. The quickest. No directions: tags are taken out.
qwen            Qwen3-TTS. A line may start with how to say it, in square brackets:
                "[sad and hesitant] I really thought it would hold."
chatterbox      Chatterbox Turbo. Its own tags where they happen: "You did it! [laugh]". Speaks in the
                voice of a recording: "voice": "anna" uses <voices>/anna.wav.
"""

import argparse
import io
import json
import re
import sys
import time
import wave
from http.server import BaseHTTPRequestHandler, HTTPServer
from pathlib import Path

# Pinned, so that what runs is what was tried.
MODELS = {
    "kokoro": ("mlx-community/Kokoro-82M-bf16", "a71e4d38b236d968966a2002c4c895dbd12b1c3c"),
    "qwen": (
        "mlx-community/Qwen3-TTS-12Hz-1.7B-CustomVoice-8bit",
        "41d3337e8b7f2843a75841595fc14e4b9a7a4b96",
    ),
    "chatterbox": (
        "mlx-community/chatterbox-turbo-fp16",
        "b2d0a13aa7cfff0a06d9acb247ae91c8f19a6d75",
    ),
}
# American (a…) and British (b…), women (.f) and men (.m).
KOKORO_VOICES = (
    "af_heart", "af_bella", "af_nicole",
    "am_fenrir", "am_onyx", "am_adam", "am_michael", "am_echo", "am_eric", "am_liam", "am_puck",
    "bf_emma", "bf_isabella",
    "bm_george", "bm_lewis", "bm_daniel", "bm_fable",
)
SPEAKERS = ("ryan", "aiden", "serena", "vivian", "uncle_fu", "dylan", "eric", "ono_anna", "sohee")
# A tag is a few words in square brackets; `list[0]` is not one.
TAG = re.compile(r"\[([A-Za-z][A-Za-z ,'-]{1,120})\]")
# The tags Chatterbox Turbo's tokenizer has. It reads any other aloud.
CHATTERBOX_TAGS = frozenset(
    "advertisement angry chuckle cough crying dramatic fear gasp groan happy laugh narration "
    "sarcastic shush sigh sniff surprised whispering".split()
) | {"clear throat"}
# The bridge sends at most 600 characters.
MAX_BODY = 16 * 1024


def directed(text: str) -> tuple[str, str | None]:
    """The words, and how to say them: the tag the line starts with.

    Other tags are taken out, as Qwen would read them aloud.
    """
    text = text.strip()
    first = TAG.match(text)
    words = " ".join(TAG.sub(" ", text).split())
    return words, f"Speak in this manner: {first[1]}." if first else None


def known_tags(text: str) -> str:
    """The line with only the tags Chatterbox knows."""
    kept = TAG.sub(lambda tag: tag[0] if tag[1] in CHATTERBOX_TAGS else " ", text)
    return " ".join(kept.split())


def wav_bytes(samples, rate: int) -> bytes:
    import numpy as np

    pcm = (np.clip(samples, -1.0, 1.0) * 32767).astype("<i2")
    out = io.BytesIO()
    with wave.open(out, "wb") as file:
        file.setnchannels(1)
        file.setsampwidth(2)
        file.setframerate(rate)
        file.writeframes(pcm.tobytes())
    return out.getvalue()


class Engine:
    def __init__(self, name: str, speaker: str, voices: Path):
        import mlx.core as mx
        from huggingface_hub import snapshot_download
        from mlx_audio.tts.utils import load_model

        # MLX keeps freed buffers; without a limit they grow to several GB.
        mx.set_cache_limit(512 * 1024 * 1024)
        self.name, self.speaker, self.voices = name, speaker, voices
        repo, revision = MODELS[name]
        self.model = load_model(Path(snapshot_download(repo, revision=revision)))
        # The first run compiles the graph; better now than while a player waits.
        self.speak("Ready.", None)

    def arguments(self, text: str, voice: str | None) -> tuple[str, dict]:
        voice = (voice or "").lower()
        if self.name == "kokoro":
            voice = voice if voice in KOKORO_VOICES else self.speaker or "af_heart"
            # The first letter of a voice's name is its accent.
            return " ".join(TAG.sub(" ", text).split()), {"voice": voice, "lang_code": voice[0]}
        if self.name == "qwen":
            words, instruct = directed(text)
            speaker = voice if voice in SPEAKERS else self.speaker or "ryan"
            return words, {"voice": speaker, "instruct": instruct}
        # A plain name only: it becomes part of a path.
        clip = self.voices / f"{voice}.wav"
        if re.fullmatch(r"[a-z0-9][a-z0-9_-]{0,63}", voice) and clip.is_file():
            return known_tags(text), {"ref_audio": str(clip)}
        return known_tags(text), {}

    def speak(self, text: str, voice: str | None) -> bytes:
        import numpy as np

        words, arguments = self.arguments(text, voice)
        if not words:
            raise ValueError("there is nothing to say")
        parts = list(self.model.generate(words, **arguments))
        return wav_bytes(np.concatenate([np.array(p.audio) for p in parts]), parts[0].sample_rate)


def handler(engine: Engine, port: int):
    hosts = {f"127.0.0.1:{port}", f"localhost:{port}"}

    class Handler(BaseHTTPRequestHandler):
        # One request at a time, so a client that stalls must not hold the others for ever.
        timeout = 30

        def do_GET(self):
            if self.headers.get("Origin") or self.headers.get("Host") not in hosts:
                return self.answer(403, {"error": "not for web pages"})
            if self.path not in ("/v1/audio/voices", "/v1/audio/speech/voices", "/voices"):
                return self.answer(404, {"error": "no such path"})
            if engine.name == "kokoro":
                voices = list(KOKORO_VOICES)
            elif engine.name == "qwen":
                voices = list(SPEAKERS)
            elif engine.voices.is_dir():
                voices = sorted(p.stem for p in engine.voices.glob("*.wav") if re.fullmatch(r"[a-z0-9][a-z0-9_-]{0,63}", p.stem))
            else:
                voices = []
            self.answer(200, {"voices": voices})

        def do_POST(self):
            # A web page the player visits can reach loopback too; it names its origin.
            if self.headers.get("Origin") or self.headers.get("Host") not in hosts:
                return self.answer(403, {"error": "not for web pages"})
            if self.path != "/v1/audio/speech":
                return self.answer(404, {"error": "no such path"})
            try:
                length = int(self.headers.get("Content-Length", ""))
                if not 0 < length <= MAX_BODY:
                    return self.answer(413, {"error": "too large, or no length"})
                request = json.loads(self.rfile.read(length))
                text, voice = request["input"], request.get("voice")
                if not isinstance(text, str) or not isinstance(voice, str | None):
                    raise ValueError("\"input\" and \"voice\" are strings")
                started = time.monotonic()
                sound = engine.speak(text, voice)
            except (ValueError, KeyError, TypeError) as error:
                return self.answer(400, {"error": f"bad request: {error}"})
            except Exception as error:
                print(f"could not speak: {error!r}", file=sys.stderr, flush=True)
                return self.answer(500, {"error": "could not speak"})
            # Not the words: they are part of a private conversation.
            print(f"{len(text)} characters in {time.monotonic() - started:.2f} s", flush=True)
            self.send(200, "audio/wav", sound)

        def answer(self, status: int, body: dict):
            self.send(status, "application/json", json.dumps(body).encode())

        def send(self, status: int, kind: str, data: bytes):
            self.send_response(status)
            self.send_header("Content-Type", kind)
            self.send_header("Content-Length", str(len(data)))
            self.end_headers()
            self.wfile.write(data)

        def log_message(self, *_):
            pass

    return Handler


def main():
    parser = argparse.ArgumentParser(description=__doc__.split("\n", 1)[0])
    parser.add_argument("--engine", choices=MODELS, default="kokoro")
    parser.add_argument("--port", type=int, default=47791)
    parser.add_argument(
        "--speaker",
        choices=KOKORO_VOICES + SPEAKERS,
        help="the usual voice; default af_heart (kokoro), ryan (qwen)",
    )
    parser.add_argument(
        "--voices",
        type=Path,
        default=Path.home() / ".config" / "vr-lobby" / "voices",
        help="chatterbox: recordings to speak like, <name>.wav, more than 5 s each",
    )
    args = parser.parse_args()

    started = time.monotonic()
    engine = Engine(args.engine, args.speaker, args.voices)
    server = HTTPServer(("127.0.0.1", args.port), handler(engine, args.port))
    print(
        f"ready in {time.monotonic() - started:.1f} s: "
        f"http://127.0.0.1:{args.port}/v1/audio/speech ({args.engine})",
        flush=True,
    )
    try:
        server.serve_forever()
    except KeyboardInterrupt:
        pass


if __name__ == "__main__":
    main()
