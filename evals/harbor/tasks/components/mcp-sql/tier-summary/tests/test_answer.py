import json
import unittest


class AnswerTest(unittest.TestCase):
    def test_answer(self):
        answer = json.load(open("/app/answer.json"))
        self.assertEqual(answer["tiers"], 5)
        self.assertEqual(float(answer["max_discount"]), 22.5)


if __name__ == "__main__":
    unittest.main()
