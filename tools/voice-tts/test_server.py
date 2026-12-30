"""`python3 -m unittest discover -s tools/voice-tts`: what needs no model."""

import json
import threading
import unittest
import urllib.request
from http.server import HTTPServer
from pathlib import Path

from server import Engine, KOKORO_VOICES, directed, handler, known_tags


class Directed(unittest.TestCase):
    def test_the_first_tag_says_how(self):
        self.assertEqual(
            directed("[sad and quiet] I'm sorry. [sigh] Really."),
            ("I'm sorry. Really.", "Speak in this manner: sad and quiet."),
        )

    def test_a_tag_further_on_is_only_taken_out(self):
        self.assertEqual(directed("You did it! [laugh]"), ("You did it!", None))

    def test_brackets_that_are_no_tag_stay(self):
        self.assertEqual(directed("Take list[0]."), ("Take list[0].", None))


class KnownTags(unittest.TestCase):
    def test_others_are_taken_out(self):
        self.assertEqual(known_tags("[cheerful] You did it! [laugh]"), "You did it! [laugh]")


class KokoroVoices(unittest.TestCase):
    def test_includes_deeper_english_male_voices(self):
        for voice in ("am_fenrir", "am_onyx", "bm_george", "bm_lewis", "bm_daniel", "am_adam"):
            self.assertIn(voice, KOKORO_VOICES)

    def test_arguments_route_lang_code_and_fallback(self):
        engine = object.__new__(Engine)
        engine.name = "kokoro"
        engine.speaker = "af_heart"
        engine.voices = Path("/nonexistent")
        self.assertEqual(
            engine.arguments("Aye, aye, sir.", "am_fenrir"),
            ("Aye, aye, sir.", {"voice": "am_fenrir", "lang_code": "a"}),
        )
        self.assertEqual(
            engine.arguments("Status nominal.", "am_onyx"),
            ("Status nominal.", {"voice": "am_onyx", "lang_code": "a"}),
        )
        self.assertEqual(
            engine.arguments("Standing by.", "bm_george"),
            ("Standing by.", {"voice": "bm_george", "lang_code": "b"}),
        )
        self.assertEqual(
            engine.arguments("Standing by.", "unknown_voice"),
            ("Standing by.", {"voice": "af_heart", "lang_code": "a"}),
        )

    def test_get_voices_endpoint_returns_roster(self):
        engine = object.__new__(Engine)
        engine.name = "kokoro"
        engine.speaker = "af_heart"
        engine.voices = Path("/nonexistent")
        server = HTTPServer(("127.0.0.1", 0), handler(engine, 0))
        port = server.server_address[1]
        server.RequestHandlerClass = handler(engine, port)
        thread = threading.Thread(target=server.serve_forever, daemon=True)
        thread.start()
        try:
            with urllib.request.urlopen(f"http://127.0.0.1:{port}/v1/audio/speech/voices", timeout=5) as resp:
                self.assertEqual(resp.status, 200)
                body = json.loads(resp.read())
                self.assertEqual(body, {"voices": list(KOKORO_VOICES)})
        finally:
            server.shutdown()
            server.server_close()
            thread.join(timeout=5)


if __name__ == "__main__":
    unittest.main()
