"""Report deterministic GAIA capability UT/ST evidence from the existing CI test runs."""

import argparse
from collections import Counter
import json
from pathlib import Path
import re

from junit_evidence import read_junit

MANIFEST = Path(__file__).with_name("gaia-capability-cases.json")


def build_report(lane, definitions, directory):
    reports = {name: read_junit(directory / name) for name in sorted({case["report"] for case in definitions})}
    results = []
    for case in definitions:
        verdicts, error = reports[case["report"]]
        source = case["source"]
        matches = [state for file, state in verdicts.get(case["test"], [])
                   if file == source or file.endswith("/" + source)]
        if error or not matches:
            observed = error or "missing_case"
        elif len(matches) > 1:
            observed = "duplicate_case"
        else:
            observed = matches[0]
        results.append({**case, "observed": observed})

    summary = {}
    for level in sorted({case["level"] for case in results}):
        counts = Counter(case["observed"] for case in results if case["level"] == level)
        summary[level] = {"planned": sum(counts.values()), "executed": counts["passed"] + counts["failed"],
                          "outcomes": dict(sorted(counts.items()))}
    return {"schema": 1, "lane": lane, "mode": "deterministic", "summary": summary, "cases": results}


def main():
    matrix = json.loads(MANIFEST.read_text())
    cases = [case for definitions in matrix.values() for case in definitions]
    ids = {case["id"] for case in cases}
    entries = {(case["report"], case["source"], case["test"]) for case in cases}
    if (len(ids) != len(cases) or len(entries) != len(cases)
            or any(not re.fullmatch(r"GC-\d{2}", case["id"]) or case["level"] not in {"UT", "ST"} for case in cases)):
        raise SystemExit("GAIA capability matrix has invalid or duplicate entries")

    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("lane", choices=matrix)
    parser.add_argument("--reports", type=Path, default=Path("."))
    parser.add_argument("--output", type=Path, required=True)
    parser.add_argument("--summary", type=Path)
    args = parser.parse_args()
    report = build_report(args.lane, matrix[args.lane], args.reports)
    args.output.parent.mkdir(parents=True, exist_ok=True)
    args.output.write_text(json.dumps(report, indent=2) + "\n")

    rows = ["| Layer | Planned | Executed | Passed |", "| --- | ---: | ---: | ---: |"]
    for level, counts in report["summary"].items():
        rows.append(f"| {level} | {counts['planned']} | {counts['executed']} | {counts['outcomes'].get('passed', 0)} |")
    for case in report["cases"]:
        if case["observed"] != "passed":
            rows.append(f"\n- {case['id']} ({case['feature']}): {case['observed']}")
    summary = f"### GAIA capability checks · {args.lane}\n\n" + "\n".join(rows)
    print(summary)
    if args.summary:
        with args.summary.open("a") as output:
            output.write("\n" + summary + "\n")
    return 0 if all(case["observed"] == "passed" for case in report["cases"]) else 1


if __name__ == "__main__":
    raise SystemExit(main())
