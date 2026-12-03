import importlib.util
import tempfile
from pathlib import Path
import unittest
from xml.etree import ElementTree

SCRIPT = Path(__file__).with_name("report-gaia-capabilities.py")
spec = importlib.util.spec_from_file_location("report_gaia_capabilities", SCRIPT)
module = importlib.util.module_from_spec(spec)
spec.loader.exec_module(module)


class GaiaCapabilityEvidenceTest(unittest.TestCase):
    def setUp(self):
        temporary = tempfile.TemporaryDirectory()
        self.addCleanup(temporary.cleanup)
        self.directory = Path(temporary.name)
        self.root = ElementTree.Element("testsuites")
        self.cases = [{
            "id": "GC-01", "level": "UT", "feature": "research",
            "source": "tests/a.test.mjs", "test": "unit", "report": "case-results.xml",
        }, {
            "id": "GC-02", "level": "ST", "feature": "research",
            "source": "tests/b.test.mjs", "test": "system", "report": "case-results.xml",
        }]

    def case(self, test, file, status=None):
        element = ElementTree.SubElement(self.root, "testcase", name=test, file=file)
        if status:
            ElementTree.SubElement(element, status).text = "fixture payload must stay in the original report"

    def report(self):
        ElementTree.ElementTree(self.root).write(self.directory / "case-results.xml", encoding="utf-8")
        return module.build_report("fixture", self.cases, self.directory)

    def test_completed_failures_count_as_executed_and_payload_is_omitted(self):
        self.case("unit", "/workspace/tests/a.test.mjs")
        self.case("system", "tests/b.test.mjs", "failure")
        report = self.report()
        self.assertEqual(report["summary"], {
            "UT": {"planned": 1, "executed": 1, "outcomes": {"passed": 1}},
            "ST": {"planned": 1, "executed": 1, "outcomes": {"failed": 1}},
        })
        self.assertNotIn("fixture payload", str(report))
        self.assertNotIn("/workspace", str(report))

    def test_missing_skipped_and_duplicate_cases_cannot_count_as_executed(self):
        self.case("unit", "tests/another.test.mjs")
        self.case("system", "tests/b.test.mjs", "skipped")
        report = self.report()
        self.assertEqual([case["observed"] for case in report["cases"]], ["missing_case", "skipped"])
        self.assertTrue(all(result["executed"] == 0 for result in report["summary"].values()))
        self.case("system", "tests/b.test.mjs")
        self.assertEqual(self.report()["cases"][1]["observed"], "duplicate_case")

    def test_missing_and_invalid_reports_are_distinct(self):
        report = module.build_report("fixture", self.cases, self.directory)
        self.assertEqual(report["cases"][0]["observed"], "missing_report")
        (self.directory / "case-results.xml").write_text("<testsuites")
        report = module.build_report("fixture", self.cases, self.directory)
        self.assertEqual(report["cases"][0]["observed"], "invalid_report")


if __name__ == "__main__":
    unittest.main()
