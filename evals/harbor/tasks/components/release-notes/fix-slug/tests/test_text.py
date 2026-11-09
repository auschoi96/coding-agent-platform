import sys
import unittest

sys.path.insert(0, "/app")
from text import slugify  # noqa: E402


class SlugifyTest(unittest.TestCase):
    def test_collapses_and_trims(self):
        self.assertEqual(slugify("Hello,  World!"), "hello-world")
        self.assertEqual(slugify("  Rust & Go "), "rust-go")

    def test_plain(self):
        self.assertEqual(slugify("release 2026"), "release-2026")
        self.assertEqual(slugify("a"), "a")


if __name__ == "__main__":
    unittest.main()
