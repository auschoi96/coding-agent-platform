import sys
import unittest

sys.path.insert(0, "/app")
from stats import median  # noqa: E402


class MedianTest(unittest.TestCase):
    def test_odd_length(self):
        self.assertEqual(median([3, 1, 2]), 2)

    def test_even_length_averages_the_middle_pair(self):
        self.assertEqual(median([4, 1, 3, 2]), 2.5)

    def test_floats_and_negatives(self):
        self.assertAlmostEqual(median([-1.5, 2.5, 0.5]), 0.5)

    def test_single_value(self):
        self.assertEqual(median([7]), 7)

    def test_input_list_is_not_changed(self):
        values = [3, 1, 2]
        median(values)
        self.assertEqual(values, [3, 1, 2])

    def test_empty_list_raises(self):
        with self.assertRaises(ValueError):
            median([])


if __name__ == "__main__":
    unittest.main()
