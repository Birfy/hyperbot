"""Check Bench history and report attribution with the patched dashboard collector."""

from io import BytesIO
import json
from types import SimpleNamespace
import unittest
from zipfile import ZipFile

from gsb.project import collect_gaia_bench, run_details, slim_run
from gsb.public_sections import test_history


def workflow_run(run_id, *, conclusion="failure", status="completed", attempt=1):
    return {"id": run_id, "name": "Hyperbot GAIA nightly", "workflow_id": 41, "head_branch": "main",
            "head_sha": f"sha-{run_id}", "event": "schedule", "status": status, "conclusion": conclusion,
            "created_at": "2026-12-03T11:24:00Z", "run_started_at": "2026-12-03T11:25:00Z",
            "updated_at": "2026-12-03T11:35:00Z", "run_attempt": attempt,
            "html_url": f"https://github.com/Test/hyperbot/actions/runs/{run_id}"}


def report_zip(counts):
    output = BytesIO()
    with ZipFile(output, "w") as archive:
        archive.writestr("dashboard-summary.json", json.dumps(counts))
    return output.getvalue()


class Actions:
    def __init__(self):
        self.downloaded = []

    def get(self, path, params):
        assert path == "/repos/Test/hyperbot/actions/workflows/gaia-nightly.yml/runs"
        assert params["branch"] == "main"
        return {"workflow_runs": [workflow_run(24, attempt=2), workflow_run(23, conclusion="success"),
                                  workflow_run(22), workflow_run(21, status="in_progress", conclusion=None)]}

    def paginate(self, path, key, **_):
        if key == "jobs":
            steps = [{"name": "Require authorized evaluation credentials", "conclusion": "failure"}] if "/runs/24/" in path else []
            return [{"steps": steps}]
        if path.endswith("/runs/24/artifacts"):
            return [{"id": 205, "name": "gaia-validation-results", "created_at": "2026-12-03T11:24:59Z"}]
        if path.endswith("/runs/23/artifacts"):
            return [{"id": 208, "name": "gaia-validation-results"},
                    {"id": 209, "name": "advanced-sdk-e2e-results"}]
        return [{"id": 210, "name": "gaia-validation-results"}]

    def download_artifact(self, repo, artifact_id, **_):
        self.downloaded.append(artifact_id)
        if artifact_id == 210:
            return report_zip({"status": "not_scored"})
        return report_zip({"tests": 165, "passed": 112, "failed": 53, "skipped": 0, "flaky": 0})


class GaiaBenchTest(unittest.TestCase):
    def test_scored_unscored_retry_and_in_progress_runs(self):
        actions = Actions()
        config = SimpleNamespace(repo="Test/hyperbot", artifact_max_bytes=8000)
        bench = collect_gaia_bench(actions, config, "gaia-nightly.yml", "main", [])
        retry, scored, unscored, running = bench["runs"]
        self.assertEqual((retry["attempt"], retry["score"], retry["failure_stage"]), (2, None, "credentials"))
        self.assertEqual(scored["score"], {"correct": 112, "finished": 165, "total": 165})
        self.assertEqual(scored["duration_s"], 600)
        self.assertIsNone(unscored["score"])
        self.assertIsNone(running["duration_s"])
        self.assertIsNone(running["score"])
        self.assertCountEqual(actions.downloaded, [208, 210])


    def test_advanced_product_and_desktop_e2e_keep_nightly_counts_and_elapsed_time(self):
        names = {221: "advanced-product-e2e", 222: "advanced-desktop-e2e"}

        class IntegrationActions:
            def paginate(self, _path, key, **_):
                return [{"id": number, "name": name + "-results"} for number, name in names.items()] if key == "artifacts" else []

            def download_artifact(self, _repo, artifact_id, **_):
                name = names[artifact_id]
                output = BytesIO()
                with ZipFile(output, "w") as archive:
                    archive.writestr(name + "-results.xml",
                        '<testsuites><testsuite><testcase name="HX-41"/>'
                        '<testcase name="HX-42"><failure/></testcase></testsuite></testsuites>')
                    archive.writestr(name + "-timing.json", json.dumps({"duration_ms": artifact_id * 8}))
                return output.getvalue()

        config = SimpleNamespace(repo="Test/hyperbot", artifact_max_bytes=8000)
        raw = {**workflow_run(25), "name": "Hyperbot trusted integration"}
        history = test_history([run_details(IntegrationActions(), config, slim_run(raw, {}))])
        self.assertEqual(len(history), 2)
        for row, (number, name) in zip(history, names.items()):
            self.assertEqual((row["artifact"], row["layer"], row["event"], row["duration_ms"]),
                             (name + "-results", "e2e", "schedule", number * 8))
            self.assertEqual(row["counts"], {"tests": 2, "passed": 1, "failed": 1, "skipped": 0, "flaky": 0})


if __name__ == "__main__":
    unittest.main()
