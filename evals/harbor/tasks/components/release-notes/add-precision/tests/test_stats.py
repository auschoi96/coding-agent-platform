import inspect
import sys
import unittest

sys.path.insert(0, "/app")
from stats import mean  # noqa: E402


class MeanTest(unittest.TestCase):
    def test_unchanged_without_precision(self):
        self.assertEqual(mean([1, 2]), 1.5)
        self.assertEqual(mean([1, 2, 2]), 5 / 3)

    def test_precision(self):
        self.assertEqual(mean([1, 2, 2], precision=2), 1.67)
        self.assertEqual(mean([1, 2, 2], 0), 2)

    def test_default_is_none(self):
        self.assertIsNone(inspect.signature(mean).parameters["precision"].default)


if __name__ == "__main__":
    unittest.main()
