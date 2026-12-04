"""Publish provider coverage independently from the fixture suites and overall job conclusion."""

import json
import os
from pathlib import Path


def coverage(env):
    results = []
    for key, name, live in (
        ("REFERENCE_E2E", "Reference apps (fixture)", False),
        ("ADVANCED_E2E", "SDK and Chat (fixture)", False),
        ("DESKTOPS", "Linux desktop integration", False),
        ("MODEL", "DeepSeek (live)", True),
        ("CONNECTOR", "Composio (live)", True),
        ("LIVE_GROUP", "Group briefing (live)", True),
    ):
        job = env[key]
        if job == "failure":
            status = "fail"
        elif job == "success" and (not live or env.get(key + "_AVAILABLE") == "true"):
            status = "pass"
        elif job == "skipped" and ((key == "REFERENCE_E2E" and env.get("EARLIER_REFERENCE_E2E") == "true")
                                   or (key == "DESKTOPS" and env.get("EARLIER_DESKTOP_TEST") == "true")):
            status = "pass"
        else:
            status = "not_run"
        results.append({"id": key.lower(), "name": name, "status": status, "enforcement": "observe"})
    statuses = {result["status"] for result in results}
    return {"schema": "ci-gates/gate-report@1", "repo": env["GITHUB_REPOSITORY"], "sha": env["GITHUB_SHA"],
            "event": env["GITHUB_EVENT_NAME"], "lane": "daily", "level": "C0",
            "verdict": "fail" if "fail" in statuses else "not_run" if "not_run" in statuses else "pass",
            "results": results, "run": {"id": int(env["GITHUB_RUN_ID"]), "attempt": int(env["GITHUB_RUN_ATTEMPT"]),
            "url": f"{env['GITHUB_SERVER_URL']}/{env['GITHUB_REPOSITORY']}/actions/runs/{env['GITHUB_RUN_ID']}" }}


if __name__ == "__main__":
    path = Path("integration-coverage/daily.json")
    path.parent.mkdir(exist_ok=True)
    path.write_text(json.dumps(coverage(os.environ), indent=2) + "\n")
