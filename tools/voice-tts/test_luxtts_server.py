"""`python3 -m unittest discover -s tools/voice-tts`: what needs no model."""

import base64
import json
import tempfile
import threading
import unittest
import urllib.error
import urllib.request
from http.server import HTTPServer
from pathlib import Path

from luxtts_server import MAX_SECONDS, Voices, handler
from server import wav_bytes


class Spoken:
    """Stands in for the model."""

    def __init__(self):
        self.asked = []

    def speak(self, text, voice):
        self.asked.append((text, voice))
        return b"RIFF"


class OverHttp(unittest.TestCase):
    def setUp(self):
        folder = tempfile.TemporaryDirectory()
        self.addCleanup(folder.cleanup)
        self.folder = Path(folder.name) / "voices"
        self.engine = Spoken()
        server = HTTPServer(("127.0.0.1", 0), None)
        self.port = server.server_address[1]
        server.RequestHandlerClass = handler(self.engine, Voices(self.folder), self.port)
        thread = threading.Thread(target=server.serve_forever, daemon=True)
        thread.start()
        self.addCleanup(thread.join, 5)
        self.addCleanup(server.server_close)
        self.addCleanup(server.shutdown)

    def ask(self, method, path="", body=None, headers=None):
        request = urllib.request.Request(
            f"http://127.0.0.1:{self.port}/v1/audio/speech{path}",
            method=method,
            data=None if body is None else json.dumps(body).encode(),
            headers=headers or {},
        )
        opener = urllib.request.build_opener(urllib.request.ProxyHandler({}))
        try:
            with opener.open(request, timeout=5) as response:
                return response.status, response.read()
        except urllib.error.HTTPError as error:
            return error.code, error.read()

    def clip(self, name="abe", seconds=3.0):
        sound = wav_bytes([0.1] * int(seconds * 16_000), 16_000)
        return {"name": name, "transcript": " Hello  there. ", "audio_b64": base64.b64encode(sound).decode()}

    def test_a_voice_is_saved_listed_and_deleted(self):
        status, body = self.ask("POST", "/voices", self.clip())
        self.assertEqual(status, 200)
        self.assertEqual(
            json.loads(body), {"voice": "abe", "duration_s": 3.0, "sample_rate": 16_000, "voices": ["abe"]}
        )
        self.assertEqual((self.folder / "abe.txt").read_text(), "Hello there.")
        status, body = self.ask("GET", "/voices")
        self.assertEqual(json.loads(body), {"voices": ["abe"], "writable": True, "max_seconds": MAX_SECONDS})
        status, body = self.ask("DELETE", "/voices/abe")
        self.assertEqual((status, json.loads(body)), (200, {"voices": []}))
        self.assertEqual(list(self.folder.iterdir()), [])

    def test_a_recording_without_a_transcript_is_not_offered(self):
        self.folder.mkdir()
        (self.folder / "guppi.wav").write_bytes(b"")
        self.assertEqual(json.loads(self.ask("GET", "/voices")[1])["voices"], [])

    def test_what_cannot_be_a_voice_is_refused(self):
        bad = [
            self.clip(name="../abe"),
            self.clip(seconds=0.5),
            self.clip(seconds=MAX_SECONDS + 1),
            {**self.clip(), "transcript": " "},
            {**self.clip(), "audio_b64": base64.b64encode(b"not a sound").decode()},
            {**self.clip(), "audio_b64": "?"},
            {"name": "abe"},
            [],
        ]
        for body in bad:
            self.assertEqual(self.ask("POST", "/voices", body)[0], 400)
        self.assertFalse(self.folder.exists())
        self.assertEqual(self.ask("DELETE", "/voices/a.b")[0], 400)

    def test_it_speaks(self):
        self.assertEqual(self.ask("POST", "", {"input": "Hi.", "voice": "abe"}), (200, b"RIFF"))
        self.assertEqual(self.engine.asked, [("Hi.", "abe")])
        self.assertEqual(self.ask("POST", "", {"input": 3})[0], 400)

    def test_web_pages_are_refused(self):
        for method, path in (("GET", "/voices"), ("POST", "/voices"), ("DELETE", "/voices/abe")):
            self.assertEqual(self.ask(method, path, headers={"Origin": "https://example.com"})[0], 403)


if __name__ == "__main__":
    unittest.main()
