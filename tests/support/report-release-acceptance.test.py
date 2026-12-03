import json
from pathlib import Path
import subprocess
import sys
import tempfile
import unittest
from xml.etree import ElementTree

SCRIPT = Path(__file__).with_name("report-release-acceptance.py")


class AcceptanceEvidenceTest(unittest.TestCase):
    def setUp(self):
        temporary = tempfile.TemporaryDirectory()
        self.addCleanup(temporary.cleanup)
        self.directory = Path(temporary.name)
        self.matrix = json.loads(SCRIPT.with_name("release-acceptance.json").read_text())

    def seed(self, lane, state, duplicate=False):
        roots = {}
        for case in self.matrix[lane]["cases"]:
            if case["report"] not in roots:
                roots[case["report"]] = ElementTree.Element("testsuites")
            root = roots[case["report"]]
            test = ElementTree.SubElement(root, "testcase", name=case["test"])
            if state:
                ElementTree.SubElement(test, state, message="private fixture marker").text = "raw provider payload"
                ElementTree.SubElement(test, "system-out").text = "raw standard output"
            if duplicate:
                ElementTree.SubElement(root, "testcase", name=case["test"])
        for name, root in roots.items():
            ElementTree.ElementTree(root).write(self.directory / name, encoding="utf-8")

    def record(self, lane, availability="true"):
        report = self.directory / "public.json"
        summary = self.directory / "summary.md"
        completed = subprocess.run(
            [sys.executable, str(SCRIPT), lane, "--availability", availability,
             "--reports", str(self.directory), "--output", str(report), "--summary", str(summary)],
            capture_output=True, text=True, check=False,
        )
        self.assertTrue(report.is_file(), completed.stderr)
        content = report.read_text()
        for value in (content, summary.read_text(), completed.stdout, completed.stderr):
            self.assertNotIn("private fixture marker", value)
            self.assertNotIn("raw provider payload", value)
            self.assertNotIn("raw standard output", value)
        return completed.returncode, {case["observed"] for case in json.loads(content)["cases"]}

    def test_requires_named_fixture_evidence_in_every_report(self):
        self.assertEqual(self.record("headless"), (1, {"missing_report"}))
        self.seed("headless", None)
        self.assertEqual(self.record("headless"), (0, {"passed"}))
        (self.directory / "minimal-results.xml").write_text("<testsuites/>")
        (self.directory / "package-results.xml").write_text("<testsuites>")
        self.assertEqual(self.record("headless"), (1, {"passed", "missing_case", "invalid_report"}))

    def test_duplicate_and_skipped_cases_cannot_pass(self):
        self.seed("desktop", None, duplicate=True)
        self.assertEqual(self.record("desktop"), (1, {"duplicate_case"}))
        self.seed("desktop", "skipped")
        self.assertEqual(self.record("desktop"), (1, {"skipped"}))

    def test_live_availability_and_assertion_failure_remain_distinct(self):
        self.assertEqual(self.record("composio", "false"), (0, {"skipped_missing_configuration"}))
        self.assertEqual(self.record("composio", "unknown"), (1, {"configuration_check_unavailable"}))
        self.assertEqual(self.record("chat", "false"), (1, {"configuration_check_unavailable"}))
        self.seed("composio", "failure")
        self.assertEqual(self.record("composio"), (1, {"failed"}))
        self.seed("composio", None)
        self.assertEqual(self.record("composio"), (0, {"passed"}))


if __name__ == "__main__":
    unittest.main()
