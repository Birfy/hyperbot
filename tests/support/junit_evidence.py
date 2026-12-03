"""Extract verdicts and file identities from a JUnit report."""

from collections import defaultdict
from xml.etree import ElementTree


def read_junit(path):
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
        verdicts[case.get("name")].append((case.get('file', ''), state))
    return verdicts, None
