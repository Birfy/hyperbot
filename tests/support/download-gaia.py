"""Download the pinned official GAIA validation dataset and scorer."""

from hashlib import sha256
from pathlib import Path
import shutil
import sys

from huggingface_hub import hf_hub_download, snapshot_download


DATASET_REVISION = "682dd723ee1e1697e00360edccf2366dc8418dd9"
SCORER_REVISION = "9f133d71362e77b3539f1514f31b9c101a545fec"
SCORER_DIGEST = "0d44c07f3046eec521697c22e3eaca8719cc81e422a8eaf32695c5f22bdac6e2"


def download(directory):
    directory.mkdir(mode=0o700, parents=True, exist_ok=True)
    snapshot_download("gaia-benchmark/GAIA", repo_type="dataset", revision=DATASET_REVISION, token=True,
                      allow_patterns=["2023/validation/*"], local_dir=directory / "dataset")
    source = hf_hub_download("gaia-benchmark/leaderboard", "scorer.py", repo_type="space", revision=SCORER_REVISION,
                             local_dir=directory / "scorer-source")
    if sha256(Path(source).read_bytes()).hexdigest() != SCORER_DIGEST:
        raise ValueError("Pinned GAIA scorer integrity check failed")
    shutil.copyfile(source, directory / "scorer.py")


if __name__ == "__main__":
    download(Path(sys.argv[1]))
