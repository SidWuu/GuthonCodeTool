"""Check the shipped Skill example through the workspace CLI."""

import json
from pathlib import Path
import subprocess
import sys
import tempfile
import unittest
import zipfile

from build_installer_components import archive_directory


class DatabaseQueryVerifySkillTest(unittest.TestCase):
    def test_packaged_plan_validates_from_shared_development_root(self):
        repo = Path(__file__).resolve().parents[2]
        name = "guthon-database-query-verify"
        home = Path(self.enterContext(tempfile.TemporaryDirectory()))
        workspace_root = home / "var"
        workspace_root.mkdir()
        command = [sys.executable, "-B", str(repo / "scripts/guthon_tool.py")]
        setup = subprocess.run([*command, "setup", "--home", str(home), "--no-team-sync"],
                               cwd=workspace_root, capture_output=True, text=True)
        self.assertEqual(setup.returncode, 0, setup.stderr)

        archive = home / f"{name}.zip"
        archive_directory(repo / "skills" / name, archive, name)
        with zipfile.ZipFile(archive) as bundle:
            self.assertIn(f"{name}/SKILL.md", bundle.namelist())
            sample = home / "sample-plan.json"
            sample.write_bytes(bundle.read(f"{name}/assets/database-test-plan.example.json"))

        checked = subprocess.run(
            [*command, "database-test-artifacts", "--home", str(home), "--", "validate-plan", str(sample)],
            cwd=workspace_root, capture_output=True, text=True,
        )
        self.assertEqual(checked.returncode, 0, checked.stdout + checked.stderr)
        self.assertTrue(json.loads(checked.stdout)["planDigest"])
