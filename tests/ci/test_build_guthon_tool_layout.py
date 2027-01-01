"""Validate the PyInstaller invocation and both delivered launcher layouts."""

import json
from pathlib import Path
import runpy
import subprocess
import tempfile
import unittest
import zipfile
from unittest.mock import patch

import yaml

import build_guthon_tool
import build_script_tool
import check_release_smoke
from check_release_smoke import resolve_entry
from check_toolhost import check_build


class PackagingLayoutTest(unittest.TestCase):
    def test_macos_release_checks_the_actual_unpacked_application_and_preserves_windows(self):
        workflow = build_guthon_tool.ROOT / ".github/workflows/release.yml"
        steps = yaml.safe_load(workflow.read_text(encoding="utf-8"))["jobs"]["build-app"]["steps"]
        prepare, = [s for s in steps if "macos_runtime.py prepare" in s.get("run", "")]
        package, = [s for s in steps if "macos_runtime.py verify" in s.get("run", "")]
        install = next(s for s in steps if "pip install" in s.get("run", ""))
        self.assertEqual(prepare["if"], "runner.os == 'macOS'")
        self.assertLess(steps.index(prepare), steps.index(install))
        self.assertEqual(package["if"], "runner.os == 'macOS'")
        run = package["run"]
        self.assertLess(run.index("ditto -x"), run.index('macos_runtime.py verify "$executable"'))
        self.assertIn('check_release_smoke.py --entry "$executable"', run)
        self.assertIn('check_toolhost.py --reference-pyz GuthonCodeTool-python.pyz "$executable"', run)
        self.assertIn('executable="$smoke_dir/GuthonCodeTool"', run)

    def test_macos_release_rejects_newer_minimum_system_and_nonportable_libraries(self):
        path = build_guthon_tool.ROOT / ".github/scripts/macos_runtime.py"
        check = runpy.run_path(str(path))["check_load_commands"]
        good = "cmd LC_BUILD_VERSION\n    minos 11.0\n    sdk 26.0\n  name @rpath/libssl.3.dylib (offset 24)\n"
        check("example", good + "     tool 3\n  version 1267.0\ncmd LC_SOURCE_VERSION\n  version 20.0\n")
        check("example", "cmd LC_VERSION_MIN_MACOSX\n  cmdsize 16\n  version 11.0\n  sdk 15.0")
        for invalid in ("", "sdk 11.0", "cmd LC_SOURCE_VERSION\nversion 1.0",
                        good.replace("11.0", "15.0"), good.replace("11.0", "11.1"),
                        good.replace("@rpath", "/opt/homebrew/lib"), good.replace("@rpath", "/private/tmp")):
            with self.subTest(invalid=invalid), self.assertRaisesRegex(RuntimeError, "example"):
                check("example", invalid)

    def test_guard_resolution_uses_the_installed_entry_with_the_production_timeout(self):
        entry = ["python", "release.pyz"]
        with tempfile.TemporaryDirectory() as home:
            root = str(Path(home).resolve())
            workspace = {"workspaceKey": "smoke", "sourceMode": "api", "root": root, "codeBuddyGuardInput": True}
            with patch.object(check_release_smoke.subprocess, "run") as execute:
                execute.return_value = subprocess.CompletedProcess([], 0, json.dumps({"ok": True, **workspace}))
                check_release_smoke.check_guard_resolution(entry, home, workspace)
                self.assertEqual([json.loads(c.kwargs["input"]) for c in execute.call_args_list],
                                 [{"workspace_key": "smoke"}, {"path": root}])
                for call in execute.call_args_list:
                    self.assertEqual(call.args[0], [*entry, "workspace-resolve", "--home", home, "--stdin"])
                    self.assertEqual(call.kwargs["timeout"], 15)

                for wrong in ({"ok": False}, {"workspaceKey": "other"}, {"root": root + "-other"},
                              {"sourceMode": "svn"}, {"codeBuddyGuardInput": False}, {"codeBuddyGuardInput": 1}):
                    execute.return_value = subprocess.CompletedProcess([], 0, json.dumps({"ok": True, **workspace, **wrong}))
                    with self.subTest(wrong=wrong), self.assertRaisesRegex(RuntimeError, "workspace-resolve"):
                        check_release_smoke.check_guard_resolution(entry, home, workspace)
                execute.side_effect = subprocess.TimeoutExpired(entry, 15)
                with self.assertRaisesRegex(RuntimeError, "workspace-resolve.*15"):
                    check_release_smoke.check_guard_resolution(entry, home, workspace)

    def test_zipapp_includes_doctor_data_and_attribution_without_a_second_nexus_catalog(self):
        nexus = "plugins/GuthonNexus/gushen-vscode-completion"
        with tempfile.TemporaryDirectory() as tmp:
            archive = build_script_tool.build(Path(tmp) / "script.pyz")
            with zipfile.ZipFile(archive) as package:
                for name in ("data/index.json", "data/manual.json", "resources/official-language-support/LICENSE.txt"):
                    member = f"{nexus}/{name}"
                    self.assertEqual(package.read(member), (build_script_tool.ROOT / member).read_bytes())
                self.assertNotIn(f"{nexus}/data/official-api.json", package.namelist())

    def test_native_toolhost_must_match_its_version_command_and_reference_package(self):
        identity = {"version": "0.5.0", "buildId": "sha256:" + "b" * 64}
        with tempfile.TemporaryDirectory() as tmp:
            archive = Path(tmp) / "reference.pyz"
            with zipfile.ZipFile(archive, "w") as package:
                package.writestr("VERSION", "0.5.0\n")
                package.writestr("BUILD_INFO.json", json.dumps(identity))
            check_build(identity, identity, archive)
            for wrong in ({"version": "0.4.26"}, {"buildId": "sha256:" + "a" * 64}):
                other = {**identity, **wrong}
                with self.subTest(wrong=wrong):
                    with self.assertRaisesRegex(RuntimeError, "handshake"):
                        check_build(identity, other, archive)
                    with self.assertRaisesRegex(RuntimeError, "builds differ"):
                        check_build(other, other, archive)
            unavailable = {**identity, "buildId": "unavailable"}
            with self.assertRaisesRegex(RuntimeError, "handshake"):
                check_build(unavailable, unavailable)

    def test_builder_selects_the_platform_package_and_keeps_build_identity(self):
        for platform, layout in (("win32", "--onedir"), ("darwin", "--onefile")):
            with self.subTest(platform=platform), tempfile.TemporaryDirectory() as temporary:
                root = Path(temporary).resolve()
                with (patch.dict("os.environ", {"GUTHON_BUILD_OUTPUT_ROOT": str(root)}),
                      patch.object(build_guthon_tool.sys, "platform", platform),
                      patch.object(build_guthon_tool, "find_spec", return_value=object()),
                      patch.object(build_guthon_tool.subprocess, "run") as package):
                    self.assertEqual(0, build_guthon_tool.main())
                invocation = package.call_args.args[0]
                self.assertEqual([option for option in invocation if option in ("--onefile", "--onedir")], [layout])
                self.assertEqual(str(root / "dist"), invocation[invocation.index("--distpath") + 1])
                self.assertIn(str(root / "BUILD_INFO.json"), "\n".join(invocation))
                data = {Path(invocation[i + 1].rsplit(build_guthon_tool.SEP, 1)[0]).name
                        for i, arg in enumerate(invocation) if arg == "--add-data"}
                self.assertTrue({"index.json", "manual.json", "official-language-support"} <= data)
                self.assertNotIn("official-api.json", data)
                excluded = [invocation[i + 1] for i, arg in enumerate(invocation) if arg == "--exclude-module"]
                self.assertEqual(excluded, ["pydoc_data.topics"])
                identity = json.loads((root / "BUILD_INFO.json").read_text(encoding="utf-8"))
                self.assertRegex(identity["buildId"], r"^sha256:[a-f0-9]{64}$")

    def test_smoke_accepts_a_current_launcher_and_a_previous_macos_archive(self):
        with tempfile.TemporaryDirectory() as temporary:
            root = Path(temporary)
            executable = root / "GuthonCodeTool.exe"
            executable.touch()
            self.assertEqual(executable, resolve_entry(executable))
            bundle = root / "previous-macos"
            bundle.mkdir()
            previous = bundle / "GuthonCodeTool"
            previous.touch()
            self.assertEqual(previous, resolve_entry(bundle))

    def test_backend_identity_is_portable_across_line_endings_and_input_order(self):
        from common.build_info import source_build_info
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            files = {"scripts/b.py": b"first = 1\n", "scripts/A.py": b"second = 2\n",
                     "config/example/test.yaml": b"enabled: true\n", "VERSION": b"0.5.0\n"}
            for name, content in files.items():
                file = root / name
                file.parent.mkdir(exist_ok=True, parents=True)
                file.write_bytes(content)
            expected = source_build_info(root)
            self.assertEqual(expected["inputCount"], 3)
            for name, content in reversed(list(files.items())):
                (root / name).write_bytes(content.replace(b"\n", b"\r\n"))
            self.assertEqual(source_build_info(root), expected)
            (root / "scripts/b.py").write_bytes(b"first = 3\r\n")
            self.assertNotEqual(source_build_info(root)["buildId"], expected["buildId"])
