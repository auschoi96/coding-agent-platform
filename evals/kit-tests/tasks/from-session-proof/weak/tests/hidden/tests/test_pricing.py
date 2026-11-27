import unittest

from pricing import parse_price_cents


class TestParsePriceCents(unittest.TestCase):
    def test_basic_dollars_and_cents(self):
        self.assertEqual(parse_price_cents("0"), 0)
        self.assertEqual(parse_price_cents("12.34"), 1234)
        self.assertEqual(parse_price_cents("42"), 4200)

    def test_dollar_sign_and_whitespace(self):
        self.assertEqual(parse_price_cents(" $9.5 "), 950)
        self.assertEqual(parse_price_cents("$0.01"), 1)

    def test_rejects_negative_and_malformed(self):
        for bad in ("", "   ", "-1.00", "$-5", "abc", "NaN", "Infinity", None):
            with self.assertRaises(ValueError):
                parse_price_cents(bad)

    def test_half_up_decimal_edge_cases(self):
        self.assertEqual(parse_price_cents("1.005"), 101)
        self.assertEqual(parse_price_cents("2.675"), 268)
        self.assertEqual(parse_price_cents("$0.005"), 1)
