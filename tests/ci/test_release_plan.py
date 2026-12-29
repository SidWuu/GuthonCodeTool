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
