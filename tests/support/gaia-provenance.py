"""Write evaluation metadata without credentials, question text or answers."""

from hashlib import sha256
from importlib.metadata import version
import json
from pathlib import Path
import platform
import runpy
from subprocess import check_output
import sys


def git(*args):
    return check_output(["git", *args], text=True).strip()


if __name__ == "__main__":
    root, attempt_dir = (Path(arg) for arg in sys.argv[1:3])
    config = json.loads(sys.argv[3])
    pins = runpy.run_path(str(Path(__file__).with_name("download-gaia.py")))
    diff = check_output(["git", "diff", "--binary", "HEAD"])
    profile = Path(config["profile"]).resolve()
    repo = Path(git("rev-parse", "--show-toplevel"))
    config["profile"] = str(profile.relative_to(repo)) if profile.is_relative_to(repo) else profile.name
    provenance = {
        **config,
        "commit": git("rev-parse", "HEAD"),
        "tree": git("rev-parse", "HEAD^{tree}"),
        "modified": bool(diff),
        "tracked_diff_sha256": sha256(diff).hexdigest() if diff else None,
        "profile_sha256": sha256(profile.read_bytes()).hexdigest(),
        "dataset_revision": pins["DATASET_REVISION"],
        "scorer_revision": pins["SCORER_REVISION"],
        "scorer_sha256": sha256((root / "scorer.py").read_bytes()).hexdigest(),
        "questions_sha256": sha256((root / "questions.json").read_bytes()).hexdigest(),
        "agent_core_version": version("openjiuwen"),
        "python_version": platform.python_version(),
        "node_version": check_output(["node", "--version"], text=True).strip(),
    }
    destination = attempt_dir / "provenance.json"
    if destination.exists():
        if json.loads(destination.read_text()) != provenance:
            raise SystemExit("GAIA attempt settings changed; use a separate evaluation directory or attempt")
    else:
        if any((attempt_dir / "outcomes").glob("*.json")):
            raise SystemExit("Existing GAIA receipts lack provenance; use a separate evaluation directory or attempt")
        temporary = destination.with_suffix(".tmp")
        temporary.write_text(json.dumps(provenance, indent=2) + "\n")
        temporary.replace(destination)
