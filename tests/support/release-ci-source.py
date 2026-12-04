"""Find trusted push evidence for this exact release candidate, or request a fresh CI run."""

import json
import os
import subprocess
import time
from pathlib import Path


REQUIRED_ARTIFACTS = {
    "base-test-results", "chat-e2e-results", "task-e2e-results",
    "desktop-release-acceptance", "gaia-sandbox-capability-evidence",
}


def api(path):
    return json.loads(subprocess.check_output(["gh", "api", path], text=True))


def eligible(run, repo, sha):
    return (run["event"] == "push" and run["head_branch"] == "main" and run["head_sha"] == sha
            and run["head_repository"]["full_name"] == repo and run["path"] == ".github/workflows/ci.yml")


def main():
    repo, sha = os.environ["GITHUB_REPOSITORY"], os.environ["GITHUB_SHA"]
    prefix = f"repos/{repo}/actions"
    runs = api(f"{prefix}/workflows/ci.yml/runs?head_sha={sha}&branch=main&event=push&per_page=100")
    run = next((r for r in runs["workflow_runs"] if eligible(r, repo, sha)), None)
    source = ""
    if run:
        while run["status"] != "completed":
            time.sleep(15)
            run = api(f"{prefix}/runs/{run['id']}")
        if not eligible(run, repo, sha) or run["conclusion"] != "success":
            raise SystemExit(f"Main CI did not pass for {sha}: {run['html_url']}")
        artifacts = api(f"{prefix}/runs/{run['id']}/artifacts?per_page=100")["artifacts"]
        if REQUIRED_ARTIFACTS <= {a["name"] for a in artifacts if not a["expired"]}:
            source = str(run["id"])
    with Path(os.environ["GITHUB_OUTPUT"]).open("a") as out:
        print(f"run_id={source}", file=out)
    with Path(os.environ["GITHUB_STEP_SUMMARY"]).open("a") as summary:
        if source:
            print(f"Reusing [main CI]({run['html_url']}) for commit `{sha}`.", file=summary)
        else:
            print(f"No retained CI evidence for `{sha}`. Running the full candidate CI.", file=summary)


if __name__ == "__main__":
    main()
