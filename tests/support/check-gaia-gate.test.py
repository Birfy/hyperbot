"""Unit tests for the CI gate without accessing GAIA or its credentials."""

from pathlib import Path
import runpy
import unittest


check = runpy.run_path(str(Path(__file__).with_name("check-gaia-gate.py")))["check"]


class OfficialGaiaGateTest(unittest.TestCase):
    def setUp(self):
        self.summary = {"total": 165, "finished": 165, "with_model_calls": 165,
                        "states": {"succeeded": 155, "timed_out": 10}, "correct": 100}

    def test_complete_real_evaluation_can_pass_a_floor(self):
        check(self.summary, 100)

    def test_incomplete_corpus_fails(self):
        with self.assertRaisesRegex(ValueError, "all 165 questions"):
            check(dict(self.summary, finished=164), 0)

    def test_missing_model_usage_fails(self):
        for calls in [0, 164]:
            with self.subTest(calls=calls), self.assertRaisesRegex(ValueError, "real model usage for all 165"):
                check(dict(self.summary, with_model_calls=calls), 0)

    def test_browser_harness_failure_fails_even_with_a_passing_score(self):
        with self.assertRaisesRegex(ValueError, "browser harness"):
            check(dict(self.summary, states={"harness_error": 1}), 100)

    def test_underperformance_and_invalid_floor_are_distinct(self):
        with self.assertRaisesRegex(ValueError, "configured minimum of 101"):
            check(self.summary, 101)
        with self.assertRaisesRegex(ValueError, "0 to 165"):
            check(self.summary, 166)


if __name__ == "__main__":
    unittest.main()
