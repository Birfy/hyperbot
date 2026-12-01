"""Write evaluation metadata without credentials, question text or answers."""

from importlib.metadata import version
import json
import os
from pathlib import Path
import runpy
from subprocess import check_output
import sys


def git(*args):
    return check_output(["git", *args], text=True).strip()


if __name__ == "__main__":
    pins = runpy.run_path(str(Path(__file__).with_name("download-gaia.py")))
    provenance = {
        "commit": git("rev-parse", "HEAD"),
        "tree": git("rev-parse", "HEAD^{tree}"),
        "modified": bool(git("status", "--porcelain", "--untracked-files=no")),
        "profile": os.environ["HYPERBOT_GAIA_OFFICIAL_EXTENSION"],
        "model": os.environ["HYPERBOT_GAIA_MODEL"],
        "concurrency": int(os.environ["HYPERBOT_GAIA_OFFICIAL_CONCURRENCY"]),
        "dataset_revision": pins["DATASET_REVISION"],
        "scorer_revision": pins["SCORER_REVISION"],
        "agent_core_version": version("openjiuwen"),
        "node_version": check_output(["node", "--version"], text=True).strip(),
    }
    Path(sys.argv[1]).write_text(json.dumps(provenance, indent=2) + "\n")
