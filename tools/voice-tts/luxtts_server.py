#!/usr/bin/env python3
"""Speaks in the voice of a short recording, with LuxTTS on an NVIDIA graphics card (Windows or Linux).

The same part of OpenAI's `/v1/audio/speech` as `server.py`, and what the lobby's voice recorder needs to
save, list and delete voices (`web/src/speech/voiceTemplates.ts`). A voice is `<name>.wav` with what is said
in it beside it, `<name>.txt`. Setting it up: README.md.
"""

import argparse
import base64
import binascii
import contextlib
import io
import json
import os
import re
import sys
import time
import wave
from http.server import BaseHTTPRequestHandler, HTTPServer
from pathlib import Path

from server import TAG, wav_bytes

# Pinned, so that what runs is what was tried.
MODEL, REVISION = "YatharthS/LuxTTS", "527f245a276a0eb42ea103a7a512bcfd771eb9b6"
RATE = 48_000
SPEECH = "/v1/audio/speech"
LISTS = (f"{SPEECH}/voices", "/v1/audio/voices", "/voices")
NAME = re.compile(r"[a-z0-9][a-z0-9_-]{0,63}")
# The model copies how long the words took, so the recording must not be cut short of its transcript.
MIN_SECONDS, MAX_SECONDS = 1.0, 10.0
MAX_TEXT = 1000
MAX_SPEECH_BODY = 16 * 1024
# 10 s at 96 kHz, in base64, and room to spare.
MAX_VOICE_BODY = 4 * 1024 * 1024


class Voices:
    """The recordings in a folder."""

    def __init__(self, folder: Path):
        self.folder = folder

    def files(self, name: str) -> tuple[Path, Path]:
        # A plain name only: it becomes part of a path.
        if not NAME.fullmatch(name):
            raise ValueError("a voice's name is lowercase letters, digits, - and _")
        return self.folder / f"{name}.wav", self.folder / f"{name}.txt"

    def names(self) -> list[str]:
        """Those with a transcript: without one there is nothing to line the recording up with."""
        if not self.folder.is_dir():
            return []
        found = (p.stem for p in self.folder.glob("*.wav") if p.with_suffix(".txt").is_file())
        return sorted(name for name in found if NAME.fullmatch(name))

    def save(self, name: str, transcript: str, sound: bytes) -> tuple[float, int]:
        """How long it is, and its sample rate."""
        clip, words = self.files(name)
        transcript = " ".join(transcript.split())
        if not transcript or len(transcript) > MAX_TEXT:
            raise ValueError("the transcript is empty or too long")
        try:
            with wave.open(io.BytesIO(sound)) as file:
                rate, frames = file.getframerate(), file.getnframes()
                whole = len(file.readframes(frames)) == frames * file.getsampwidth() * file.getnchannels()
        except (wave.Error, EOFError) as error:
            raise ValueError("the recording is not a WAV file") from error
        seconds = frames / rate if rate else 0.0
        if not whole or not MIN_SECONDS <= seconds <= MAX_SECONDS + 0.1:
            raise ValueError(f"a recording is {MIN_SECONDS:.0f} to {MAX_SECONDS:.0f} s long")
        self.folder.mkdir(parents=True, exist_ok=True)
        # Complete or not at all, also when the disk is full.
        for path, data in ((clip, sound), (words, transcript.encode())):
            part = path.with_name(path.name + ".part")
            part.write_bytes(data)
            os.replace(part, path)
        return seconds, rate

    def delete(self, name: str) -> None:
        for path in self.files(name):
            path.unlink(missing_ok=True)


class Engine:
    def __init__(self, voices: Voices, steps: int, cache: Path | None):
        import torch

        if not torch.cuda.is_available():
            raise SystemExit("PyTorch finds no NVIDIA graphics card it can use")
        self.voices, self.steps = voices, steps
        self.load(torch, cache)
        # By name: when the recording was written, and what the model made of it.
        self.heard: dict[str, tuple[int, tuple]] = {}
        if voices.names():
            # The first run is slow; better now than while a player waits.
            self.speak("Ready.", voices.names()[0])

    def load(self, torch, cache: Path | None) -> None:
        """As LuxTTS's own `load_models_gpu`, but reading weights only, never code, from the downloaded files,
        and without Whisper: the transcripts are there."""
        from huggingface_hub import snapshot_download
        from linacodec.vocoder.vocos import Vocos
        from torch.nn.utils import parametrize
        from zipvoice.models.zipvoice_distill import ZipVoiceDistill
        from zipvoice.tokenizer.tokenizer import EmiliaTokenizer
        from zipvoice.utils.feature import VocosFbank

        try:
            folder = Path(snapshot_download(MODEL, revision=REVISION, cache_dir=cache, local_files_only=True))
        except FileNotFoundError:
            folder = Path(snapshot_download(MODEL, revision=REVISION, cache_dir=cache))
        weights = lambda path: torch.load(path, map_location="cuda", weights_only=True)
        self.tokenizer = EmiliaTokenizer(token_file=str(folder / "tokens.txt"))
        settings = json.loads((folder / "config.json").read_text(encoding="utf-8"))
        self.model = ZipVoiceDistill(
            **settings["model"], vocab_size=self.tokenizer.vocab_size, pad_id=self.tokenizer.pad_id
        )
        self.model.load_state_dict(weights(folder / "model.pt")["model"], strict=True)
        self.model = self.model.to("cuda").eval()
        self.features = VocosFbank()
        self.vocoder = Vocos.from_hparams(str(folder / "vocoder" / "config.yaml")).to("cuda")
        for layer in self.vocoder.upsampler.upsample_layers[:2]:
            parametrize.remove_parametrizations(layer, "weight")
        self.vocoder.load_state_dict(weights(folder / "vocoder" / "vocos.bin"))
        self.vocoder.eval()
        self.vocoder.freq_range = 12_000
        self.vocoder.return_48k = True

    def prompt(self, name: str) -> tuple:
        from zipvoice.modeling_utils import process_audio

        clip, words = self.voices.files(name)
        written = clip.stat().st_mtime_ns
        known = self.heard.get(name)
        if known and known[0] == written:
            return known[1]
        transcript = words.read_text(encoding="utf-8").strip()
        # It prints the transcript, which is nobody else's business.
        with contextlib.redirect_stdout(io.StringIO()):
            made = process_audio(
                str(clip), lambda _: {"text": transcript}, self.tokenizer, self.features, "cuda",
                target_rms=0.01, duration=MAX_SECONDS + 1,
            )
        self.heard[name] = (written, made)
        return made

    def speak(self, text: str, voice: str | None) -> bytes:
        from zipvoice.modeling_utils import generate

        words = " ".join(TAG.sub(" ", text).split())
        if not words or len(words) > MAX_TEXT:
            raise ValueError("there is nothing to say, or too much")
        names = self.voices.names()
        if not names:
            raise ValueError("no voice is recorded yet: record one in the lobby's voice recorder")
        # A voice it does not have is spoken in the first it has.
        name = voice.lower() if voice and voice.lower() in names else names[0]
        sound = generate(
            *self.prompt(name), words, self.model, self.vocoder, self.tokenizer,
            num_step=self.steps, t_shift=0.9,
        )
        return wav_bytes(sound.squeeze().float().cpu().numpy(), RATE)


