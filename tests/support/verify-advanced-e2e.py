"""Reject missing, duplicated, skipped, or misplaced HX-01–HX-48 test cases."""

from collections import Counter
import re
import sys
from xml.etree import ElementTree


def main():
    lane, file = sys.argv[1:]
    desktop = {9, 10, 11, 12, 24, 33, 34, 35}
    lanes = {"desktop": desktop, "product": set(range(1, 49)) - desktop}
    expected = Counter({number: 1 for number in lanes[lane]})
    found = Counter()
    skipped = []
    for case in ElementTree.parse(file).iter("testcase"):
        name = case.get("name", "")
        if match := re.match(r"^HX-(\d{2})\s", name):
            found[int(match[1])] += 1
            if case.find("skipped") is not None:
                skipped.append(name)
        else:
            raise SystemExit(f"Unexpected test case in the {lane} report: {name}")
    if found != expected or skipped:
        raise SystemExit(f"{lane} report mismatch. Missing: {list((expected - found).elements())}. "
                         f"Unexpected or duplicate: {list((found - expected).elements())}. Skipped: {skipped}")
    print(f"Verified {sum(found.values())} distinct advanced {lane} E2E cases.")


if __name__ == "__main__":
    main()
