"""Join distinct local HX cases with their original JUnit records and validate both reports."""

import argparse
from collections import Counter
from pathlib import Path
import re
from xml.etree import ElementTree as ET


DESKTOP = {9, 10, 11, 12, 24, 33, 34, 35}
PRODUCT = set(range(1, 49)) - DESKTOP
SDK = set(range(49, 61)) - {55}
OWNERS = {
    1: "apps/chat/test/gaia.test.mjs",
    5: "apps/chat/test/gaia.test.mjs",
    47: "tests/server-extension.test.mjs",
    54: "tests/handoff.test.mjs",
    56: "tests/bot-profiles.test.mjs",
}


def case_id(case):
    match = re.match(r"^HX-(\d{2})\s", case.get("name", ""))
    return int(match[1]) if match else None


def complete(path, expected, sources):
    parser = ET.XMLParser(target=ET.TreeBuilder(insert_comments=True))
    tree = ET.parse(path, parser=parser)
    for source, ids, run in sources:
        borrowed = []
        for case in ET.parse(source).iter("testcase"):
            number = case_id(case)
            if number not in ids:
                continue
            actual = Path(case.get("file", ""))
            if not actual.match(OWNERS[number]):
                raise ValueError(f"{source}: unexpected source file for HX-{number:02}")
            case.set("evidence_run_id", str(run))
            case.set("evidence_report", source.name)
            tree.getroot().append(case)
            borrowed.append(number)
        if Counter(borrowed) != Counter(ids):
            raise ValueError(f"{source}: missing or duplicate shared cases (expected {sorted(ids)}, found {borrowed})")
    cases = list(tree.iter("testcase"))
    if Counter(case_id(case) for case in cases) != Counter(expected):
        raise ValueError(f"{path}: missing, duplicate or unexpected cases")
    if sources:
        tree.write(path, encoding="utf-8", xml_declaration=True)
    for case in cases:
        if any(case.find(tag) is not None for tag in ("failure", "error", "skipped")):
            raise ValueError(f"{path}: {case.get('name')} did not pass")


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("lane", choices=["desktop", "product", "sdk", "join"])
    parser.add_argument("report", nargs="?", type=Path)
    parser.add_argument("--chat", type=Path)
    parser.add_argument("--base", type=Path)
    parser.add_argument("--source-run", type=int)
    args = parser.parse_args()
    if args.lane != "join":
        if not args.report:
            parser.error("A JUnit file is required")
        complete(args.report, {"desktop": DESKTOP, "product": PRODUCT, "sdk": SDK}[args.lane], [])
        return
    if not args.chat or not args.source_run:
        parser.error("Joining source records requires --chat and --source-run")
    product = [(args.chat, {1, 5}, args.source_run)]
    sdk = []
    if args.base:
        product.append((args.base, {47}, args.source_run))
        sdk.append((args.base, {54, 56}, args.source_run))
    # Finish both reports even when one suite contains a failed local case.
    errors = []
    for lane, expected, sources in [("product", PRODUCT, product), ("sdk", SDK, sdk)]:
        try:
            complete(Path(f"advanced-{lane}-e2e-results.xml"), expected, sources)
        except (ValueError, OSError, ET.ParseError) as error:
            errors.append(str(error))
    if errors:
        raise SystemExit("\n".join(errors))


if __name__ == "__main__":
    main()
