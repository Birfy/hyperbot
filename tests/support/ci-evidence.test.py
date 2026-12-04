"""Check release source selection and reuse of original JUnit results."""

import importlib.util
import os
from pathlib import Path
import tempfile
import unittest
from unittest.mock import patch
from xml.etree import ElementTree as ET


def load(name):
    spec = importlib.util.spec_from_file_location(name, Path(__file__).with_name(name + ".py"))
    module = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(module)
    return module


ci = load("release-ci-source")
hx = load("verify-advanced-e2e")


class EvidenceTests(unittest.TestCase):
    def setUp(self):
        tmp = tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        self.root = Path(tmp.name)

    def test_release_source(self):
        run = dict(id=14, event="push", head_branch="main", head_sha="abc", head_repository={"full_name": "org/repo"},
                   path=".github/workflows/ci.yml", html_url="https://example.test/run/14",
                   status="completed", conclusion="success")
        env = dict(GITHUB_REPOSITORY="org/repo", GITHUB_SHA="abc",
                   GITHUB_OUTPUT=str(self.root / "output"), GITHUB_STEP_SUMMARY=str(self.root / "summary"))
        artifacts = [{"name": name, "expired": False} for name in ci.REQUIRED_ARTIFACTS]
        for field, value in [("event", "pull_request"), ("head_branch", "other"), ("head_sha", "other"),
                             ("head_repository", {"full_name": "other/repo"}), ("path", "other.yml")]:
            self.assertFalse(ci.eligible({**run, field: value}, "org/repo", "abc"))
        with patch.dict(os.environ, env), patch.object(ci.time, "sleep"):
            with patch.object(ci, "api", side_effect=[{"workflow_runs": [{**run, "status": "in_progress"}]},
                                                      run, {"artifacts": artifacts}]):
                ci.main()
                self.assertEqual((self.root / "output").read_text(), "run_id=14\n")
            with patch.object(ci, "api", side_effect=[{"workflow_runs": [run]},
                                                      {"artifacts": [{**a, "expired": True} for a in artifacts]}]):
                ci.main()
                self.assertEqual((self.root / "output").read_text().splitlines()[-1], "run_id=")
            with patch.object(ci, "api", return_value={"workflow_runs": [{**run, "conclusion": "failure"}]}):
                with self.assertRaises(SystemExit):
                    ci.main()

    def test_junit_join_and_rejections(self):
        target = self.root / "advanced.xml"
        source = self.root / "chat-results.xml"
        src = '<testcase name="HX-01 shared" file="apps/chat/test/gaia.test.mjs"/>'
        for records, error in [
            (src, None), ("", "missing"), (src * 2, "duplicate"), (src.replace("gaia.test", "other.test"), "source"),
            (src.replace("/>", "><skipped/></testcase>"), "did not pass"),
            (src.replace("/>", "><failure/></testcase>"), "did not pass"),
        ]:
            with self.subTest(records=records):
                target.write_text('<testsuites><testcase name="HX-02 local"/></testsuites>')
                source.write_text(f"<testsuites>{records}</testsuites>")
                args = (target, {1, 2}, [(source, {1}, 14)])
                if error:
                    with self.assertRaisesRegex(ValueError, error):
                        hx.complete(*args)
                else:
                    hx.complete(*args)
                    case = ET.parse(target).find("testcase[@evidence_run_id='14']")
                    self.assertEqual(case.get("evidence_report"), source.name)


if __name__ == "__main__":
    unittest.main()
