"""`python3 -m unittest discover -s tools/voice-tts`: what needs no model."""

import unittest

from server import directed, known_tags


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


if __name__ == "__main__":
    unittest.main()