def handler(engine, voices: Voices, port: int):
    hosts = {f"127.0.0.1:{port}", f"localhost:{port}"}

    class Handler(BaseHTTPRequestHandler):
        # One request at a time, so a client that stalls must not hold the others for ever.
        timeout = 30

        def allowed(self) -> bool:
            # A web page the player visits can reach loopback too; it names its origin.
            if not self.headers.get("Origin") and self.headers.get("Host") in hosts:
                return True
            self.answer(403, {"error": "not for web pages"})
            return False

        def body(self, limit: int) -> dict:
            length = int(self.headers.get("Content-Length", ""))
            if not 0 < length <= limit:
                raise ValueError("too large, or no length")
            request = json.loads(self.rfile.read(length))
            if not isinstance(request, dict):
                raise ValueError("not a JSON object")
            return request

        def do_GET(self):
            if not self.allowed():
                return
            if self.path not in LISTS:
                return self.answer(404, {"error": "no such path"})
            self.answer(200, {"voices": voices.names(), "writable": True, "max_seconds": MAX_SECONDS})

        def do_POST(self):
            if not self.allowed():
                return
            if self.path not in (SPEECH, *LISTS):
                return self.answer(404, {"error": "no such path"})
            try:
                if self.path == SPEECH:
                    self.say(self.body(MAX_SPEECH_BODY))
                else:
                    self.save(self.body(MAX_VOICE_BODY))
            except (ValueError, KeyError, TypeError) as error:
                self.answer(400, {"error": str(error)})
            except Exception as error:
                print(f"it failed: {error!r}", file=sys.stderr, flush=True)
                self.answer(500, {"error": "the voice server failed"})

        def do_DELETE(self):
            if not self.allowed():
                return
            above, _, name = self.path.rpartition("/")
            if above not in LISTS:
                return self.answer(404, {"error": "no such path"})
            try:
                voices.delete(name)
            except ValueError as error:
                return self.answer(400, {"error": str(error)})
            except OSError as error:
                return self.answer(500, {"error": f"could not delete it: {error.strerror}"})
            self.answer(200, {"voices": voices.names()})

        def say(self, request: dict) -> None:
            text, voice = request["input"], request.get("voice")
            if not isinstance(text, str) or not isinstance(voice, str | None):
                raise ValueError('"input" and "voice" are strings')
            started = time.monotonic()
            sound = engine.speak(text, voice)
            # Not the words: they are part of a private conversation.
            print(f"{len(text)} characters in {time.monotonic() - started:.2f} s", flush=True)
            self.send(200, "audio/wav", sound)

        def save(self, request: dict) -> None:
            name, transcript, audio = request["name"], request["transcript"], request["audio_b64"]
            if not all(isinstance(part, str) for part in (name, transcript, audio)):
                raise ValueError('"name", "transcript" and "audio_b64" are strings')
            try:
                sound = base64.b64decode(audio, validate=True)
            except binascii.Error as error:
                raise ValueError("the recording is not base64") from error
            seconds, rate = voices.save(name, transcript, sound)
            self.answer(
                200,
                {"voice": name, "duration_s": round(seconds, 2), "sample_rate": rate, "voices": voices.names()},
            )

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
    parser.add_argument("--port", type=int, default=47792)
    parser.add_argument("--steps", type=int, default=4, help="more sound better and take longer")
    parser.add_argument(
        "--voices",
        type=Path,
        default=Path.home() / ".config" / "vr-lobby" / "voices",
        help="where the recordings are kept",
    )
    parser.add_argument("--cache", type=Path, help="where the model is kept; default: Hugging Face's own folder")
    args = parser.parse_args()

    started = time.monotonic()
    voices = Voices(args.voices)
    engine = Engine(voices, args.steps, args.cache)
    # Listens only once it can speak: the lobby waits for the port to answer.
    server = HTTPServer(("127.0.0.1", args.port), handler(engine, voices, args.port))
    print(f"ready in {time.monotonic() - started:.1f} s: http://127.0.0.1:{args.port}{SPEECH}", flush=True)
    try:
        server.serve_forever()
    except KeyboardInterrupt:
        pass


if __name__ == "__main__":
    main()
