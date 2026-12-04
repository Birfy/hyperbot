"""Unit tests for the CI gate without accessing GAIA or its credentials."""

from pathlib import Path
import json
import runpy
from tempfile import TemporaryDirectory
import unittest


check = runpy.run_path(str(Path(__file__).with_name("check-gaia-gate.py")))["check"]
publish = runpy.run_path(str(Path(__file__).with_name("publish-gaia-dashboard.py")))["publish"]


class OfficialGaiaGateTest(unittest.TestCase):
    def setUp(self):
        self.summary = {"total": 165, "finished": 165, "with_model_calls": 165,
                        "browser_verified": 155, "states": {"succeeded": 155, "timed_out": 10}, "correct": 100}

    def test_complete_real_evaluation_can_pass_a_floor(self):
        check(self.summary, 100)

    def test_missing_browser_delivery_fails_independently_of_score(self):
        for verified in (0, 154):
            with self.assertRaisesRegex(ValueError, "final replies in Chromium"):
                check(dict(self.summary, correct=129, browser_verified=verified), 100)

    def test_incomplete_corpus_fails(self):
        with self.assertRaisesRegex(ValueError, "all 165 questions"):
            check(dict(self.summary, finished=164), 0)

    def test_full_retry_cannot_pass_the_first_pass_gate(self):
        with self.assertRaisesRegex(ValueError, "first pass"):
            check(dict(self.summary, attempt=2), 0)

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

    def test_integration_coverage_distinguishes_live_and_fixture_execution(self):
        coverage = runpy.run_path(str(Path(__file__).with_name("integration-coverage.py")))["coverage"]
        env = dict(REFERENCE_E2E="success", ADVANCED_E2E="success", MODEL="success", MODEL_AVAILABLE="true",
                   CONNECTOR="success", CONNECTOR_AVAILABLE="false", LIVE_GROUP="skipped", DESKTOPS="success",
                   GITHUB_REPOSITORY="example/project", GITHUB_SHA="a"*40, GITHUB_EVENT_NAME="schedule",
                   GITHUB_RUN_ID="1", GITHUB_RUN_ATTEMPT="1", GITHUB_SERVER_URL="https://github.com")
        report = coverage(env)
        self.assertEqual(report["verdict"], "not_run")
        states = {row["id"]: row["status"] for row in report["results"]}
        self.assertEqual((states["model"], states["connector"], states["live_group"]), ("pass", "not_run", "not_run"))
        self.assertEqual(coverage(dict(env, REFERENCE_E2E="failure"))["verdict"], "fail")

    def test_dashboard_records_score_and_gate_outcome_independently(self):
        env = {
            "GITHUB_REPOSITORY": "Birfy/hyperbot", "GITHUB_SHA": "a" * 40,
            "GITHUB_EVENT_NAME": "schedule", "GITHUB_RUN_ID": "42", "GITHUB_RUN_ATTEMPT": "1",
            "GITHUB_SERVER_URL": "https://github.com", "CREDENTIALS_OUTCOME": "success",
        }
        with TemporaryDirectory() as directory:
            root = Path(directory)
            source, output = root / "summary.json", root / "dashboard"
            source.write_text(json.dumps({**self.summary, "errors": {"private diagnostic": 1}}))
            for outcome, verdict in [("success", "pass"), ("failure", "fail")]:
                with self.subTest(outcome=outcome):
                    publish(source, output, dict(env, SCORE_OUTCOME=outcome))
                    counts = json.loads((output / "dashboard-summary.json").read_text())
                    report = json.loads((output / "daily.json").read_text())
                    self.assertEqual(counts, {"planned": 165, "executed": 165, "passed": 100,
                                              "tests": 165, "failed": 65, "skipped": 0, "flaky": 0})
                    self.assertEqual(report["verdict"], verdict)
                    self.assertNotIn("private diagnostic", json.dumps(report))

            source.unlink()
            publish(source, output, dict(env, CREDENTIALS_OUTCOME="failure", GITHUB_RUN_ATTEMPT="2"))
            self.assertEqual(json.loads((output / "dashboard-summary.json").read_text()), {"status": "not_scored"})
            report = json.loads((output / "daily.json").read_text())
            self.assertEqual(report["verdict"], "error")
            self.assertEqual(report["run"]["attempt"], 2)
            publish(source, output, dict(env, BROWSER_OUTCOME="failure"))
            report = json.loads((output / "daily.json").read_text())
            self.assertEqual(report["results"][0]["reason"], "The GAIA browser job failed before scoring")
            source.write_text(json.dumps(dict(self.summary, attempt=2)))
            publish(source, output, dict(env, SCORE_OUTCOME="success"))
            self.assertEqual(json.loads((output / "dashboard-summary.json").read_text()), {"status": "not_scored"})


if __name__ == "__main__":
    unittest.main()
