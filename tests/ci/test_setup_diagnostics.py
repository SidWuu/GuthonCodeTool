"""Workspace setup diagnostics over the CLI and the ToolHost protocol."""

import json
from pathlib import Path
import subprocess
import sys
import tempfile
import unittest
from unittest.mock import patch

from common import config_store, setup_progress, team_governance, workspace_layout
from common.command_errors import CommandError


CLI = Path(__file__).resolve().parents[2] / "scripts" / "guthon_tool.py"


class SetupDiagnosticsTest(unittest.TestCase):
    def setUp(self):
        temporary = tempfile.TemporaryDirectory()
        self.addCleanup(temporary.cleanup)
        self.home = Path(temporary.name).resolve() / "local data"

    def toolhost_setup(self):
        request = {"id": "setup-test", "command": "setup", "requestKind": "write",
                   "args": ["--no-team-sync", "--workspace-directory", "development"]}
        process = subprocess.run(
            [sys.executable, str(CLI), "serve", "--stdio", "--home", str(self.home)],
            input=json.dumps(request) + "\n", capture_output=True, encoding="utf-8", timeout=25, check=True,
        )
        return [json.loads(line) for line in process.stdout.splitlines()]

    def test_setup_reports_ordered_steps_and_persists_config_after_git_validation(self):
        ready, *progress, completed = self.toolhost_setup()
        self.assertEqual(ready["type"], "ready")
        self.assertTrue(all(frame["type"] == "progress" and frame["id"] == "setup-test" for frame in progress))
        self.assertEqual([frame["setupPhase"] for frame in progress], [
            "核对数据目录与配置", "获取本地配置锁", "读取初始化配置模板", "核对开发目录",
            "创建本地 Git 仓库", "核对本地 Git 根", "准备开发目录与 Git 忽略规则", "写入本地工作空间配置",
        ])
        self.assertTrue(completed["ok"])
        self.assertEqual(config_store.info(self.home)["workspaceRoot"], str(self.home / "development"))

    def test_empty_git_directory_gets_a_specific_error_and_is_preserved(self):
        git_directory = self.home / "development/.git"
        git_directory.mkdir(parents=True)
        *records, result = self.toolhost_setup()
        self.assertFalse(result["ok"])
        self.assertEqual(result["error"]["code"], "SETUP_GIT_DIRECTORY_EMPTY")
        self.assertIn(str(git_directory), result["error"]["message"])
        self.assertEqual(records[-1]["setupPhase"], "核对开发目录")
        self.assertEqual(list(git_directory.iterdir()), [])
        self.assertFalse(config_store.info(self.home)["initialized"])

    def test_git_timeout_returns_the_phase_without_starting_team_sync(self):
        phases = []
        with setup_progress.output_to(phases.append), patch.object(
            workspace_layout.subprocess, "run",
            side_effect=subprocess.TimeoutExpired(["git", "init"], 15),
        ) as git:
            with self.assertRaises(CommandError) as failure:
                config_store.initialize(self.home, team_source=str(self.home / "team"))
        self.assertEqual(failure.exception.error_code, "SETUP_STAGE_TIMEOUT")
        self.assertIn("创建本地 Git 仓库超过 15 秒", str(failure.exception))
        self.assertEqual(phases[-1], "创建本地 Git 仓库")
        self.assertEqual(git.call_args.kwargs["timeout"], 15)
        self.assertFalse(config_store.info(self.home)["initialized"])

    def test_config_occupied_by_file_fails_before_git_or_configuration_write(self):
        self.home.mkdir()
        occupied = self.home / "config"
        occupied.write_text("keep", encoding="utf-8")
        *records, result = self.toolhost_setup()
        self.assertEqual(result["error"]["code"], "SETUP_DIRECTORY_INVALID")
        self.assertEqual(records[-1]["setupPhase"], "核对数据目录与配置")
        self.assertEqual(occupied.read_text(encoding="utf-8"), "keep")
        self.assertFalse((self.home / "development").exists())

    def test_team_clone_timeout_reports_team_phase_separately_from_local_git(self):
        team = self.home.parent / "team"
        team.mkdir()
        phases = []
        original_run = subprocess.run

        def run(command, **options):
            if command[:2] == ["git", "clone"]:
                raise subprocess.TimeoutExpired(command, options["timeout"])
            return original_run(command, **options)

        with setup_progress.output_to(phases.append), patch.object(team_governance.subprocess, "run", side_effect=run):
            with self.assertRaises(CommandError) as failure:
                config_store.initialize(self.home, team_source=str(team))
        self.assertEqual(failure.exception.error_code, "SETUP_STAGE_TIMEOUT")
        self.assertIn("克隆 guthon-team 的 main · 等待超过 40 秒", str(failure.exception))
        self.assertEqual(phases[-2:], ["检查团队规则运行环境", "克隆 guthon-team 的 main"])
        self.assertTrue((self.home / "var/.git/HEAD").is_file())
        self.assertFalse(config_store.info(self.home)["initialized"])
