import json
from pathlib import Path
import subprocess
import sys
import tempfile
import unittest
from xml.etree import ElementTree

SCRIPT = Path(__file__).with_name("report-integration-evidence.py")
GITHUB_CASE = "Agent Core reads the configured GitHub repository through the live Composio account"


class IntegrationEvidenceTest(unittest.TestCase):
    def setUp(self):
        temporary = tempfile.TemporaryDirectory()
        self.addCleanup(temporary.cleanup)
        self.directory = Path(temporary.name)

    def report(self, lane, available="unknown"):
        path = self.directory / "public.json"
        result = subprocess.run(
            [sys.executable, str(SCRIPT), lane, "--reports", str(self.directory),
             "--output", str(path), "--availability", available],
            capture_output=True, text=True, check=False,
        )
        self.assertTrue(path.is_file(), result.stderr)
        for value in (result.stdout, result.stderr, path.read_text()):
            self.assertNotIn("private message", value)
            self.assertNotIn("raw credential", value)
        return result.returncode, {case["outcome"] for case in json.loads(path.read_text())["cases"]}

    def write_junit(self, name, test, tag=None):
        root = ElementTree.Element("testsuites")
        case = ElementTree.SubElement(root, "testcase", name=test)
        if tag:
            ElementTree.SubElement(case, tag, message="private message").text = "raw credential"
        ElementTree.SubElement(case, "system-out").text = "private message"
        ElementTree.ElementTree(root).write(self.directory / name, encoding="utf-8")

    def test_requires_real_desktop_junit_results(self):
        self.assertEqual(self.report("desktop"), (1, {"failed"}))
        self.write_junit("desktop-e2e-results.xml", "HX-55 SDK and Chromium share the real desktop lease lifecycle")
        self.write_junit("desktop-results.xml",
                         "two real Linux desktops isolate files and login through host restart, sleep and disaster recovery")
        self.assertEqual(self.report("desktop"), (0, {"passed"}))

    def test_reports_distinct_public_provider_outcomes(self):
        status = self.directory / "composio-github-status.txt"
        self.assertEqual(self.report("github", "false"), (0, {"credential_blocked"}))
        self.assertEqual(self.report("github", "unknown"), (1, {"failed"}))
        self.write_junit("composio-results.xml", GITHUB_CASE, "failure")
        for value in ("unsupported", "credential_blocked", "failed"):
            status.write_text(value)
            self.assertEqual(self.report("github", "true"), (1, {value}))
        status.write_text("raw credential")
        self.assertEqual(self.report("github", "true"), (1, {"failed"}))
        status.write_text("passed")
        self.assertEqual(self.report("github", "true"), (1, {"failed"}))
        self.write_junit("composio-results.xml", GITHUB_CASE)
        self.assertEqual(self.report("github", "true"), (0, {"passed"}))


if __name__ == "__main__":
    unittest.main()
