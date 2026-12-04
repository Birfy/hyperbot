"""Check distribution documentation and local links before publishing a version."""

import json
from pathlib import Path
import re
import unittest

ROOT = Path(__file__).resolve().parents[2]


class DistributionDocs(unittest.TestCase):
    def test_workspace_versions_match_release_and_sdk_install_example(self):
        version = json.loads((ROOT / "package.json").read_text())["version"]
        for pattern in ("packages/*/package.json", "apps/*/package.json", "examples/*/package.json"):
            for file in ROOT.glob(pattern):
                self.assertEqual(json.loads(file.read_text())["version"], version, file)
        guide = ROOT / f"docs/releases/v{version}.md"
        self.assertIn(f"hyperbot-headless-v{version}-linux-x64.tar.gz", guide.read_text())
        self.assertIn(f"hyperbot-sdk-{version}.tgz", (ROOT / "examples/trusted-host/README.md").read_text())

    def test_package_map_covers_the_workspace(self):
        architecture = (ROOT / "docs/architecture.md").read_text()
        for file in ROOT.glob("packages/*/package.json"):
            self.assertIn(f"(../packages/{file.parent.name})", architecture, file)

    def test_local_document_links_resolve(self):
        for file in [ROOT / "README.md", *ROOT.glob("docs/**/*.md"), ROOT / "examples/trusted-host/README.md"]:
            for link in re.findall(r"\[[^\]]*\]\(([^ )]+)\)", file.read_text()):
                path = link.partition("#")[0].partition("?")[0]
                if path and not re.match(r"^\w+:", path):
                    self.assertTrue((file.parent / path).exists(), f"{file.relative_to(ROOT)} links to {link}")


if __name__ == "__main__":
    unittest.main()
