import subprocess
import sys
import unittest
from pathlib import Path


class CliImportTests(unittest.TestCase):
    def test_local_procedure_review_does_not_load_page_editor_or_remote_transport(self):
        scripts = Path(__file__).resolve().parents[2] / "scripts"
        result = subprocess.run([sys.executable, "-c", """
import sys
before = set(sys.modules)
from providers.api import cli, source_diff
from providers.api.content import validate_candidate
from providers.api.store import merge_incoming

metadata = {"sourceType": "procedure"}
validate_candidate("f.gss", metadata, "a", "b")
if merge_incoming("f.gss", "a", "b", "a", metadata, metadata) != "b":
    raise RuntimeError("failed local merge")
unused = {"providers.api.page_source", "providers.api.download", "common.page_editor",
          "common.page_comparison", "http.cookiejar", "urllib.request"}
loaded = unused.intersection(set(sys.modules) - before)
if loaded:
    raise RuntimeError(f"local review loaded unrelated dependencies: {sorted(loaded)}")
"""], cwd=scripts, text=True, capture_output=True)
        self.assertEqual(result.returncode, 0, result.stderr)

    def test_api_transport_only_loads_when_api_help_is_requested(self):
        scripts = Path(__file__).resolve().parents[2] / "scripts"
        result = subprocess.run([sys.executable, "-c", """
import sys
import guthon_tool as tool

tool.COMMAND_PARSER_BUILDERS['workspace-resolve']()
if 'providers.api.cli' in sys.modules or 'providers.api.exports' in sys.modules:
    raise RuntimeError('workspace resolution loaded API command handlers')
for command in ('api', 'export-schema', 'export-view', 'export-system-script'):
    print(tool.COMMAND_PARSER_BUILDERS[command]().format_help())
"""], cwd=scripts, text=True, capture_output=True)
        self.assertEqual(result.returncode, 0, result.stderr)
        self.assertIn("upload", result.stdout)
        for kind in ("table", "view", "system-script"):
            self.assertIn(kind, result.stdout)
