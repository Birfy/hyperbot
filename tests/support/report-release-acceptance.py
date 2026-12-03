"""Verify the named acceptance cases and publish only their public verdicts."""

import argparse
from collections import defaultdict
import json
from pathlib import Path
import re
from xml.etree import ElementTree

MANIFEST = Path(__file__).with_name("release-acceptance.json")


def read_verdicts(path):
    try:
        root = ElementTree.parse(path).getroot()
    except FileNotFoundError:
        return {}, "missing_report"
    except (OSError, ElementTree.ParseError):
        return {}, "invalid_report"
    if root.tag not in {"testsuite", "testsuites"}:
        return {}, "invalid_report"

    verdicts = defaultdict(list)
    for case in root.iter("testcase"):
        if case.find("failure") is not None or case.find("error") is not None:
            state = "failed"
        elif case.find("skipped") is not None:
            state = "skipped"
        else:
            state = "passed"
        verdicts[case.get("name")].append(state)
    return verdicts, None


def build_report(lane, definition, directory, availability):
    mode = definition["mode"]
    cases = definition["cases"]
    reports = {}
    if availability == "true":
        for name in sorted({case["report"] for case in cases}):
            reports[name] = read_verdicts(directory / name)

    results = []
    for case in cases:
        if availability == "false" and mode == "live":
            observed = "skipped_missing_configuration"
        elif availability != "true":
            observed = "configuration_check_unavailable"
        else:
            verdicts, error = reports[case["report"]]
            matches = verdicts.get(case["test"], [])
            if error or not matches:
                observed = error or "missing_case"
            elif len(matches) != 1:
                observed = "duplicate_case"
            else:
                observed = matches[0]
        results.append({**case, "observed": observed})
    return {"schema": 1, "lane": lane, "mode": mode, "cases": results}


def main():
    matrix = json.loads(MANIFEST.read_text())
    ids = [case["id"] for lane in matrix.values() for case in lane["cases"]]
    if len(set(ids)) != len(ids) or any(not re.fullmatch(r"RA-\d{2}", case_id) for case_id in ids):
        raise SystemExit("Acceptance matrix contains invalid or duplicate case IDs")

    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("lane", choices=matrix)
    parser.add_argument("--availability", choices=("true", "false", "unknown"), default="true")
    parser.add_argument("--reports", type=Path, default=Path("."))
    parser.add_argument("--output", type=Path, required=True)
    parser.add_argument("--summary", type=Path)
    args = parser.parse_args()
    report = build_report(args.lane, matrix[args.lane], args.reports, args.availability)
    args.output.parent.mkdir(parents=True, exist_ok=True)
    args.output.write_text(json.dumps(report, indent=2) + "\n")

    rows = [f"| {case['id']} | {report['mode']} | {case['expected']} | {case['observed']} |" for case in report["cases"]]
    summary = "\n".join(["| Case | Mode | Expected | Observed |", "| --- | --- | --- | --- |", *rows])
    print(summary)
    if args.summary:
        with args.summary.open("a") as output:
            output.write("\n" + summary + "\n")

    allowed = {"passed", "skipped_missing_configuration"}
    return 0 if all(case["observed"] in allowed for case in report["cases"]) else 1


if __name__ == "__main__":
    raise SystemExit(main())
