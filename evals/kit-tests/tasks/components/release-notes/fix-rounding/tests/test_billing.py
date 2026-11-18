import sys
import unittest

sys.path.insert(0, "/app")
from billing import total  # noqa: E402


class TotalTest(unittest.TestCase):
    def test_half_rounds_up(self):
        self.assertEqual(total([2.675]), 2.68)

    def test_sum_then_round(self):
        self.assertEqual(total([0.125, 0.0]), 0.13)
        self.assertEqual(total([1.1, 2.2]), 3.3)

    def test_empty(self):
        self.assertEqual(total([]), 0.0)


if __name__ == "__main__":
    unittest.main()
