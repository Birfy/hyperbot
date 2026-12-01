"""Prepare and score the official GAIA validation split in a private directory."""

import argparse
from collections import Counter
from contextlib import redirect_stdout
import csv
import importlib.util
import io
import json
from pathlib import Path
import warnings


LEVEL_COUNTS = {1: 53, 2: 86, 3: 26}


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


def score(directory, partial=False):
    spec = importlib.util.spec_from_file_location("leaderboard_scorer", directory / "scorer.py")
    scorer = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(scorer)
    questions = json.loads((directory / "questions.json").read_text())
    answers = json.loads((directory / "answer-key.json").read_text())
    if {question["id"] for question in questions} != set(answers) or len(questions) != 165:
        raise ValueError("Question IDs and answer IDs do not match the official validation split")
    levels = {level: {"correct": 0, "total": total, "finished": 0} for level, total in LEVEL_COUNTS.items()}
    states, errors, tools = Counter(), Counter(), Counter()
    research, tool_failures, delivery = Counter(), Counter(), Counter()
    web_reads = {}
    measured_read_cases = 0
    rows = []
    with warnings.catch_warnings(), redirect_stdout(io.StringIO()):
        warnings.simplefilter("ignore", UserWarning)
        for question in questions:
            identifier, level = question["id"], question["level"]
            path = directory / "outcomes" / f"{identifier}.json"
            if not path.exists():
                continue
            result = json.loads(path.read_text())
            if result["id"] != identifier or result["level"] != level:
                raise ValueError(f"Invalid result receipt: {identifier}")
            answer = result["answer"]
            correct = result["state"] == "succeeded" and bool(answer and answer.strip()) and scorer.question_scorer(answer, answers[identifier])
            levels[level]["correct"] += int(correct)
            levels[level]["finished"] += 1
            states[result["state"]] += 1
            if result["state"] != "succeeded":
                errors[result.get("error") or result["state"]] += 1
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
            rows.append({"task_id": identifier, "level": level, "correct": bool(correct), "state": result["state"],
                         "attachment": bool(question["file"]), "elapsed_ms": result["elapsedMs"],
                         "web_search_calls": calls["web_search"], "attachment_read_calls": calls["read_artifact"],
                         "model_calls": result.get("usage", {}).get("calls", 0), "browser_verified": result.get("browserVerified", False),
                         "recording": str(video) if (directory / video).is_file() else ""})
    if not partial and len(rows) != len(questions):
        raise ValueError(f"Missing {len(questions) - len(rows)} result receipts")
    correct = sum(level["correct"] for level in levels.values())
    summary = {"total": len(questions), "finished": len(rows), "correct": correct, "levels": levels,
               "states": states, "errors": errors, "completed_tools": tools,
               "web_read_outcomes": web_reads, "cases_with_web_read_telemetry": measured_read_cases,
               "research_evidence": research, "tool_failures": tool_failures, "chat_delivery": delivery,
               "with_model_calls": sum(row["model_calls"] > 0 for row in rows),
               "browser_verified": sum(row["browser_verified"] for row in rows),
               "recordings": sum(bool(row["recording"]) for row in rows)}
    if not partial:
        (directory / "summary.json").write_text(json.dumps(summary, indent=2) + "\n")
        with (directory / "scores.csv").open("w", newline="") as stream:
            writer = csv.DictWriter(stream, fieldnames=rows[0].keys())
            writer.writeheader()
            writer.writerows(rows)
    print(json.dumps(summary))


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("command", choices=["prepare", "score"])
    parser.add_argument("directory", type=Path)
    parser.add_argument("--partial", action="store_true")
    args = parser.parse_args()
    if args.command == "prepare":
        prepare(args.directory)
    else:
        score(args.directory, partial=args.partial)
