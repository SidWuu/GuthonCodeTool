"""Check the shipped Skill example through the workspace CLI."""

import json
import re
from pathlib import Path
import shutil
import subprocess
import sys
import tempfile
import unittest
import zipfile

class DatabaseQueryVerifySkillTest(unittest.TestCase):
    def test_packaged_plan_validates_from_shared_development_root(self):
        repo = Path(__file__).resolve().parents[2]
        name = "guthon-database-query-verify"
        home = Path(self.enterContext(tempfile.TemporaryDirectory())).resolve()
        workspace_root = home / "var"
        workspace_root.mkdir()
        command = [sys.executable, "-B", str(repo / "scripts/guthon_tool.py")]
        setup = subprocess.run([*command, "setup", "--home", str(home), "--no-team-sync"],
                               cwd=workspace_root, capture_output=True, text=True)
        self.assertEqual(setup.returncode, 0, setup.stderr)

        archive = shutil.make_archive(str(home / name), "zip", root_dir=repo / "skills", base_dir=name)
        with zipfile.ZipFile(archive) as bundle:
            self.assertIn(f"{name}/SKILL.md", bundle.namelist())
            self.assertIn(f"{name}/references/dbx.md", bundle.namelist())
            self.assertIn(f"{name}/agents/openai.yaml", bundle.namelist())
            for member in bundle.namelist():
                if not member.endswith(".md"):
                    continue
                text = bundle.read(member).decode("utf-8")
                for link in re.findall(r"\]\(([^)]+)\)", text):
                    if "://" not in link:
                        resolved = (home / member).parent.joinpath(link.split("#")[0]).resolve()
                        self.assertTrue(resolved.is_relative_to(home / name))
                        self.assertIn(resolved.relative_to(home).as_posix(), bundle.namelist())
            sample = home / "sample-plan.json"
            sample.write_bytes(bundle.read(f"{name}/assets/database-test-plan.example.json"))

        checked = subprocess.run(
            [*command, "database-test-artifacts", "--home", str(home), "--", "validate-plan", str(sample)],
            cwd=workspace_root, capture_output=True, text=True,
        )
        self.assertEqual(checked.returncode, 0, checked.stdout + checked.stderr)
        self.assertTrue(json.loads(checked.stdout)["planDigest"])
