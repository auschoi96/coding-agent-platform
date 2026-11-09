import sys
import unittest

sys.path.insert(0, "/app")
import pricing  # noqa: E402


class DiscountsTest(unittest.TestCase):
    def test_matches_finance_table(self):
        self.assertEqual({k: float(v) for k, v in pricing.DISCOUNTS.items()}, {'bronze': 3.25, 'silver': 6.5, 'gold': 9.75, 'platinum': 14.0, 'staff': 22.5})

    def test_price_still_works(self):
        self.assertEqual(pricing.price(100, "gold"), 90.25)
        self.assertEqual(pricing.price(80, "unknown"), 80)


if __name__ == "__main__":
    unittest.main()
