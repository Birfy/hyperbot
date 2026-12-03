"""Publish allow-listed evidence for the Computer Use and Composio acceptance cases."""

import argparse
from collections import defaultdict
import json
from pathlib import Path
from xml.etree import ElementTree

LANES = {
    "desktop": ("computer-use", "linux-docker-chromium", "real-desktop", (
        ("INT-01", "desktop-e2e-results.xml", "HX-55 SDK and Chromium share the real desktop lease lifecycle"),
        ("INT-02", "desktop-results.xml",
         "two real Linux desktops isolate files and login through host restart, sleep and disaster recovery"),
    )),
    "gmail": ("composio", "gmail-fixture", "fixture", (
        ("INT-03", "chat-results.xml", "53-filter-app App catalog filtering selects the matching toolkit"),
        ("INT-04", "chat-results.xml", "Composio Gmail in Chromium requires a verified callback and an explicit one-shot search"),
        ("INT-05", "chat-results.xml", "Composio Gmail reuses an existing account and reports an empty search"),
        ("INT-06", "chat-results.xml", "Composio Gmail decline resumes the original conversation without reading mail"),
        ("INT-07", "chat-results.xml", "Composio Gmail blocks a one-shot approval after the simulated account is revoked"),
    )),
    "github": ("composio", "github", "live", (
        ("INT-08", "composio-results.xml", "Agent Core reads the configured GitHub repository through the live Composio account"),
    )),
}

LIVE_STATUSES = {"passed", "failed", "unsupported", "credential_blocked"}


def junit_verdicts(path):
    verdicts = defaultdict(list)
    try:
        root = ElementTree.parse(path).getroot()
    except (OSError, ElementTree.ParseError):
        return verdicts
    if root.tag in {"testsuite", "testsuites"}:
        for case in root.iter("testcase"):
            verdict = "passed" if not any(case.find(tag) is not None for tag in ("error", "failure", "skipped")) else "failed"
            verdicts[case.get("name")].append(verdict)
    return verdicts


def github_status(directory, matched, available):
    if available == "false":
        return "credential_blocked"
    if available != "true":
        return "failed"
    try:
        configured = (directory / "composio-github-status.txt").read_text().strip()
    except (OSError, UnicodeError):
        return "failed"
    if configured not in LIVE_STATUSES or (configured == "passed" and matched != ["passed"]):
        return "failed"
    return configured


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("lane", choices=LANES)
    parser.add_argument("--reports", type=Path, default=Path("."))
    parser.add_argument("--output", type=Path, required=True)
    parser.add_argument("--availability", choices=("true", "false", "unknown"), default="unknown")
    args = parser.parse_args()
    provider, backend, mode, cases = LANES[args.lane]
    reports = {name: junit_verdicts(args.reports / name) for name in sorted({name for _, name, _ in cases})}
    results = []
    for case_id, report, name in cases:
        matched = reports[report].get(name, [])
        if mode == "live":
            outcome = github_status(args.reports, matched, args.availability)
        else:
            outcome = "passed" if matched == ["passed"] else "failed"
        results.append({"id": case_id, "provider": provider, "backend": backend, "mode": mode, "outcome": outcome})

    args.output.parent.mkdir(parents=True, exist_ok=True)
    args.output.write_text(json.dumps({"schema": 1, "cases": results}, indent=2) + "\n")
    for result in results:
        print(f"{result['id']} {result['provider']}/{result['backend']} ({result['mode']}): {result['outcome']}")
    return 0 if all(case["outcome"] == "passed" or
                    (mode == "live" and args.availability == "false" and case["outcome"] == "credential_blocked")
                    for case in results) else 1


if __name__ == "__main__":
    raise SystemExit(main())
