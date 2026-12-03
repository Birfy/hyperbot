"""Verify first-pass and retry exports without calling a model or loading GAIA."""

import csv
import json
from pathlib import Path
import subprocess
import sys
from tempfile import TemporaryDirectory
import unittest
from uuid import UUID


class OfficialGaiaScoringTest(unittest.TestCase):
    def test_partial_retry_cannot_replace_the_first_pass_or_disclose_private_values(self):
        private = "PRIVATE_REFERENCE_AND_QUESTION"
        with TemporaryDirectory() as directory:
            root = Path(directory)
            questions = [{"id": str(UUID(int=index)), "level": level, "question": private, "file": private}
                         for index, level in enumerate([1] * 53 + [2] * 86 + [3] * 26)]
            (root / "questions.json").write_text(json.dumps(questions))
            (root / "answer-key.json").write_text(json.dumps({entry["id"]: private for entry in questions}))
            (root / "scorer.py").write_text(
                f"print({private!r})\n"
                "def question_scorer(answer, reference):\n"
                "    print(reference)\n"
                "    return answer == reference\n"
            )
            retry = root / "attempts" / "2"
            (retry / "outcomes").mkdir(parents=True)
            (root / "outcomes").mkdir()

            def receipt(destination, index, state, answer):
                entry = questions[index]
                result = {"id": entry["id"], "level": entry["level"], "state": state,
                          "answer": answer, "elapsedMs": 1000, "usage": {"calls": 1},
                          "error": private, "recording": private, "timings": [private]}
                (destination / "outcomes" / f'{entry["id"]}.json').write_text(json.dumps(result))

            def score(*options):
                tool = Path(__file__).with_name("gaia-official.py")
                return subprocess.run([sys.executable, str(tool), "score", directory, *options],
                                      text=True, capture_output=True)

            receipt(root, 0, "failed", None)
            self.assertNotEqual(score().returncode, 0)
            self.assertEqual(score("--partial").returncode, 0)
            self.assertFalse((root / "summary.json").exists())
            for index in range(1, len(questions)):
                receipt(root, index, "succeeded", private)
            receipt(retry, 0, "succeeded", private)
            for options, output, correct, attempt, finished in [
                ((), root, 164, 1, 165), (("--attempt", "2"), retry, 1, 2, 1),
            ]:
                scored = score(*options)
                self.assertEqual(scored.returncode, 0, scored.stderr)
                summary = json.loads(scored.stdout)
                self.assertEqual((summary["correct"], summary["attempt"], summary["finished"]),
                                 (correct, attempt, finished))
                for path in [output / "summary.json", output / "scores.csv"]:
                    self.assertNotIn(private, path.read_text())
                with (output / "scores.csv").open(newline="") as stream:
                    rows = list(csv.DictReader(stream))
                self.assertEqual(len(rows), finished)
                self.assertEqual(rows[0]["correct"], str(attempt == 2))
                self.assertEqual(rows[0]["recorded"], "False")
            self.assertEqual(json.loads((root / "summary.json").read_text())["correct"], 164)
            self.assertNotEqual(score("--attempt", "3").returncode, 0)


if __name__ == "__main__":
    unittest.main()
