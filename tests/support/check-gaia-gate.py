"""Publish a compact official GAIA aggregate and apply configured CI checks."""

import json
import os
from pathlib import Path
import sys


def check(summary, floor):
    if summary.get("attempt", 1) != 1:
        raise ValueError("The GAIA gate requires the first pass")
    if summary["total"] != 165 or summary["finished"] != 165:
        raise ValueError("GAIA did not finish all 165 questions")
    if summary["with_model_calls"] != 165:
        raise ValueError("GAIA did not record real model usage for all 165 questions")
    if summary["states"].get("harness_error", 0):
        raise ValueError("The GAIA browser harness recorded errors")
    if summary.get("browser_verified") != summary["states"].get("succeeded", 0):
        raise ValueError("Successful runs require matching final replies in Chromium")
    if not 0 <= floor <= 165:
        raise ValueError("Set HYPERBOT_GAIA_MIN_CORRECT to an integer from 0 to 165")
    if summary["correct"] < floor:
        raise ValueError(f'GAIA scored {summary["correct"]}/165 with a configured minimum of {floor}')


if __name__ == "__main__":
    result = json.loads(Path(sys.argv[1]).read_text())
    floor = int(os.environ.get("HYPERBOT_GAIA_MIN_CORRECT") or "0")
    label = (f'GAIA 2023 validation scored **{result["correct"]}/{result["total"]}**. '
             f'{result["browser_verified"]} replies were verified in Chromium. '
             f'{result["with_model_calls"]} cases recorded model usage.\n')
    if destination := os.environ.get("GITHUB_STEP_SUMMARY"):
        with Path(destination).open("a") as summary_file:
            summary_file.write(label)
    print(label)
    check(result, floor)
