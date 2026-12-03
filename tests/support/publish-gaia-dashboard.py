"""Publish whitelisted aggregate counts to the Agent CI Dashboard."""

import json
import os
from pathlib import Path
import sys


def test_counts(path):
    if not path.is_file():
        return None
    try:
        summary = json.loads(path.read_text())
        if not isinstance(summary, dict) or summary.get("attempt", 1) != 1:
            return None
        total, finished, correct = (summary[key] for key in ("total", "finished", "correct"))
    except (ValueError, KeyError, TypeError):
        return None
    if not all(type(count) is int for count in (total, finished, correct)):
        return None
    if total != 165 or not 0 <= correct <= finished <= total:
        return None
    return {
        "planned": total, "executed": finished, "passed": correct,
        "tests": total, "failed": finished - correct, "skipped": total - finished, "flaky": 0,
    }


def write_json(path, value):
    path.write_text(json.dumps(value, indent=2) + "\n")


def publish(summary, output, env):
    counts = test_counts(summary)
    if env.get("CREDENTIALS_OUTCOME") == "failure":
        status, reason = "error", "Missing authorized GAIA evaluation credentials"
    elif env.get("PREPARE_OUTCOME") == "failure":
        status, reason = "error", "The pinned GAIA dataset or scorer could not be prepared"
    elif env.get("BROWSER_OUTCOME") == "failure":
        status, reason = "error", "The GAIA browser job failed before scoring"
    elif counts is None:
        status, reason = "error", "No usable GAIA score was produced"
    elif env.get("SCORE_OUTCOME") == "success":
        status, reason = "pass", None
    else:
        status, reason = "fail", "The GAIA validation gate failed"

    result = {
        "id": "gaia-2023-validation",
        "name": "GAIA 2023 validation (165 questions)",
        "status": status,
        "enforcement": "enforce",
    }
    if reason:
        result["reason"] = reason
    if counts is not None:
        result["metrics"] = {key: counts[key] for key in ("planned", "executed", "passed")}

    repo, run_id = env["GITHUB_REPOSITORY"], env["GITHUB_RUN_ID"]
    output.mkdir(parents=True, exist_ok=True)
    # Replace the previous attempt's test artifact even when the new attempt has no score.
    write_json(output / "dashboard-summary.json", counts if counts is not None else {"status": "not_scored"})
    write_json(output / "daily.json", {
        "schema": "ci-gates/gate-report@1",
        "repo": repo,
        "sha": env["GITHUB_SHA"],
        "event": env["GITHUB_EVENT_NAME"],
        "lane": "daily",
        "level": "C0",
        "verdict": status,
        "results": [result],
        "run": {
            "id": int(run_id),
            "attempt": int(env["GITHUB_RUN_ATTEMPT"]),
            "url": f"{env['GITHUB_SERVER_URL']}/{repo}/actions/runs/{run_id}",
        },
    })


if __name__ == "__main__":
    publish(Path(sys.argv[1]), Path(sys.argv[2]), os.environ)
