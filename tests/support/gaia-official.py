"""Prepare and score the official GAIA validation split in a private directory."""

import argparse
from collections import Counter
from contextlib import redirect_stdout
import csv
from hashlib import sha256
import importlib.util
import io
import json
from pathlib import Path
import re
import warnings


LEVEL_COUNTS = {1: 53, 2: 86, 3: 26}
STATES = {"succeeded", "failed", "cancelled", "interrupted", "timed_out", "harness_error"}
ERROR_CODES = {"run_deadline", "run_cancelled", "waiting_user", "waiting_computer",
               "TimeoutError", "attachment_over_upload_limit", "invalid_attachment_path",
               "unexpected_dispatch_count"}


def prepare(directory):
    import pyarrow.parquet as parquet

    dataset = directory / "dataset"
    split = dataset / "2023/validation"
    rows = parquet.read_table(split / "metadata.parquet").to_pylist()
    if Counter(int(row["Level"]) for row in rows) != LEVEL_COUNTS:
        raise ValueError("Unexpected official validation split")
    questions, answers = [], {}
    for row in rows:
        identifier = row["task_id"]
        if identifier in answers or not isinstance(row["Final answer"], str):
            raise ValueError("Duplicate case or missing answer")
        filename = row.get("file_path") or row.get("file_name")
        if filename:
            path = (dataset / filename if filename.startswith("2023/") else split / filename).resolve()
            filename = path.relative_to(split.resolve())
            if not path.is_file():
                raise ValueError(f"Missing attachment: {identifier}")
            filename = str(Path("2023/validation") / filename)
        questions.append({"id": identifier, "level": int(row["Level"]), "question": row["Question"], "file": filename or None})
        answers[identifier] = row["Final answer"]
    (directory / "questions.json").write_text(json.dumps(questions, ensure_ascii=False))
    (directory / "answer-key.json").write_text(json.dumps(answers, ensure_ascii=False))
    print(f"Prepared {len(questions)} questions and {sum(bool(question['file']) for question in questions)} attachments.")


def score(directory, partial=False, attempt=1):
    results = directory if attempt == 1 else directory / "attempts" / str(attempt)
    provenance_path = results / "provenance.json"
    if provenance_path.is_file():
        provenance = json.loads(provenance_path.read_text())
        for key, name in (("scorer_sha256", "scorer.py"), ("questions_sha256", "questions.json")):
            if key in provenance and sha256((directory / name).read_bytes()).hexdigest() != provenance[key]:
                raise ValueError(f"{name} changed after the evaluation")
    spec = importlib.util.spec_from_file_location("leaderboard_scorer", directory / "scorer.py")
    scorer = importlib.util.module_from_spec(spec)
    questions = json.loads((directory / "questions.json").read_text())
    answers = json.loads((directory / "answer-key.json").read_text())
    if len(questions) != 165 or len(answers) != 165 or {question["id"] for question in questions} != set(answers):
        raise ValueError("Question IDs and answer IDs do not match the official validation split")
    levels = {level: {"correct": 0, "total": total, "finished": 0} for level, total in LEVEL_COUNTS.items()}
    states, errors, tools = Counter(), Counter(), Counter()
    research, tool_failures, delivery = Counter(), Counter(), Counter()
    web_reads = {}
    measured_read_cases = 0
    rows = []
    with warnings.catch_warnings(), redirect_stdout(io.StringIO()):
        warnings.simplefilter("ignore", UserWarning)
        spec.loader.exec_module(scorer)
        for question in questions:
            identifier, level = question["id"], question["level"]
            if not re.fullmatch(r"[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}", identifier):
                raise ValueError("Invalid GAIA task ID")
            path = results / "outcomes" / f"{identifier}.json"
            if not path.exists():
                continue
            result = json.loads(path.read_text())
            state = result["state"]
            if result["id"] != identifier or result["level"] != level or state not in STATES:
                raise ValueError(f"Invalid result receipt: {identifier}")
            answer = result["answer"]
            correct = state == "succeeded" and bool(answer and answer.strip()) and scorer.question_scorer(answer, answers[identifier])
            levels[level]["correct"] += int(correct)
            levels[level]["finished"] += 1
            states[state] += 1
            if state != "succeeded":
                error = result.get("error")
                errors[error if error in ERROR_CODES else state] += 1
            calls = Counter(tool["name"] for tool in result.get("tools", []) if tool["status"] == "complete")
            tools.update(calls)
            evidence = result.get("evidence", {})
            research.update(evidence.get("research", {}))
            if "webReads" in evidence:
                measured_read_cases += 1
                for name, counts in evidence["webReads"].items():
                    web_reads.setdefault(name, Counter()).update(counts)
            tool_failures.update(evidence.get("toolFailures", {}))
            if evidence:
                delivery[evidence["delivery"]] += 1
            video = Path("browser") / identifier / "browser.webm"
            rows.append({"task_id": identifier, "level": level, "correct": bool(correct), "state": state,
                         "attachment": bool(question["file"]), "elapsed_ms": result["elapsedMs"],
                         "web_search_calls": calls["web_search"], "attachment_read_calls": calls["read_artifact"],
                         "model_calls": result.get("usage", {}).get("calls", 0), "browser_verified": result.get("browserVerified", False),
                         "recorded": (results / video).is_file()})
    if not partial and attempt == 1 and len(rows) != len(questions):
        raise ValueError(f"Missing {len(questions) - len(rows)} result receipts")
    if not partial and not rows:
        raise ValueError("No GAIA result receipts for this attempt")
    correct = sum(level["correct"] for level in levels.values())
    summary = {"attempt": attempt, "total": len(questions), "finished": len(rows), "correct": correct, "levels": levels,
               "states": states, "errors": errors, "completed_tools": tools,
               "web_read_outcomes": web_reads, "cases_with_web_read_telemetry": measured_read_cases,
               "research_evidence": research, "tool_failures": tool_failures, "chat_delivery": delivery,
               "with_model_calls": sum(row["model_calls"] > 0 for row in rows),
               "browser_verified": sum(row["browser_verified"] for row in rows),
               "recordings": sum(row["recorded"] for row in rows)}
    if not partial:
        with (results / "scores.csv").open("w", newline="") as stream:
            writer = csv.DictWriter(stream, fieldnames=rows[0].keys(), lineterminator="\n")
            writer.writeheader()
            writer.writerows(rows)
        (results / "summary.json").write_text(json.dumps(summary, indent=2) + "\n")
    print(json.dumps(summary))


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("command", choices=["prepare", "score"])
    parser.add_argument("directory", type=Path)
    parser.add_argument("--partial", action="store_true")
    parser.add_argument("--attempt", type=int, default=1)
    args = parser.parse_args()
    if not 1 <= args.attempt < 2**53:
        parser.error("--attempt must be a positive safe integer")
    if args.command == "prepare":
        prepare(args.directory)
    else:
        score(args.directory, partial=args.partial, attempt=args.attempt)
