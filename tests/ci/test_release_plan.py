import runpy
import unittest
from pathlib import Path


class ReleasePlanTests(unittest.TestCase):
    def test_local_server_and_browser_are_separate_attachments(self):
        classify = runpy.run_path(str(Path(__file__).resolve().parents[2] / ".github/scripts/release_plan.py"))["classify"]
        server = "plugins/GuthonBridge/bridge/server.js"
        browser = "plugins/GuthonBridge/extension/background.js"
        self.assertEqual(classify([server]), ("components", {"nexus"}))
        self.assertEqual(classify([browser]), ("components", {"bridge"}))
        self.assertEqual(classify([server, browser]), ("components", {"bridge", "nexus"}))
        self.assertEqual(classify([server, "VERSION"])[0], "full")
        self.assertEqual(classify([server.replace(".js", ".test.js"), ".github/scripts/release_plan.py"]), ("none", set()))

    def test_reused_archive_must_match_all_shipped_sources(self):
        from tempfile import TemporaryDirectory
        from zipfile import ZipFile

        check = runpy.run_path(str(Path(__file__).resolve().parents[2] / ".github/scripts/reuse_plugins.py"))["check_archive"]
        with TemporaryDirectory() as folder:
            source = Path(folder) / "extension"
            source.mkdir()
            archive = source.parent / "chrome.zip"
            with ZipFile(archive, "w") as zipped:
                zipped.writestr("extension/main.js", b"original")
            (source / "main.js").write_bytes(b"original")
            (source / "main.test.js").write_bytes(b"not shipped")
            check(archive, source)
            (source / "main.js").write_bytes(b"changed")
            with self.assertRaisesRegex(SystemExit, "main.js changed"):
                check(archive, source)
            (source / "extra.js").touch()
            with self.assertRaisesRegex(SystemExit, "file list changed"):
                check(archive, source)

    def test_release_tests_embedded_bridge_and_checks_all_generated_files(self):
        root = Path(__file__).resolve().parents[2]
        workflow = (root / ".github/workflows/release.yml").read_text(encoding="utf-8")
        plugins = workflow.split("  build-plugins:", 1)[1]
        bridge = plugins.split("      - name: Test Bridge\n", 1)[1].split("      - ", 1)[0]
        self.assertIn("needs.plan.outputs.bridge == 'true' || needs.plan.outputs.nexus == 'true'", bridge)
        self.assertIn("run: npm test", bridge)
        self.assertIn("git diff --exit-code -- bridge data/tool-command-metadata.json", plugins)

    def test_release_is_main_only_for_dispatch_and_automatic_runs(self):
        import os
        from tempfile import TemporaryDirectory
        from unittest.mock import patch

        root = Path(__file__).resolve().parents[2]
        script = runpy.run_path(str(root / ".github/scripts/release_plan.py"))
        workflow = (root / ".github/workflows/release.yml").read_text(encoding="utf-8")
        plan = workflow.split("  plan:", 1)[1].split("runs-on:", 1)[0]
        self.assertIn("github.ref == 'refs/heads/main' &&", plan)
        self.assertIn("github.event_name == 'workflow_dispatch'", plan)
        self.assertIn("contains(github.event.head_commit.message, '[build]')", plan)
        with TemporaryDirectory() as folder, patch.dict(os.environ, {
                "GITHUB_OUTPUT": str(Path(folder) / "out"), "GITHUB_REPOSITORY": "fixture/local"}):
            for mode in ("auto", "full"):
                with patch.dict(os.environ, {"RELEASE_MODE": mode}):
                    for ref in ("", "refs/heads/pre", "refs/tags/main", "refs/heads/main-backup", "refs/pull/12/merge"):
                        with self.subTest(mode=mode, ref=ref), patch.dict(os.environ, {"GITHUB_REF": ref}), \
                                patch("subprocess.check_output") as command:
                            with self.assertRaisesRegex(SystemExit, "main"):
                                script["main"]()
                            command.assert_not_called()
                    with patch.dict(os.environ, {"GITHUB_REF": "refs/heads/main"}), \
                            patch("subprocess.check_output", side_effect=["a"*40, "null"]) as command:
                        script["main"]()
                        self.assertEqual(command.call_count, 2)
                        self.assertIn("mode=full", Path(os.environ["GITHUB_OUTPUT"]).read_text(encoding="utf-8"))
