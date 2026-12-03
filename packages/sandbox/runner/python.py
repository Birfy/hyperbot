"""Runs inside the isolated container. The host never imports user code."""

import base64
import json
import os
from pathlib import Path
import re
import stat
import subprocess
import sys


ROOT = Path("/work")
INPUTS = ROOT / "inputs"
OUTPUT = ROOT / "output"
filename = re.compile(r"[A-Za-z0-9][A-Za-z0-9 _.()-]{0,119}\Z")


def valid_name(value):
    return isinstance(value, str) and filename.fullmatch(value)


def prefix(fd, size):
    fd.seek(0)
    return fd.read(size).decode("utf-8", errors="replace")


def main():
    request = json.load(sys.stdin)
    INPUTS.mkdir()
    OUTPUT.mkdir()
    for member in request.pop("inputs"):
        name = member["name"]
        if not valid_name(name):
            raise ValueError("Invalid input name")
        (INPUTS / name).write_bytes(base64.b64decode(member["data"], validate=True))
    bash = request.get("language") == "bash"
    script = ROOT / ("task.sh" if bash else "task.py")
    script.write_text(request["code"], encoding="utf-8")
    command = ["/bin/bash", "--noprofile", "--norc"] if bash else [sys.executable, "-I"]
    with (ROOT / "stdout").open("w+b") as stdout, (ROOT / "stderr").open("w+b") as stderr:
        try:
            process = subprocess.run(
                [*command, str(script)], cwd=ROOT, timeout=14, stdin=subprocess.DEVNULL,
                stdout=stdout, stderr=stderr, env={"PATH": os.pathsep.join((str(Path(sys.executable).parent), os.defpath)), "LANG": "C.UTF-8"},
            )
        except subprocess.TimeoutExpired:
            return {"status": "timed_out", "exitCode": None, "stdout": prefix(stdout, 4000), "stderr": prefix(stderr, 2000)}
        result = {"status": "completed", "exitCode": process.returncode,
                  "stdout": prefix(stdout, 4000), "stderr": prefix(stderr, 2000)}
    name = request.get("output")
    if process.returncode == 0 and valid_name(name):
        try:
            directory = os.open(OUTPUT, os.O_RDONLY | os.O_DIRECTORY | os.O_NOFOLLOW)
            try:
                options = os.O_RDONLY | os.O_NOFOLLOW | os.O_NONBLOCK
                with os.fdopen(os.open(name, options, dir_fd=directory), "rb") as file:
                    details = os.fstat(file.fileno())
                    if stat.S_ISREG(details.st_mode) and details.st_nlink == 1:
                        limit = request["outputLimit"]
                        result["outputSize"] = details.st_size
                        if details.st_size <= limit:
                            data = file.read(limit + 1)
                            result["outputSize"] = len(data)
                            if len(data) <= limit:
                                result["file"] = base64.b64encode(data).decode("ascii")
            finally:
                os.close(directory)
        except OSError:
            pass
    return result


if __name__ == "__main__":
    print(json.dumps(main()))
