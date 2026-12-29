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
