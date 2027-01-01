"""Offline regressions through the production workspace and source entry points."""

from contextlib import closing, contextmanager, nullcontext, redirect_stderr, redirect_stdout
from copy import deepcopy
from io import StringIO
import json
from pathlib import Path
import sqlite3
import subprocess
import sys
import tempfile
from types import SimpleNamespace
import unittest
from unittest.mock import patch

import build_script_tool
import guthon_tool
from common import config_store, database_source_exports, gusen_hub, legacy_source
from common.database_exports._export_common import bill_type_output_dir, legacy_bill_type_dir
from common.database_exports import export_bill_type_sql as exporter
from common.inheritance import SOURCE_CATALOG_VERSION
from common.runtime_paths import runtime_home_context
from common.workspace_selection import select_workspace
from providers.api import module_parameter_upload, native_page, page_source, sync as api_sync
from providers.api.client import ApiError
from providers.api.download import SourceFile
from providers.api.store import ApiStore, digest
from providers.database import export_table_schema_sql
from providers.svn.nexus import index_queries, scm


class WorkspaceCase(unittest.TestCase):
    def setUp(self):
        self.home = Path(self.enterContext(tempfile.TemporaryDirectory(prefix="guthon-ci-"))).resolve()
        self.enterContext(runtime_home_context(self.home))
        self.tool("setup", args=["--no-team-sync"])

    def tool(self, command, *, key=None, args=(), payload=None, json_output=True):
        argv = [command, "--home", str(self.home)]
        if key:
            argv.extend(["--workspace", key])
        if args:
            argv.extend(["--", *args])
        if command == "api" and payload is not None:
            argv.append("--stdin")
        stdout, stderr = StringIO(), StringIO()
        with redirect_stdout(stdout), redirect_stderr(stderr), patch.object(sys, "stdin", StringIO(json.dumps(payload))):
            result = guthon_tool.main(argv)
        self.assertEqual(result, 0, stderr.getvalue())
        return json.loads(stdout.getvalue()) if json_output else stdout.getvalue()

    def register(self, mode):
        key = "fixture-" + mode
        self.tool("workspace-create", payload={"id": key, "name": "验收 " + mode, "sourceMode": mode})
        return gusen_hub.resolve_workspace(gusen_hub.load_config(), key)


class LegacyDatabaseWorkspaceCase(WorkspaceCase):
    """Keep the historical two-directory contracts on explicitly isolated fixtures."""

    def setUp(self):
        super().setUp()
        from common import workspace_registry

        resolve = workspace_registry.resolve_sources

        def legacy_sources(*args, **kwargs):
            sources = resolve(*args, **kwargs)
            if sources.pop("databaseCheckout", False):
                old_source = args[1] / "source"
                readonly, workcopy = old_source / "readonly", old_source / "workcopy"
                sources.update(providerSourceRoot=readonly, checkoutPath=None, sourceDir=old_source,
                               readonlyDir=readonly, workcopyDir=workcopy,
                               sourceRoots=[{"role": "readonly", "path": readonly},
                                            {"role": "workcopy", "path": workcopy}])
            return sources

        self.enterContext(patch.object(workspace_registry, "resolve_sources", legacy_sources))


class WorkspaceRegistrationTest(WorkspaceCase):
    def test_setup_and_project_registration_keep_custom_gitignore_rules(self):
        target = self.home / "var/.gitignore"
        original = target.read_bytes().replace(b"\n", b"\r\n")
        original = original.replace(
            b"# END Guthon workspace runtime",
            b"/local-cache/\r\n# END Guthon workspace runtime",
        )
        original = b"\xef\xbb\xbf" + original + b"/local-notes/"

        for operation in ("setup", "workspace-create"):
            with self.subTest(operation=operation):
                target.write_bytes(original)
                before = target.stat().st_mtime_ns
                if operation == "setup":
                    self.tool("setup", args=["--no-team-sync"])
                else:
                    self.register("api")
                self.assertEqual(target.read_bytes(), original)
                self.assertEqual(target.stat().st_mtime_ns, before)

    def test_setup_adds_new_ignore_defaults_before_existing_exceptions(self):
        target = self.home / "var/.gitignore"
        current = target.read_bytes().replace(b"\n", b"\r\n")
        added_defaults = b"/workspace/**/checkout/\r\n/workspace/**/readonly/\r\n/workspace/**/database/\r\n"
        begin = b"# BEGIN Guthon workspace runtime\r\n"
        original = b"/local-notes/\r\n" + current.replace(added_defaults, b"")
        original = original.replace(begin, begin + b"/local-cache/\r\n!/workspace/tracked/checkout/\r\n")
        target.write_bytes(original)

        self.tool("setup", args=["--no-team-sync"])
        self.assertEqual(target.read_bytes(), original.replace(begin, begin + added_defaults))
        for relative, expected in (("workspace/other/checkout/fixture.js", 0),
                                   ("workspace/tracked/checkout/fixture.js", 1)):
            result = subprocess.run(["git", "-C", str(target.parent), "check-ignore", "-q", "--", relative])
            self.assertEqual(result.returncode, expected)

    def test_setup_appends_missing_ignore_block_to_custom_file(self):
        target = self.home / "var/.gitignore"
        default_block = target.read_bytes().replace(b"\n", b"\r\n")
        original = b"# BEGIN Guthon workspace runtime is generated by setup\r\n/local-cache/"
        target.write_bytes(original)

        self.tool("setup", args=["--no-team-sync"])
        self.assertEqual(target.read_bytes(), original + b"\r\n" + default_block)

    def test_register_existing_project_with_docs_in_each_source_mode(self):
        for mode, initialized in (("api", "checkout"), ("svn", "context"), ("database", "checkout")):
            with self.subTest(mode=mode):
                name = "已有文档 " + mode
                root = self.home / "var" / "workspace" / name
                notes = root / "docs" / "需求" / "说明.md"
                notes.parent.mkdir(parents=True)
                content = "原有项目文档\r\n".encode("utf-8")
                notes.write_bytes(content)
                modified = notes.stat().st_mtime_ns
                (root / "runtime" / "logs").mkdir(parents=True)

                definition = {"name": name, "sourceMode": mode}
                result = self.tool("workspace-create", payload=definition)
                self.assertEqual(result["workspace"]["root"], str(root))
                self.assertEqual(result["workspace"]["sourceMode"], mode)
                self.assertTrue((root / initialized).is_dir())
                self.assertEqual(notes.read_bytes(), content)
                self.assertEqual(notes.stat().st_mtime_ns, modified)
                with self.assertRaisesRegex(SystemExit, "工作区目录已经注册"):
                    self.tool("workspace-create", payload=definition)

        listed = self.tool("workspaces")
        self.assertEqual({item["sourceMode"] for item in listed["workspaces"]}, {"api", "svn", "database"})
        self.assertEqual(listed["configErrors"], [])

    def test_registration_rejects_conflicts_before_initialization(self):
        config_path = self.home / "config" / "guthon.json"
        before = config_path.read_bytes()
        conflicts = ("docs", "checkout/local.gss", "context/index.db", "runtime/logs",
                     "source/readonly/local.gss", "database/local.sql")
        for index, relative in enumerate(conflicts):
            with self.subTest(relative=relative):
                name = "路径冲突 " + str(index)
                root = self.home / "var" / "workspace" / name
                conflict = root / relative
                conflict.parent.mkdir(parents=True)
                conflict.write_bytes(b"existing content")
                with self.assertRaises(SystemExit) as error:
                    self.tool("workspace-create", payload={"name": name, "sourceMode": "api"})
                self.assertEqual(error.exception.error_code, "WORKSPACE_CREATE_PATH_CONFLICT")
                self.assertEqual(config_path.read_bytes(), before)
                self.assertEqual(conflict.read_bytes(), b"existing content")
                self.assertEqual(set(root.iterdir()), {root / Path(relative).parts[0]})

    def test_registration_rejects_linked_project_and_managed_paths(self):
        shared = self.home / "shared"
        shared.mkdir()
        for index, relative in enumerate((".", "docs", "checkout", "runtime/logs")):
            with self.subTest(relative=relative):
                name = "链接冲突 " + str(index)
                link = self.home / "var" / "workspace" / name / relative
                link.parent.mkdir(parents=True, exist_ok=True)
                try:
                    link.symlink_to(shared, target_is_directory=True)
                except PermissionError:
                    self.skipTest("directory symlink creation not permitted")
                with self.assertRaisesRegex((SystemExit, ValueError), "实际目录|真实目录|路径冲突"):
                    self.tool("workspace-create", payload={"name": name, "sourceMode": "api"})
                self.assertTrue(link.is_symlink())
        self.assertEqual(list(shared.iterdir()), [])
        self.assertEqual(self.tool("workspaces")["workspaces"], [])


class DatabaseAddressTest(WorkspaceCase):
    def test_bound_project_address_change(self):
        workspace = self.register("database")
        key = workspace["workspaceKey"]
        def request(action, **fields):
            return self.tool("workspace-source-settings", key=key, payload={"action": action, **fields})

        old = dict(type="mysql", host="office", port=3306, database="master", username="reader", password="fixture")
        save = self.enterContext(patch("common.database_readonly.set_password"))
        request("save", revision=request("show")["revision"], sourceMode="database", connection=old)
        doc = config_store.read(self.home)
        mappings = {"trade": {"system_id": "S", "data_source_id": "D"}}
        doc["workspaces"][key]["systems"] = {"include": {"mappings": mappings}}
        config_store.write(self.home, doc)
        local = workspace["checkoutPath"] / "local.txt"
        local.parent.mkdir(parents=True, exist_ok=True)
        local.write_text("edit")
        args = dict(revision=request("show")["revision"], sourceMode="database")
        from common.database_source_publish import check_recovery
        import hashlib
        binding = gusen_hub.resolve_workspace(gusen_hub.load_config(), key)["workspaceBinding"]
        operation = "a" * 64
        directory = workspace["spaceRoot"] / "nexus/bridge/database-publication"
        directory.mkdir(parents=True, exist_ok=True)
        filename = hashlib.sha256(f"{key}\n{operation}".encode()).hexdigest() + ".json.mirror"
        identity = {"workspaceBinding": binding, "source_id": "fn"}
        (directory / filename).write_text(json.dumps({"operationId": operation, "workspaceKey": key,
            "databaseIdentity": identity, "state":"MIRROR_PENDING", "platformVersion":"v2"}))
        new = dict(old, host="travel", port=13306)
        read = self.enterContext(patch.object(legacy_source, "read_database_systems"))
        row = dict(SYSTEM_ID="S", DATA_SOURCE_ID="D", SYSTEM_ALIAS_ID="trade", SYSTEM_NAME="Trade")
        save.reset_mock()
        with self.assertRaisesRegex(SystemExit, "仅修改"):
            request("save", connection=dict(new, database="other"), **args)
        for rows in ([], [dict(row, DATA_SOURCE_ID="other")], [dict(row, SYSTEM_ID="other")]):
            read.return_value = rows
            with self.assertRaisesRegex(SystemExit, "不一致"):
                request("save", connection=new, **args)
        read.side_effect = OSError()
        with self.assertRaisesRegex(SystemExit, "无法核对"):
            request("save", connection=new, **args)
        self.assertEqual(doc, config_store.read(self.home))
        save.assert_not_called()
        read.side_effect = None
        read.return_value = [row]
        request("save", connection=new, **args)
        config = gusen_hub.load_config()
        changed = gusen_hub.resolve_workspace(config, key)
        check_recovery(config, changed, operation, binding, identity, "v2")
        request("publication-recovery", operationId=operation, binding=binding)
        for op, value, version in [(operation, identity, "v3"), ("b"*64, identity, "v2"),
                                   (operation, dict(identity, source_id="other"), "v2")]:
            with self.assertRaises(ValueError):
                check_recovery(config, changed, op, binding, value, version)
        with self.assertRaises(ValueError):
            check_recovery(config, dict(changed, workspaceBinding=binding), operation, binding)
        self.assertEqual(new, read.call_args.args[0]["datasource"])
        self.assertEqual({k: v for k, v in new.items() if k != "password"}, request("show")["connection"])
        self.assertEqual(local.read_text(), "edit")
        self.assertEqual(request("show")["systemAliases"], ["trade"])
        save.assert_called_once()


class SourceUploadSettingsTest(WorkspaceCase):
    def settings(self, workspace, **payload):
        return self.tool("workspace-source-settings", key=workspace["workspaceKey"],
                         payload=payload or {"action": "upload-show"})

    def test_database_activation_registers_exact_origin_and_only_changes_one_project(self):
        first = self.register("database")
        other = self.tool("workspace-create", payload={"id": "another-database", "name": "另一个项目",
                                                      "sourceMode": "database"})["workspace"]
        current = self.settings(first)
        self.assertFalse(current["sourceUpload"]["enabled"])
        self.assertEqual([], current["pageOrigins"])
        enable = {"action": "upload-save", "revision": current["revision"], "enabled": True}
        for invalid in ("https://example.test/path", "https://user@example.test", "https://example.test/"):
            with self.assertRaisesRegex(ValueError, "精确"):
                self.settings(first, **enable, origin=invalid)
        origin = "https://example.test:8443"
        saved = self.settings(first, **enable, origin=origin)
        self.assertEqual({"enabled": True, "origin": origin}, saved["sourceUpload"])
        self.assertEqual([origin], saved["pageOrigins"])
        self.assertFalse(self.settings(other)["sourceUpload"]["enabled"])
        with self.assertRaisesRegex(SystemExit, "已变化"):
            self.settings(first, **enable, origin=origin)
        with self.assertRaisesRegex(ValueError, "已登记"):
            self.settings(first, **{**enable, "revision": saved["revision"]}, origin="https://elsewhere.test")
        route = self.tool("route", payload={"workspaceKey": first["workspaceKey"], "pageOrigin": origin})
        self.assertEqual(saved["sourceUpload"], route["workspace"]["sourceUpload"])
        self.assertFalse(self.tool("route", payload={"workspaceKey": other["workspaceKey"], "pageOrigin": origin})["ok"])

    def test_api_and_svn_disable_at_the_actual_upload_entry_points(self):
        for mode in ("api", "svn"):
            with self.subTest(mode=mode):
                workspace = self.register(mode)
                current = self.settings(workspace)
                self.assertTrue(current["sourceUpload"]["enabled"])
                saved = self.settings(workspace, action="upload-save", revision=current["revision"], enabled=False)
                resolved = gusen_hub.resolve_workspace(gusen_hub.load_config(), workspace["workspaceKey"])
                self.assertEqual(saved["sourceUpload"], resolved["sourceUpload"])
                if mode == "api":
                    for upload in (api_sync.upload, module_parameter_upload.upload):
                        with self.assertRaisesRegex(SystemExit, "已关闭源码上传") as error:
                            upload(resolved, object(), {"confirm": True})
                        self.assertEqual("SOURCE_UPLOAD_DISABLED", error.exception.error_code)
                else:
                    with self.assertRaisesRegex(SystemExit, "已关闭源码上传"):
                        scm.platform_save(resolved, session_id="confirmed", selection_token="confirmed",
                                          candidate_ids=["fixture"], message="fixture")


class WorkspaceSelectionTest(WorkspaceCase):
    def test_prompt_requires_a_bounded_project_mention(self):
        current = self.register("database")
        self.tool("workspace-create", payload={"id": "shipping", "name": "北川项目", "aliases": ["航运"], "sourceMode": "api"})
        config = gusen_hub.load_config()
        for prompt in ("仅整理跨境航运费率说明和设计稿", "修改航运中心的费率说明", "调整航运查询服务的规则说明",
                       "目标是完成资料整理，背景涉及跨境航运费率"):
            with self.subTest(prompt=prompt):
                routed = select_workspace(config, path=current["root"], prompt=prompt)
                self.assertEqual(current["workspaceKey"], routed.get("workspaceKey"), routed)
                unbound = select_workspace(config, path=self.home / "var", prompt=prompt)
                self.assertEqual("WORKSPACE_AMBIGUOUS", unbound["error"]["code"])
        for prompt in ("修改航运的配置", "在航运项目中修复配置", "修改【航运】的配置", "修改北川项目的配置",
                       "/guthon-use 航运", "切换到航运", "目标工作区为航运"):
            with self.subTest(prompt=prompt):
                routed = select_workspace(config, prompt=prompt)
                self.assertEqual("shipping", routed.get("workspaceKey"), routed)
        for prompt in ("修改航运的配置和验收 database 的策略", "参考航运的配置"):
            self.assertFalse(select_workspace(config, prompt=prompt)["ok"])

    def test_postposed_reference_keeps_the_registered_project_target(self):
        current = self.register("api")
        reference = self.register("database")
        config = gusen_hub.load_config()
        name = reference["name"]
        for prompt in (
            f"这种方式已经在【{name}】中开发过且经过验证，可以参考进行开发。先生成开发计划文档。",
            f"【{name}】仅供参考，先写开发计划。",
            f"开发{current['name']}。这种方式已在【{name}】中实现，可直接借鉴。",
        ):
            with self.subTest(prompt=prompt):
                from_project = select_workspace(config, prompt=prompt, path=current["root"])
                self.assertEqual(current["workspaceKey"], from_project.get("workspaceKey"), from_project)
                followup = select_workspace(config, prompt="按计划开始实现", path=current["root"],
                                            current_workspace=from_project["workspaceKey"])
                self.assertEqual(current["workspaceKey"], followup["workspaceKey"])
        no_project = select_workspace(config, prompt=f"这个做法在【{name}】中实现过，可以参考。", path=self.home / "var")
        self.assertFalse(no_project["ok"])
        explicit_target = select_workspace(config, prompt=f"在【{name}】中修改验证过的逻辑，可以参考既有规则。",
                                           path=current["root"])
        self.assertEqual(reference["workspaceKey"], explicit_target["workspaceKey"])
        new_work = select_workspace(config, prompt=f"在【{name}】中实现，可以参考{current['name']}。",
                                    path=current["root"])
        self.assertEqual(reference["workspaceKey"], new_work["workspaceKey"])


class ApiWorkspaceTest(WorkspaceCase):
    def test_zipapp_in_data_directory_reads_registered_api_project(self):
        workspace = self.register("api")
        key = workspace["workspaceKey"]
        archive = build_script_tool.build(self.home / "GuthonCodeTool-python.pyz")
        bootstrap = (
            "import runpy, sys\n"
            "archive = sys.argv.pop(1)\n"
            "sys.path.insert(0, archive)\n"
            "from common import runtime_paths\n"
            "runtime_paths.__loader__ = runtime_paths.__spec__.loader = object()\n"
            "runpy.run_path(archive, run_name='__main__')\n"
        )
        for python_args in ([], ["-c", bootstrap]):
            with self.subTest(wrapped_loader=bool(python_args)):
                result = subprocess.run(
                    [sys.executable, *python_args, str(archive), "api", "--home", str(self.home),
                     "--workspace", key, "--", "status"],
                    cwd=self.home / "var", capture_output=True, text=True, timeout=30,
                )
                self.assertEqual(result.returncode, 0, result.stdout + result.stderr)
                self.assertEqual(json.loads(result.stdout)["workspaceKey"], key)

    def test_api_project_path_conflicts_keep_resolved_details_in_toolhost(self):
        key = self.register("api")["workspaceKey"]
        code_root = self.home / "tool-source"
        checkout = code_root / "checkout"
        context = code_root / "context"
        config = config_store.read(self.home)
        config["workspaces"][key]["paths"] = {
            "checkoutPath": str(checkout),
            "contextDir": str(context),
        }
        config_store.write(self.home, config)
        bootstrap = (
            "import sys\n"
            "from pathlib import Path\n"
            "sys.path.insert(0, sys.argv.pop(1))\n"
            "from providers.api import workspace\n"
            "code_root = Path(sys.argv.pop(1))\n"
            "workspace.tool_source_root = lambda: code_root\n"
            "from guthon_tool import main\n"
            "raise SystemExit(main())\n"
        )
        request = {"id": "status", "command": "api", "args": ["status", "--stdin"],
                   "workspaceKey": key, "requestKind": "read", "input": {"summaryOnly": True}}
        result = subprocess.run(
            [sys.executable, "-B", "-c", bootstrap, str(Path(guthon_tool.__file__).resolve().parent),
             str(code_root), "serve", "--stdio", "--home", str(self.home)],
            input=json.dumps(request) + "\n", cwd=self.home, capture_output=True, encoding="utf-8", timeout=30,
        )
        self.assertEqual(result.returncode, 0, result.stdout + result.stderr)
        ready, response = map(json.loads, result.stdout.splitlines())
        self.assertEqual(ready["type"], "ready")
        self.assertEqual(response["id"], "status")
        self.assertFalse(response["ok"])
        self.assertEqual(response["error"]["code"], "API_PRIVATE_HOME_REQUIRED", response["error"])
        self.assertEqual(response["error"]["details"], {
            "codeRoot": str(code_root),
            "checkoutPath": str(checkout),
            "apiContextPath": str(context / "api"),
        })

    def test_three_modes_keep_distinct_roots_and_explicit_routing(self):
        workspaces = [self.register(mode) for mode in ("api", "svn", "database")]
        listing = self.tool("workspaces")["workspaces"]
        self.assertEqual({w["workspaceKey"]: w["sourceMode"] for w in workspaces},
                         {w["workspaceKey"]: w["sourceMode"] for w in listing})
        self.assertEqual(len({w["indexPath"] for w in workspaces}), 3)
        self.assertEqual(len({w["providerSourceRoot"] for w in workspaces}), 3)
        with self.assertRaisesRegex(SystemExit, "API_SOURCE_MODE_REQUIRED"):
            self.tool("api", key="fixture-database", args=["status"])

    def test_sync_baseline_index_search_local_edit_and_revert(self):
        workspace = self.register("api")
        key = workspace["workspaceKey"]
        self.tool("api", key=key, args=["configure"], payload={"serverUrl": "https://fixture.invalid/guthon/",
            "systemIds": ["S1"], "dataSourceIds": ["D1"], "allSystems": False})
        path = "datasources/D1/procedures/audit/hello.gss"
        base = "#return('audit-original')\n"
        ApiStore(workspace).publish([SourceFile(path, base, "procedure", {
            "dataSourceId": "D1", "procedureId": "P1", "procedureAliasId": "audit", "funId": "hello",
        })])
        self.tool("api", key=key, args=["index"])
        hits = self.tool("api", key=key, args=["search"], payload={"query": "audit-original"})["hits"]
        self.assertEqual([path], [hit["path"] for hit in hits])
        original = self.tool("api", key=key, args=["read"], payload={"path": path})
        self.assertEqual(base, original["content"])
        open_info = self.tool("api", key=key, args=["read"], payload={"path": path, "omitEditableContent": True})
        self.assertEqual({field: value for field, value in original.items() if field != "content"}, open_info)
        source_file = workspace["providerSourceRoot"] / path
        inherited = "return @inherit();\n"
        source_file.write_text(inherited, encoding="utf-8")
        self.assertEqual(inherited, self.tool("api", key=key, args=["read"], payload={
            "path": path, "omitEditableContent": True,
        })["content"])
        source_file.write_text(base, encoding="utf-8")
        edited = base.replace("original", "updated")
        receipt = self.tool("api", key=key, args=["write"], payload={
            "path": path, "content": edited, "expectedHash": original["sourceHash"],
        })
        self.assertEqual(edited, receipt["content"])
        with self.assertRaisesRegex(ApiError, "源码已变化"):
            self.tool("api", key=key, args=["write"], payload={
                "path": path, "content": base, "expectedHash": original["sourceHash"],
            })
        self.assertEqual(edited, (workspace["providerSourceRoot"] / path).read_text(encoding="utf-8"))
        restored = self.tool("api", key=key, args=["revert"], payload={"path": path, "expectedHash": receipt["sourceHash"]})
        self.assertEqual(base, restored["content"])

    def test_page_conflict_rejects_a_new_platform_version_until_reviewed_again(self):
        workspace = self.register("api")
        key = workspace["workspaceKey"]
        self.tool("api", key=key, args=["configure"], payload={
            "serverUrl": "https://fixture.invalid/guthon/", "systemIds": ["S1"],
            "dataSourceIds": [], "allSystems": False,
        })
        path = "systems/S1/pages/main/PG-test/PG-test.xml"
        metadata = {"systemId": "S1", "pageId": "PG-test", "pageType": 1, "pageSource": "native-editor"}
        store = ApiStore(workspace)
        base = native_page.encode({
            "pageId": "PG-test", "title": "Original", "superScript": "original parent",
            "superSql": "SELECT ID\r\nFROM FIXTURE\r\nORDER BY ORIGINAL",
            "pageEvents": {"onClickScript": "selectOriginal();\r\nreturn true;"},
        })
        local = base.replace("Original", "Locally edited").replace("ORDER BY ORIGINAL", "ORDER BY LOCAL")
        remote = base.replace("Original", "Platform edit").replace("ORDER BY ORIGINAL", "ORDER BY PLATFORM")
        latest = remote.replace("Platform edit", "New platform edit").replace("original parent", "updated parent")
        store.publish([SourceFile(path, base, "page", metadata)])
        (store.root / path).write_text(local, encoding="utf-8")
        self.assertFalse(store.publish([SourceFile(path, remote, "page", metadata)])["complete"])
        review = self.tool("api", key=key, args=["conflict"], payload={"path": path})
        summary = self.tool("api", key=key, args=["conflict"], payload={"path": path, "summaryOnly": True})
        self.assertEqual(summary, {k: v for k, v in review.items() if k not in {"base", "local", "remote"}})
        readable = self.tool("api", key=key, args=["conflict"], payload={"path": path, "view": "auto"})
        self.assertEqual("readable", readable["view"])
        self.assertEqual(review["sourceHash"], readable["sourceHash"])
        self.assertEqual(review["remoteHash"], readable["remoteHash"])
        self.assertIn("```sql\nSELECT ID\nFROM FIXTURE\nORDER BY LOCAL", readable["before"])
        self.assertIn("ORDER BY PLATFORM", readable["after"])
        self.assertNotIn("&#13;", readable["before"])
        self.assertNotIn("</superSql>", readable["after"])
        raw = self.tool("api", key=key, args=["conflict"], payload={"path": path, "view": "raw"})
        self.assertIn("&#13;", raw["before"])
        self.assertEqual((local, remote), (raw["before"], raw["after"]))

        (store.root / path).write_text("<page>", encoding="utf-8")
        fallback = self.tool("api", key=key, args=["conflict"], payload={"path": path, "view": "auto"})
        self.assertEqual("raw", fallback["view"])
        self.assertIn("可读投影不可用", fallback["message"])
        self.assertEqual(("<page>", remote), (fallback["before"], fallback["after"]))
        (store.root / path).write_text(local, encoding="utf-8")

        self.assertFalse(store.publish([SourceFile(path, latest, "page", metadata)])["complete"])
        resolution = {"path": path, "choice": "remote", "expectedHash": review["sourceHash"],
                      "expectedRemoteHash": review["remoteHash"]}
        with self.assertRaisesRegex(ApiError, "平台源码变化"):
            self.tool("api", key=key, args=["resolve-conflict"], payload=resolution)
        self.assertEqual(local, store.read(path)["content"])
        self.assertEqual(base, store.baseline(path))
        refreshed = self.tool("api", key=key, args=["conflict"], payload={"path": path})
        resolution["expectedRemoteHash"] = refreshed["remoteHash"]
        result = self.tool("api", key=key, args=["resolve-conflict"], payload=resolution)
        self.assertEqual(latest, result["content"])
        self.assertEqual(latest, store.baseline(path))
        self.assertEqual("NOT_PERFORMED", result["uploadState"])
        self.assertTrue(result["index"]["complete"])
        with self.assertRaisesRegex(ApiError, "没有待解决"):
            store.conflict(path)

    def test_original_native_upload_recovers_normalized_main_table_text_column(self):
        workspace = self.register("api")
        key = workspace["workspaceKey"]
        self.tool("api", key=key, args=["configure"], payload={
            "serverUrl": "https://fixture.invalid/guthon/", "systemIds": ["S1"],
            "dataSourceIds": [], "allSystems": False,
        })
        page_id = "PG-test"
        path = f"systems/S1/pages/main/{page_id}/{page_id}.xml"
        platform_field = {
            "id": "FIELD-NATIVE-ID", "fieldId": "FIXTURE", "type": "text", "width": 120,
            "isDisAdvSearch": 0, "isDisLabel": 0, "isImageUpload": 0, "isProduct": 0,
            "isRichEdit": 0, "isRowSpanning": 0, "isTrimValue": 0, "isUseMaxEdit": 0, "pcAndH5": 0,
        }
        component = {"type": "table-main", "fields": [platform_field]}
        platform_model = {"pageId": page_id, "pageType": 1,
                          "views": {"rows": [{"cols": [{"component": component}]}]}}
        local_field = {"id": "FIELD-NATIVE-ID", "fieldId": "FIXTURE", "type": "text", "width": 120,
                       "autoHeight": 0, "editable": 0, "isMust": 0, "isSum": 0, "useTableFieldName": 0,
                       "selectBox": {"forceSelection": 0}}
        candidate = deepcopy(platform_model)
        candidate_component = candidate["views"]["rows"][0]["cols"][0]["component"]
        candidate_component["fields"] = [local_field]
        self.assertTrue(page_source.saved_model_matches(candidate, platform_model))
        for properties in ({"editable": 1}, {"width": 160}, {"id": "OTHER-ID"}, {"isProduct": 1},
                           {"selectBox": {"forceSelection": 0, "codeType": "configured"}}):
            with self.subTest(properties=properties):
                candidate_component["fields"] = [{**local_field, **properties}]
                self.assertFalse(page_source.saved_model_matches(candidate, platform_model))
        candidate_component["fields"] = [local_field]
        outside_table = {"pageId": page_id, "field": {"type": "text", "editable": 0}}
        self.assertFalse(page_source.saved_model_matches(outside_table, {"pageId": page_id, "field": {"type": "text"}}))

        store = ApiStore(workspace)
        metadata = {"systemId": "S1", "pageId": page_id, "pageType": 1}
        baseline = SourceFile(path, native_page.encode(platform_model), "page", metadata)
        store.publish([page_source.as_file(page_source.Snapshot(platform_model, "before"), baseline)])
        submitted = native_page.encode(candidate)
        (store.root / path).write_bytes(submitted.encode("utf-8"))
        original = {
            "operationId": "0123456789abcdef0123456789abcdef", "kind": "upload", "stage": "PARTIAL",
            "paths": [path, "other-unattempted.xml"],
            "results": [{"path": path, "stage": "UNKNOWN", "code": "API_PAGE_NATIVE_READBACK_MISMATCH",
                         "pageProtocol": "native-json", "nativeAcceptedVersion": "accepted",
                         "submittedHash": digest(submitted), "submittedModelHash": page_source.fingerprint(candidate)}],
        }
        store._receipt(original)
        folder = store.directory / "operations" / original["operationId"]
        (folder / ("submitted-" + digest(path) + ".txt")).write_bytes(submitted.encode("utf-8"))
        (folder / ("submitted-native-" + digest(path) + ".json")).write_text(json.dumps(candidate), encoding="utf-8")
        requests = []

        def request(endpoint, *, form):
            requests.append(endpoint)
            self.assertEqual(form, {"pageId": page_id})
            if endpoint == page_source.INFO:
                return {"page": {"pageId": page_id, "systemId": "S1"}}
            if endpoint == page_source.READ:
                return {"bean": platform_model, "version": "accepted"}
            self.fail(f"Unexpected readback request {endpoint}")

        with patch("providers.api.cli.client_for") as client:
            client.return_value.request.side_effect = request
            # This legacy receipt predates serverUrl. The live session must
            # still match the configured project before any recovery request.
            client.return_value.root_url = "https://other.invalid/guthon"
            with self.assertRaises(ApiError) as error:
                self.tool("api", key=key, args=["verify-upload"], payload={"operationId": original["operationId"]})
            self.assertEqual(error.exception.code, "API_IDENTITY_MISMATCH")
            self.assertEqual(requests, [])
            self.assertEqual(store.operation(original["operationId"]), original)
            client.return_value.root_url = "https://fixture.invalid/guthon"
            result = self.tool("api", key=key, args=["verify-upload"], payload={"operationId": original["operationId"]})
        self.assertEqual(requests, [page_source.INFO, page_source.READ])
        self.assertFalse(result["mutationRetried"])
        self.assertEqual(result["stage"], "PARTIAL")
        verified, = result["results"]
        self.assertEqual(verified["stage"], "REMOTE_READBACK_VERIFIED")
        self.assertEqual(verified["nativeRemoteVersion"], "accepted")
        self.assertEqual(store.status()[0]["state"], "CLEAN")
        self.assertEqual(page_source.model(store.read(path)["content"]), platform_model)

    def test_upload_remark_is_recorded_by_the_confirmed_operation(self):
        workspace = self.register("api")
        key = workspace["workspaceKey"]
        self.tool("api", key=key, args=["configure"], payload={"serverUrl": "https://fixture.invalid/guthon/",
            "systemIds": ["S1"], "dataSourceIds": ["D1"], "allSystems": False})
        path = "datasources/D1/procedures/audit/hello.gss"
        ApiStore(workspace).publish([SourceFile(path, "#return('baseline')\n", "procedure", {
            "dataSourceId": "D1", "procedureId": "P1", "procedureAliasId": "audit", "funId": "hello",
        })])
        with self.assertRaisesRegex(ApiError, "备注必须为文本"):
            api_sync.upload(workspace, object(), {"paths": [path], "confirm": True, "remark": ["invalid"]})
        result = api_sync.upload(workspace, object(), {
            "paths": [path], "confirm": True, "remark": "  核对回执\n第二行  ",
        })
        self.assertTrue(result["complete"])
        self.assertEqual("UNCHANGED", result["results"][0]["stage"])
        receipt = self.tool("api", key=key, args=["operation"], payload={"operationId": result["operationId"]})
        self.assertEqual("核对回执\n第二行", receipt["remark"])

class SourceSearchTypeTest(WorkspaceCase):
    def test_api_filters_before_paging_and_keeps_metadata_and_body_matches(self):
        workspace = self.register("api")
        key = workspace["workspaceKey"]
        self.tool("api", key=key, args=["configure"], payload={"serverUrl": "https://fixture.invalid/guthon/",
            "systemIds": ["S1"], "dataSourceIds": ["D1"], "allSystems": False})
        ApiStore(workspace).publish([
            SourceFile("datasources/D1/procedures/audit/check.gss", "#return('needle')", "procedure",
                       {"dataSourceId": "D1", "procedureId": "P1", "procedureAliasId": "audit", "funId": "check"}),
            SourceFile("datasources/D1/tables/only_name.json", '{"tableId":"only_name"}', "table",
                       {"dataSourceId": "D1", "tableId": "only_name", "tableName": "needle table"}),
            SourceFile("datasources/D1/tables/raw_content.json", '{"tableId":"raw_content","remark":"needle"}', "table",
                       {"dataSourceId": "D1", "tableId": "raw_content"}),
        ])
        self.tool("api", key=key, args=["index"])
        query = {"query": "needle", "limit": 1}
        unfiltered = self.tool("api", key=key, args=["search"], payload=query)
        self.assertEqual("procedure", unfiltered["hits"][0]["sourceType"])
        table_query = {**query, "sourceType": "table"}
        first = self.tool("api", key=key, args=["search"], payload=table_query)
        self.assertEqual(["only_name"], [hit["sourceId"] for hit in first["hits"]])
        self.assertEqual(1, first["nextOffset"])
        last = self.tool("api", key=key, args=["search"], payload={**table_query, "offset": first["nextOffset"]})
        self.assertEqual(["raw_content"], [hit["sourceId"] for hit in last["hits"]])
        self.assertIsNone(last["nextOffset"])

    def test_svn_filters_both_candidates_and_the_truncation_count(self):
        workspace = self.register("svn")
        key = workspace["workspaceKey"]
        with closing(legacy_source.connect_index_for_workspace(workspace)) as conn, conn:
            conn.executemany(
                """INSERT INTO gusen_source_record (
                    source_layer,scope_id,provider,source_table,source_id,source_alias_id,source_name,change_key,status,indexed_time
                ) VALUES ('project',?,'svn',?,?,?,?,'','OK','')""",
                [(workspace["scopeId"], "procedure", f"P{i}", f"alias{i}", f"needle {i:02}") for i in range(11)]
                + [(workspace["scopeId"], "table", "needle_table", "needle_table", "needle table")],
            )
        args = ["find", "--keyword=needle", "--limit", "10"]
        unfiltered = self.tool("svn", key=key, args=args)
        self.assertTrue(unfiltered["truncated"])
        filtered = self.tool("svn", key=key, args=[*args, "--source-type", "table"])
        self.assertEqual(["needle_table"], [hit["source_id"] for hit in filtered["candidates"]])
        self.assertEqual(1, filtered["totalCandidates"])
        self.assertFalse(filtered["truncated"])

    def test_database_filters_source_records_fragments_and_exports(self):
        workspace = self.register("database")
        key = workspace["workspaceKey"]
        table = workspace["databaseDir"] / "schema" / "fixture" / "needle_table.json"
        view = workspace["databaseDir"] / "views" / "fixture" / "needle_view.sql"
        for target, raw in (
            (table, '{"tableId":"needle_table","tableName":"needle table"}'), (view, "SELECT 'needle';"),
        ):
            target.parent.mkdir(parents=True)
            target.write_text(raw, encoding="utf-8")
        with closing(legacy_source.connect_index_for_workspace(workspace)) as conn, conn:
            for source_id, name, script in (
                ("PG-NAME", "needle page", "return true;"), ("PG-BODY", "other page", "return 'needle';"),
            ):
                row = {"source_table": "page", "source_id": source_id, "fun_id": "", "source_alias_id": source_id,
                       "source_name": name, "source_content": json.dumps({"pageId": source_id, "compScript": script}),
                       "system_id": "SYS-FIXTURE"}
                legacy_source.upsert_source(conn, row, "project", workspace["scopeId"],
                                            workspace["projectId"], {}, {}, workspace=workspace)
            self.assertEqual([], database_source_exports.rebuild(conn, workspace))
        args = ["search", "--keyword=needle"]
        all_hits = self.tool("legacy-source", key=key, args=args)["items"]
        self.assertEqual({"page", "table", "view"}, {hit["sourceType"] for hit in all_hits})
        pages = self.tool("legacy-source", key=key, args=[*args, "--type", "page"])["items"]
        self.assertEqual({("page", "PG-NAME", ""), ("page", "PG-BODY", "/compScript")},
                         {(hit["sourceType"], hit["sourceId"], hit["pointer"]) for hit in pages})
        tables = self.tool("legacy-source", key=key, args=[*args, "--type", "table"])["items"]
        self.assertEqual([("table", "needle_table")], [(hit["sourceType"], hit["sourceId"]) for hit in tables])
        selected = tables[0]
        file_args = ["file", "--export-key=" + selected["exportKey"], "--source-id=needle_table",
                     "--source-path=" + selected["sourcePath"]]
        self.assertEqual(str(table), self.tool("legacy-source", key=key, args=file_args)["absolutePath"])
        with self.assertRaisesRegex(SystemExit, "源码身份已变化"):
            self.tool("legacy-source", key=key, args=[*file_args[:-1], "--source-path=another.json"])

    def test_legacy_page_references_return_scoped_openable_locations(self):
        for mode in ("database", "svn"):
            with self.subTest(mode=mode):
                workspace = self.register(mode)
                if mode == "database":
                    target = workspace["readonlyDir"] / "fixture" / "page" / "caller" / "raw.json"
                    local_path = target.parent
                else:
                    target = workspace["checkoutPath"] / "systems" / "fixture" / "pages" / "caller.json"
                    local_path = target
                target.parent.mkdir(parents=True, exist_ok=True)
                target.write_text("{}", encoding="utf-8")
                with closing(legacy_source.connect_index_for_workspace(workspace)) as conn, conn:
                    cursor = conn.execute("""INSERT INTO gusen_source_record (
                        source_layer,scope_id,provider,source_table,source_id,source_alias_id,local_path,
                        source_path,change_key,status,indexed_time
                    ) VALUES ('project',?,?,'page','PG-CALLER','caller',?,?,'','OK','')""",
                        (workspace["scopeId"], mode, str(local_path), "systems/fixture/pages/caller.json"))
                    conn.executemany("""INSERT INTO gusen_invoke_call (
                        source_record_id,script_type,json_path,line_no,target_alias_id,target_fun_id,invoke_type
                    ) VALUES (?,'gss','/compScript',?,?,'',?)""",
                        [(cursor.lastrowid, 2, "PG-TARGET", "vm_open"),
                         (cursor.lastrowid, 3, "target", "gutil_request"),
                         (cursor.lastrowid, 4, "target", "proc_invoke")])
                key = workspace["workspaceKey"]
                result = self.tool("legacy-source", key=key, args=["callers", "--locations", "--type=page",
                                                                   "--source-id=PG-TARGET", "--alias=target"])
                self.assertEqual([2, 3], [item["line"] for item in result["callers"]])
                item = result["callers"][0]
                file = self.tool("legacy-source", key=key, args=["file", "--record-id=" + str(item["recordId"]),
                    "--source-id=PG-CALLER", "--source-path=" + item["sourcePath"]])
                self.assertEqual(str(target), file["absolutePath"])


class SvnWorkspaceTest(WorkspaceCase):
    def test_page_diff_revert_and_commit_validate_the_real_working_copy(self):
        workspace = self.register("svn")
        repository = self.home / "repository"
        seed = self.home / "seed"
        checkout = workspace["checkoutPath"]
        relative = Path("systems/SYS/pages/PG.json")
        original = '{"pageId":"PG","buttons":[{"aliasName":"save","width":80,"serviceEvents":{"beforeSaveScript":"return true;"}}]}'
        modified = original.replace("true;", "false;").replace('"width":80', '"width":88')
        sample = seed / relative
        sample.parent.mkdir(parents=True)
        sample.write_text(original, encoding="utf-8")
        subprocess.run(["svnadmin", "create", repository], check=True, capture_output=True)
        url = repository.as_uri()
        subprocess.run(["svn", "import", seed, url, "-m", "fixture seed"], check=True, capture_output=True)
        subprocess.run(["svn", "checkout", url, checkout], check=True, capture_output=True)
        # Use an authorized mount and real SVN working copies with no remote service.
        manifest = workspace["contextDir"] / "scope-fixture.json"
        manifest.write_text(json.dumps({"schemaVersion": 1, "workspaceKey": workspace["workspaceKey"],
            "entries": [{"id": "root", "url": url, "category": "root", "localSubdir": ".", "writable": True}]}), encoding="utf-8")
        workspace["svn"].update(checkoutLayout="manifest-working-copies", scopeManifestPath=manifest, username="fixture")
        workspace["capabilities"].update({"svn.status": True, "svn.revert": True, "svn.platform_save": True})
        logical_path = relative.as_posix()
        with closing(legacy_source.connect_index_for_workspace(workspace)) as conn, conn:
            conn.execute("INSERT INTO gusen_sync_state(state_key,state_value) VALUES (?,?)",
                         ("source_catalog_parser_version", SOURCE_CATALOG_VERSION))
            conn.executemany(
                """INSERT INTO gusen_source_record (
                    source_layer,scope_id,provider,source_table,source_id,source_alias_id,source_name,source_path,
                    scope_entry_id,working_copy_id,system_id,change_key,status,indexed_time
                ) VALUES ('project',?,'svn','page',?,?,?,?,'root','SYS','SYS','','OK','')""",
                [(workspace["scopeId"], "PG", "PG", "示例页面", logical_path),
                 (workspace["scopeId"], "PG-OTHER", "PG-OTHER", "其他页面", "systems/SYS/pages/PG-OTHER.json")],
            )
        page = checkout / relative
        page.write_text(modified, encoding="utf-8")
        scoped = index_queries.catalog(workspace, paths_by_entry={"root": {logical_path}})
        full = index_queries.catalog(workspace)
        self.assertEqual([item for item in full["objects"] if item["sourcePath"] == logical_path], scoped["objects"])
        self.assertEqual("示例页面", scm.status(workspace)["changes"][0]["treeLabel"])
        local = scm.diff(workspace, logical_path=logical_path)
        self.assertEqual(original, local["baseContent"])
        self.assertIn("return false;", local["readableWorkingContent"])
        self.assertEqual(88, json.loads(local["workingContent"])["buttons"][0]["width"])
        self.assertIn('"width": 88', local["readableWorkingContent"])
        remote = self.home / "second-checkout"
        subprocess.run(["svn", "checkout", url, remote], check=True, capture_output=True)
        (remote / relative).write_text(original.replace("true;", "null;"), encoding="utf-8")
        subprocess.run(["svn", "commit", remote / relative, "-m", "fixture edit"], check=True, capture_output=True)
        compared = scm.diff(workspace, logical_path=logical_path, remote=True)
        self.assertEqual(modified, compared["localContent"])
        self.assertIn("return null;", compared["readableRemoteContent"])
        self.assertEqual(modified, page.read_text(encoding="utf-8"))

        session = scm.ensure_review_session(workspace)["sessionId"]
        commit = scm.preview(workspace, action="platform-save", session_id=session)
        with self.assertRaisesRegex(SystemExit, "out of date"):
            scm.platform_save(workspace, session_id=session, selection_token=commit["selectionToken"],
                              candidate_ids=[commit["candidates"][0]["id"]], message="fixture commit")
        undo = scm.preview(workspace, action="revert", session_id=session)
        undo_args = {"session_id": session, "selection_token": undo["selectionToken"],
                     "candidate_ids": [undo["candidates"][0]["id"]]}
        page.write_text(modified + "\n", encoding="utf-8")
        with self.assertRaisesRegex(SystemExit, "changed after preview"):
            scm.revert(workspace, **undo_args)
        page.write_text(modified, encoding="utf-8")
        self.assertEqual([logical_path], scm.revert(workspace, **undo_args)["files"])
        self.assertEqual(original, page.read_text(encoding="utf-8"))

        subprocess.run(["svn", "update", checkout], check=True, capture_output=True)
        page.write_text(modified, encoding="utf-8")
        commit = scm.preview(workspace, action="platform-save", session_id=session)
        result = scm.platform_save(workspace, session_id=session, selection_token=commit["selectionToken"],
                                   candidate_ids=[commit["candidates"][0]["id"]], message="fixture commit")
        self.assertEqual("3", result["revision"])
        self.assertEqual([logical_path], result["groups"][0]["files"])
        self.assertEqual([], scm.status(workspace)["changes"])


class DatabaseProcedureRouteTest(WorkspaceCase):
    def test_procedure_context_requires_registered_platform_and_retains_shared_datasource_ambiguity(self):
        from common import config_store

        workspace = self.register("database")
        key = workspace["workspaceKey"]
        origin = "https://platform.fixture"
        document = config_store.read(self.home)
        project = document["workspaces"][key]
        project["page_origins"] = [origin]
        mappings = {"first": {"system_id": "SYS-1", "data_source_id": "DS-1"}}
        project["systems"] = {"include": {"mappings": mappings}}
        config_store.write(self.home, document)
        cache = {"datasources": {workspace["datasourceName"]: {"systems": [
            {"SYSTEM_ID": "SYS-1", "SYSTEM_NAME": "第一系统", "SYSTEM_ALIAS_ID": "first", "DATA_SOURCE_ID": "DS-1"},
            {"SYSTEM_ID": "SYS-2", "SYSTEM_NAME": "第二系统", "SYSTEM_ALIAS_ID": "second", "DATA_SOURCE_ID": "DS-1"},
        ]}}}
        (self.home / "config" / "system-data.json").write_text(json.dumps(cache), encoding="utf-8")
        request = {"workspaceKey": key, "mode": "procedure", "pageOrigin": origin, "dataSourceId": "DS-1"}
        evidence = "databaseProcedureSystemIds"
        self.assertEqual(["SYS-1"], self.tool("route", key=key, payload=request)[evidence])
        for change in (
                {"workspaceKey": ""},
                {"mode": "page-source"},
                {"systemId": "SYS-1"},
                {"systemIds": ["SYS-1"]},
                {"dataSourceId": ""},
                {"pageOrigin": "https://other.fixture"}):
            with self.subTest(change=change):
                self.assertNotIn(evidence, self.tool("route", payload={**request, **change}))

        mappings["second"] = {"system_id": "SYS-2", "data_source_id": "DS-1"}
        config_store.write(self.home, document)
        self.assertEqual(["SYS-1", "SYS-2"], self.tool("route", key=key, payload=request)[evidence])

        project.pop("page_origins")
        config_store.write(self.home, document)
        self.assertNotIn(evidence, self.tool("route", key=key, payload=request))


class DatabaseWorkcopyBaselineTest(LegacyDatabaseWorkspaceCase):
    def test_local_merge_previews_a_candidate_and_advances_only_the_confirmed_workcopy(self):
        workspace = self.register("database")
        key = workspace["workspaceKey"]
        row = {"source_table": "procedure", "source_id": "FN-MERGE", "fun_id": "sample",
               "source_alias_id": "fixture.sample", "source_name": "Sample", "data_source_id": "DS-1"}

        def sync(version, content):
            row.update(source_content=content, version_mac=version)
            with closing(legacy_source.connect_index_for_workspace(workspace)) as conn, conn:
                legacy_source.upsert_source(conn, row, "project", workspace["scopeId"],
                                            workspace["projectId"], {}, {}, workspace=workspace)
            item, = self.tool("legacy-source", key=key, args=["catalog", "--type", "procedure"])["items"]
            return {name: item[name] for name in ("recordId", "sourceId", "sourcePath")}

        def edit(action, **payload):
            return self.tool("legacy-source", key=key, args=[action], payload={**identity, **payload})

        identity = sync("v1", "a();\nb();\nc();\n")
        original = edit("edit-read")
        local = "local();\nb();\nc();\n"
        edit("edit-save", sourceHash=original["sourceHash"], content=local)
        mirror = workspace["readonlyDir"] / identity["sourcePath"]
        copy = workspace["workcopyDir"] / identity["sourcePath"]
        identity = sync("v2", "a();\nb();\nremote();\n")
        preview = edit("merge-preview", resolution="auto")
        self.assertEqual("READY", preview["state"])
        self.assertEqual("local();\nb();\nremote();", preview["content"])
        self.assertEqual(local, copy.read_text())
        identity = sync("v3", "a();\nb();\nnewer();\n")
        with self.assertRaisesRegex(ValueError, "重新审阅"):
            edit("merge-confirm", resolution="auto", reviewId=preview["reviewId"])
        self.assertEqual(local, copy.read_text())
        preview = edit("merge-preview", resolution="auto")
        self.assertEqual("MERGED", edit("merge-confirm", resolution="auto", reviewId=preview["reviewId"])["state"])
        self.assertEqual("local();\nb();\nnewer();\n", copy.read_text())
        self.assertEqual("a();\nb();\nnewer();\n", mirror.read_text())
        item, = self.tool("legacy-source", key=key, args=["review-workcopies"])["items"]
        self.assertFalse(item["needsMerge"])
        self.assertEqual(mirror.read_text(), edit("edit-comparison")["baseContent"])

        identity = sync("v4", "remote();\nb();\nnewer();\n")
        conflict = edit("merge-preview", resolution="auto")
        self.assertEqual({"state": "CONFLICT", "conflictCount": 1,
                          "conflicts": [{"path": "", "kind": "script", "lines": [1]}]},
                         {name: conflict[name] for name in ("state", "conflictCount", "conflicts")})
        opened = edit("edit-read")
        edit("edit-save", sourceHash=opened["sourceHash"], content="manual();\nb();\nnewer();\n")
        saved = copy.read_bytes()
        manual = edit("merge-preview", resolution="manual")
        self.assertEqual("MERGED", edit("merge-confirm", resolution="manual", reviewId=manual["reviewId"])["state"])
        self.assertEqual(saved, copy.read_bytes())
        self.assertEqual(mirror.read_text(), edit("edit-comparison")["baseContent"])
        item, = self.tool("legacy-source", key=key, args=["review-workcopies"])["items"]
        self.assertFalse(item["needsMerge"])

        identity = sync("v5", "platform();\nb();\nnewer();\n")
        comparison = edit("edit-comparison", compareMirror=True)
        self.assertEqual(mirror.read_text(), comparison["baseContent"])
        self.assertEqual(saved, copy.read_bytes())
        identity = sync("v6", "latest();\nb();\nnewer();\n")
        with self.assertRaisesRegex(ValueError, "重新比较"):
            edit("merge-preview", resolution="manual", expectedMirrorHash=comparison["baseHash"])
        self.assertEqual(saved, copy.read_bytes())

        comparison = edit("edit-comparison", compareMirror=True)
        preview = edit("merge-preview", resolution="mirror", expectedMirrorHash=comparison["baseHash"],
                       expectedSourceHash=comparison["sourceHash"])
        self.assertEqual(saved, copy.read_bytes())
        self.assertEqual("MERGED", edit("merge-confirm", resolution="mirror", reviewId=preview["reviewId"])["state"])
        self.assertEqual(mirror.read_bytes(), copy.read_bytes())
        self.assertEqual([], self.tool("legacy-source", key=key, args=["review-workcopies"])["items"])

    def test_controlled_saves_keep_original_baseline_and_untracked_changes_do_not_gain_one(self):
        workspace = self.register("database")
        key = workspace["workspaceKey"]
        row = {"source_table": "procedure", "source_id": "FN-ROW", "fun_id": "sample",
               "source_alias_id": "com.golden.sample", "source_name": "sample",
               "source_content": "#return('original')", "version_mac": "db-v1",
               "system_id": "SYS-FIXTURE", "data_source_id": "DS-1"}

        def sync():
            with closing(legacy_source.connect_index_for_workspace(workspace)) as conn, conn:
                legacy_source.upsert_source(conn, row, "project", workspace["scopeId"],
                                            workspace["projectId"], {}, {}, workspace=workspace)
            item, = self.tool("legacy-source", key=key, args=["catalog", "--type", "procedure"])["items"]
            return {field: item[field] for field in ("recordId", "sourceId", "sourcePath")}

        def edit(action, **payload):
            return self.tool("legacy-source", key=key, args=[action], payload={**identity, **payload})

        identity = sync()
        readonly = workspace["readonlyDir"] / identity["sourcePath"]
        copy = workspace["workcopyDir"] / identity["sourcePath"]
        opened = edit("edit-read")
        saved = edit("edit-save", sourceHash=opened["sourceHash"], content="#return('first')")
        row.update(source_content="#return('remote')", version_mac="db-v2")
        identity = sync()
        edit("edit-save", sourceHash=saved["sourceHash"], content="#return('second')")
        diff = edit("edit-comparison")
        self.assertTrue(diff["trustedBaseline"])
        self.assertEqual("#return('original')", diff["baseContent"])
        self.assertEqual("#return('second')", diff["content"])
        item, = self.tool("legacy-source", key=key, args=["review-workcopies"])["items"]
        self.assertEqual(identity["sourcePath"], item["sourcePath"])
        self.assertTrue(item["trustedBaseline"])
        preview = edit("publish-preview")
        self.assertEqual("db-v1", preview["databaseBaseVersion"])
        confirmed = edit("publish-confirm", sourceHash=preview["sourceHash"], reviewId=preview["reviewId"])
        self.assertEqual(preview["content"], confirmed["content"])
        from common.database_workcopy_edit import run as edit_workcopy
        self.assertEqual("SYS-FIXTURE", preview["databaseIdentity"]["system_id"])
        original = config_store.read(self.home)
        remapped = deepcopy(original)
        remapped["workspaces"][key]["systems"] = {"include": {"mappings": {
            "other": {"system_id": "SYS-OTHER", "data_source_id": "DS-1"},
        }}}
        config_store.write(self.home, remapped)
        try:
            with self.assertRaisesRegex(ValueError, "基线或候选已变化"):
                edit("publish-confirm", sourceHash=preview["sourceHash"], reviewId=preview["reviewId"])
        finally:
            config_store.write(self.home, original)
        edit("edit-save", sourceHash=confirmed["sourceHash"], content="#return('third')")
        with self.assertRaisesRegex(ValueError, "源码已发生变化"):
            edit_workcopy(workspace, gusen_hub.load_config(), "publish-confirm", {
                **identity, "sourceHash": preview["sourceHash"], "reviewId": preview["reviewId"],
            })
        self.assertEqual("#return('remote')", readonly.read_text(encoding="utf-8"))
        copy.write_text("#return('legacy')", encoding="utf-8")
        opened = edit("edit-read")
        edit("edit-save", sourceHash=opened["sourceHash"], content="#return('still unknown')")
        diff = edit("edit-comparison")
        self.assertFalse(diff["trustedBaseline"])
        self.assertEqual("#return('remote')", diff["baseContent"])
        self.assertEqual("#return('still unknown')", diff["content"])
        untracked, = self.tool("legacy-source", key=key, args=["review-workcopies"])["items"]
        self.assertTrue(untracked["needsMerge"])
        self.assertFalse(untracked["trustedBaseline"])
        approved = edit("publish-preview", compareMirror=True)
        self.assertEqual("db-v2", approved["databaseBaseVersion"])
        self.assertEqual("#return('remote')", approved["baseContent"])
        approval = {"compareMirror": True, "sourceHash": approved["sourceHash"], "reviewId": approved["reviewId"]}
        self.assertEqual(approved["content"], edit("publish-confirm", **approval)["content"])
        row.update(source_content="#return('remote again')", version_mac="db-v3")
        identity = sync()
        with self.assertRaisesRegex(ValueError, "基线或候选已变化"):
            edit_workcopy(workspace, gusen_hub.load_config(), "publish-confirm", {**identity, **approval})
        from common.command_errors import CommandError
        from common.workspace_config import change_source_mode, delete_workspace_config
        for operation, payload in ((change_source_mode, {"expectedMode": "database", "sourceMode": "api"}),
                                   (delete_workspace_config, {})):
            with self.assertRaises(CommandError) as blocked:
                operation(self.home, {"workspaceKey": key, "checkOnly": True, **payload}, gusen_hub)
            self.assertEqual("DATABASE_WORKCOPY_DRAFTS_PENDING", blocked.exception.error_code)
        copy.write_bytes(readonly.read_bytes())
        self.assertTrue(delete_workspace_config(self.home, {"workspaceKey": key, "checkOnly": True}, gusen_hub)["ok"])
        copy.write_text("#return('orphaned draft')", encoding="utf-8")
        with closing(legacy_source.connect_index_for_workspace(workspace)) as conn, conn:
            conn.execute("DELETE FROM gusen_source_record WHERE source_id=?", (identity["sourceId"],))
        self.assertEqual([], self.tool("legacy-source", key=key, args=["review-workcopies"])["items"])
        with self.assertRaises(CommandError) as blocked:
            delete_workspace_config(self.home, {"workspaceKey": key, "checkOnly": True}, gusen_hub)
        self.assertEqual("DATABASE_WORKCOPY_DRAFTS_PENDING", blocked.exception.error_code)

    def test_verified_refresh_waits_for_database_without_replacing_workcopy(self):
        from unittest.mock import MagicMock
        from common.database_node_sync import sync_verified_source

        workspace = self.register("database")
        row = {"source_table": "procedure", "source_id": "FN-ROW", "fun_id": "sample",
               "source_alias_id": "com.golden.sample", "source_name": "sample", "data_source_id": "DS-1",
               "source_content": "#return('old')", "version_mac": "v1"}
        with closing(legacy_source.connect_index_for_workspace(workspace)) as conn, conn:
            legacy_source.upsert_source(conn, row, workspace["layer"], workspace["scopeId"],
                                        workspace["projectId"], {}, {}, workspace=workspace)
            conn.execute("INSERT OR REPLACE INTO gusen_sync_state(state_key,state_value) VALUES('last_success_time','unchanged')")
        item, = self.tool("legacy-source", key=workspace["workspaceKey"], args=["catalog", "--type", "procedure"])["items"]
        mirror = workspace["readonlyDir"] / item["sourcePath"]
        draft = workspace["workcopyDir"] / item["sourcePath"]
        draft.parent.mkdir(parents=True)
        draft.write_text("#return('newer local draft')", encoding="utf-8")
        identity = {"workspaceKey": workspace["workspaceKey"], **{name: row[name] for name in
                    ("source_table", "source_id", "fun_id", "source_alias_id", "data_source_id")}}
        config = gusen_hub.load_config()
        remote = MagicMock()
        cursor = remote.cursor.return_value.__enter__.return_value
        saved = "#return('published')"
        with (patch.object(legacy_source, "resolve_datasource", return_value=("fixture", {})),
              patch.object(legacy_source, "db_connect", return_value=nullcontext(remote)),
              patch.object(legacy_source, "resolve_system_scope", return_value={"data_source_ids": ["DS-1"]}),
              patch.object(legacy_source, "_included", return_value=True)):
            cursor.fetchall.return_value = [row]
            with patch.object(legacy_source, "db_connect", side_effect=ConnectionRefusedError()):
                with self.assertRaisesRegex(ValueError, r"源库连接被拒绝（localhost:3306）"):
                    sync_verified_source(workspace, config, identity, base_version="v1", database_version="v2",
                                         content=saved, readback_datasource=("fixture", {"host":"localhost", "port":3306}))
            self.assertEqual({"verified": False, "reason":"MIRROR_VERSION_MISSING"}, sync_verified_source(workspace, config, identity,
                                                                         base_version="v1", database_version="v2", content=saved))
            self.assertEqual("#return('old')", mirror.read_text(encoding="utf-8"))
            cursor.fetchall.return_value = [{**row, "version_mac": "v2", "source_content": saved}]
            self.assertEqual({"verified": False, "reason": "MIRROR_VERSION_CHANGED"},
                             sync_verified_source(workspace, config, identity,
                                                     base_version="different", database_version="v2", content=saved))
            with patch.object(legacy_source, "resolve_system_scope", return_value={
                    "data_source_ids": ["DS-1"], "system_name_by_data_source_id": {"DS-1": "Renamed"}}):
                self.assertEqual({"verified": False, "reason": "MIRROR_PATH_CHANGED"},
                                 sync_verified_source(workspace, config, identity,
                                                         base_version="v1", database_version="v2", content=saved))
            self.assertEqual({"verified": True, "workcopyState": "CONFLICT"},
                             sync_verified_source(workspace, config, identity, base_version="v1",
                                                     database_version="v2", content=saved, advance_workcopy=True))
            sql, params = cursor.execute.call_args.args
            self.assertIn("LIMIT 2", sql)
            self.assertIn("VERSION_MAC", sql.split("WHERE", 1)[1].split("ORDER BY", 1)[0])
            self.assertNotIn("CHECK_IN_DATE", sql.split("WHERE", 1)[1].split("ORDER BY", 1)[0])
            self.assertEqual(["v2", "FN-ROW", "sample", "com.golden.sample", "DS-1"], params)
            cursor.execute.assert_any_call("SET TRANSACTION READ ONLY")
            ordinary_sql, ordinary_params = legacy_source.single_source_sql(
                config["source_tables"], "procedure", {"sourceId": "FN-ROW", "funId": "sample"})
            self.assertIn("CHECK_IN_DATE", ordinary_sql.split("WHERE", 1)[1].split("ORDER BY", 1)[0])
            self.assertEqual(["FN-ROW", "sample"], ordinary_params)
        self.assertEqual(saved, mirror.read_text(encoding="utf-8"))
        self.assertEqual("#return('newer local draft')", draft.read_text(encoding="utf-8"))
        with closing(legacy_source.connect_index_for_workspace(workspace)) as conn:
            self.assertEqual("unchanged", conn.execute("SELECT state_value FROM gusen_sync_state WHERE state_key='last_success_time'").fetchone()[0])

    def test_verified_page_refresh_equates_scoped_dialog_button_and_datasource_key_defaults(self):
        from unittest.mock import MagicMock

        workspace = self.register("database")
        key = workspace["workspaceKey"]
        source_id = "PG-FIXTURE-DIALOG"
        old_model = {"pageId": source_id, "pageType": 1, "modalSaveBnt": {"name": "Before"}}
        row = {"source_table": "page", "source_id": source_id, "fun_id": "", "source_alias_id": source_id,
               "source_name": "Fixture dialog", "system_id": "SYS-FIXTURE", "version_mac": "v1",
               "source_content": json.dumps(old_model)}
        with closing(legacy_source.connect_index_for_workspace(workspace)) as conn, conn:
            legacy_source.upsert_source(conn, row, workspace["layer"], workspace["scopeId"],
                                        workspace["projectId"], {}, {}, workspace=workspace)
        item, = self.tool("legacy-source", key=key, args=["catalog", "--type", "page"])["items"]
        mirror = workspace["readonlyDir"] / item["sourcePath"]
        original = mirror.read_bytes()
        source_model = {**old_model, "modalSaveBnt": {
            "name": "After", "serviceEvents": {"beforeSaveScript": "#return(true)"},
        }, "views": {"rows": [{"component": {"datasource": {"pks": [{"fieldId": "pk"}]}}}]}}
        flags = ("isDisDbClick", "isDisabled", "isHide", "isMoreBnt", "isProduct", "pcAndH5")
        native_model = deepcopy(source_model)
        native_model["modalSaveBnt"].update(dict.fromkeys(flags, 0))
        native_model["views"]["rows"][0]["component"]["datasource"]["pks"][0]["isPick"] = 0
        identity = {"workspaceKey": key, **{name: row[name] for name in
                    ("source_table", "source_id", "fun_id", "source_alias_id", "system_id")}}
        remote = MagicMock()
        cursor = remote.cursor.return_value.__enter__.return_value
        cursor.fetchall.return_value = [{**row, "version_mac": "v2", "source_content": json.dumps(source_model)}]

        def refresh(model):
            return self.tool("legacy-source", key=key, args=["publish-refresh"], payload={
                "workspaceKey": key, "databaseIdentity": identity, "baseVersion": "v1",
                "version": "v2", "content": json.dumps(model),
            })

        with (patch.object(legacy_source, "resolve_datasource", return_value=("fixture", {})),
              patch.object(legacy_source, "db_connect", return_value=nullcontext(remote)),
              patch.object(legacy_source, "resolve_system_scope", return_value={"system_ids": ["SYS-FIXTURE"]}),
              patch.object(legacy_source, "load_model_paths", return_value={})):
            for field in ("isDisabled", "isProduct", "isPick"):
                for value in (1, "0", False, None):
                    with self.subTest(field=field, value=value):
                        modified = deepcopy(native_model)
                        node = (modified["views"]["rows"][0]["component"]["datasource"]["pks"][0]
                                if field == "isPick" else modified["modalSaveBnt"])
                        node[field] = value
                        self.assertFalse(refresh(modified)["verified"])
            self.assertFalse(refresh({**native_model, "isDisabled": 0})["verified"])
            self.assertFalse(refresh({**native_model, "modalCancelBnt": {"isDisabled": 0}})["verified"])
            self.assertFalse(refresh({**native_model, "datasource": {"pks": [{"isPick": 0}]}})["verified"])
            modified = deepcopy(native_model)
            modified["modalSaveBnt"]["serviceEvents"]["beforeSaveScript"] = "#return(false)"
            self.assertFalse(refresh(modified)["verified"])
            self.assertEqual(original, mirror.read_bytes())
            self.assertTrue(refresh(native_model)["verified"])

        self.assertEqual(source_model, json.loads(mirror.read_text(encoding="utf-8")))
        with closing(legacy_source.connect_index_for_workspace(workspace)) as conn:
            version, = conn.execute("SELECT version_mac FROM gusen_source_record WHERE source_id=?", (source_id,)).fetchone()
            self.assertEqual("v2", version)


class DatabasePageEditorTest(LegacyDatabaseWorkspaceCase):
    def test_page_upload_preview_requires_a_content_change_beyond_number_representation(self):
        from common.database_workcopy_edit import run as edit_workcopy
        from common.page_comparison import same_database_page_value

        self.assertTrue(same_database_page_value(0, -0.0))
        self.assertFalse(same_database_page_value(1, True))
        self.assertFalse(same_database_page_value(1, "1"))
        self.assertFalse(same_database_page_value(1, 1.25))
        self.assertFalse(same_database_page_value(9007199254740993, 9007199254740992.0))
        workspace = self.register("database")
        key = workspace["workspaceKey"]
        model = {"pageId": "PG-NUMBERS", "pageType": 1, "params": {"isAutoLoad": 1.0}}
        row = {"source_table": "page", "source_id": model["pageId"], "fun_id": "", "system_id": "SYS-FIXTURE",
               "source_alias_id": model["pageId"], "source_name": "Numbers", "version_mac": "v1",
               "source_content": json.dumps(model)}
        with closing(legacy_source.connect_index_for_workspace(workspace)) as conn, conn:
            legacy_source.upsert_source(conn, row, workspace["layer"], workspace["scopeId"],
                                        workspace["projectId"], {}, {}, workspace=workspace)
        item, = self.tool("legacy-source", key=key, args=["catalog", "--type", "page"])["items"]
        identity = {field: item[field] for field in ("recordId", "sourceId", "sourcePath")}
        before = self.tool("legacy-source", key=key, args=["edit-read"], payload=identity)
        candidate = {**model, "params": {"isAutoLoad": 1}}
        saved = self.tool("legacy-source", key=key, args=["edit-save"], payload={
            **identity, "sourceHash": before["sourceHash"], "content": json.dumps(candidate),
        })
        config = gusen_hub.load_config()
        review = {**identity, "compareMirror": True}
        with self.assertRaisesRegex(ValueError, "没有 PAGE 内容变更"):
            edit_workcopy(workspace, config, "publish-preview", review)
        reopened = self.tool("legacy-source", key=key, args=["edit-read"], payload=identity)
        self.assertEqual(saved["sourceHash"], reopened["sourceHash"])

        candidate["params"]["isAutoLoad"] = False
        self.tool("legacy-source", key=key, args=["edit-save"], payload={
            **identity, "sourceHash": saved["sourceHash"], "content": json.dumps(candidate),
        })
        listed, = self.tool("legacy-source", key=key, args=["review-workcopies"])["items"]
        self.assertEqual(model["pageId"], listed["sourceId"])
        preview = self.tool("legacy-source", key=key, args=["publish-preview"], payload=review)
        self.assertEqual(json.dumps(candidate, sort_keys=True), json.dumps(json.loads(preview["content"]), sort_keys=True))

    def test_refresh_tracks_semantically_clean_workcopy_and_marks_only_both_sides_changed(self):
        workspace = self.register("database")
        key = workspace["workspaceKey"]
        model = {"pageId": "PG-DIFF", "pageType": 1, "views": [{"label": "before", "width": 2}]}
        row = {"source_table": "page", "source_id": model["pageId"], "fun_id": "", "system_id": "SYS-FIXTURE",
               "source_alias_id": model["pageId"], "source_name": "Comparison", "version_mac": "v1"}

        def refresh():
            row["source_content"] = json.dumps(model, indent=4)
            with closing(legacy_source.connect_index_for_workspace(workspace)) as conn, conn:
                legacy_source.upsert_source(conn, row, "project", workspace["scopeId"], workspace["projectId"],
                                            {}, {}, workspace=workspace)
            item, = self.tool("legacy-source", key=key, args=["catalog", "--type", "page"])["items"]
            return {field: item[field] for field in ("recordId", "sourceId", "sourcePath")}

        identity = refresh()
        copy = workspace["workcopyDir"] / identity["sourcePath"]
        copy.parent.mkdir(parents=True)
        copy.write_text(json.dumps(model, separators=(",", ":")), encoding="utf-8")
        model["views"][0]["label"] = "server update"
        row["version_mac"] = "v2"
        identity = refresh()
        self.assertEqual([], self.tool("legacy-source", key=key, args=["review-workcopies"])["items"])
        self.assertEqual([], self.tool("legacy-source", key=key, args=["local-changes"])["items"])
        opened = self.tool("legacy-source", key=key, args=["edit-read"], payload={**identity, "formatPage": True})
        self.assertEqual(json.dumps(model, sort_keys=True, indent=4) + "\n", opened["content"])

        local = {**model, "views": [{"label": "local edit", "width": 2}]}
        self.tool("legacy-source", key=key, args=["edit-save"], payload={
            **identity, "sourceHash": opened["sourceHash"], "content": json.dumps(local),
        })
        model["views"][0]["label"] = "second server update"
        row["version_mac"] = "v3"
        identity = refresh()
        conflict, = self.tool("legacy-source", key=key, args=["local-changes"])["items"]
        self.assertTrue(conflict["needsMerge"])
        self.assertEqual(local, json.loads(copy.read_text()))

    def test_default_editor_uses_page_type_and_saves_service_script_to_workcopy(self):
        workspace = self.register("database")
        key = workspace["workspaceKey"]
        service = {"pageId": "PG-SERVICE", "pageType": "0", "compScript": "#return('old')", "runInTran": 1}
        page = {"pageId": "PG-FORM", "pageType": 1, "compScript": "#return('ordinary page')", "views": []}
        legacy_page = {"pageId": "PG-LEGACY", "views": []}
        with closing(legacy_source.connect_index_for_workspace(workspace)) as conn, conn:
            for source in (service, page, legacy_page):
                raw = json.dumps(source)
                if source is service:
                    raw = json.dumps(raw)
                row = {"source_table": "page", "source_id": source["pageId"], "fun_id": "",
                       "source_alias_id": source["pageId"], "source_name": source["pageId"],
                       "source_content": raw, "system_id": "SYS-FIXTURE"}
                legacy_source.upsert_source(conn, row, "project", workspace["scopeId"],
                                            workspace["projectId"], {}, {}, workspace=workspace)
        catalog = self.tool("legacy-source", key=key, args=["catalog", "--type", "page"])
        self.assertEqual({"PG-SERVICE": "0", "PG-FORM": "1", "PG-LEGACY": None},
                         {item["sourceId"]: item.get("pageType") for item in catalog["items"]})
        identities = {item["sourceId"]: {field: item[field] for field in ("recordId", "sourceId", "sourcePath")}
                      for item in catalog["items"]}
        for source in (service, page, legacy_page):
            identity = identities[source["pageId"]]
            target = self.tool("legacy-source", key=key, args=["edit-read"],
                               payload={**identity, "resolveDefaultFragment": True})
            if source is service:
                self.assertEqual({"pointer": "/compScript", "language": "guthon-gss"}, target["defaultFragment"])
            else:
                self.assertIsNone(target["defaultFragment"])
                design = self.tool("legacy-source", key=key, args=["edit-read"], payload={**identity, "design": True})
                self.assertEqual(source["pageId"], design["model"]["pageId"])

        identity = identities[service["pageId"]]
        readonly = workspace["readonlyDir"] / identity["sourcePath"]
        original = readonly.read_bytes()
        fragment = {**identity, "pointer": "/compScript"}
        opened = self.tool("legacy-source", key=key, args=["edit-read"], payload=fragment)
        self.assertEqual(service["compScript"], opened["content"])
        changed = "#return('new')"
        self.tool("legacy-source", key=key, args=["edit-save"],
                  payload={**fragment, "sourceHash": opened["sourceHash"], "content": changed})
        self.assertEqual(changed, self.tool("legacy-source", key=key, args=["edit-read"], payload=fragment)["content"])
        saved = workspace["workcopyDir"] / identity["sourcePath"]
        self.assertEqual({**service, "compScript": changed}, json.loads(json.loads(saved.read_text(encoding="utf-8"))))
        self.assertEqual(original, readonly.read_bytes())
        self.assertEqual([{"sourceType": "page", "sourcePath": identity["sourcePath"]}],
                         [{key: item[key] for key in ("sourceType", "sourcePath")}
                          for item in self.tool("legacy-source", key=key, args=["local-changes"])["items"]])
        # A platform save may rewrite its PAGE wrapper and terminate the script with CRLF.
        synced = {**service, "pageType": 0, "compScript": changed + "\r\n", "platformProperty": True}
        row = {"source_table": "page", "source_id": service["pageId"], "fun_id": "",
               "source_alias_id": service["pageId"], "source_name": service["pageId"], "system_id": "SYS-FIXTURE",
               "source_content": json.dumps(synced), "version_mac": "synced"}
        with closing(legacy_source.connect_index_for_workspace(workspace)) as conn, conn:
            legacy_source.upsert_source(conn, row, "project", workspace["scopeId"],
                                        workspace["projectId"], {}, {}, workspace=workspace)
        self.assertEqual([], self.tool("legacy-source", key=key, args=["local-changes"])["items"])
        compared = self.tool("legacy-source", key=key, args=["edit-comparison"],
                             payload={**identity, "publicationDiff": True, "compareMirror": True})
        self.assertFalse(compared["changed"])
        located, = self.tool("legacy-source", key=key, args=["locate", "--type", "page",
                                                          "--source-id", service["pageId"]])["items"]
        meta_file = readonly.with_name("meta.json")
        metadata = json.loads(meta_file.read_text())
        self.assertEqual("0", metadata.pop("page_type"))
        meta_file.write_text(json.dumps(metadata))
        old_index, = self.tool("legacy-source", key=key, args=["locate", "--type", "page",
                                                            "--source-id", service["pageId"]])["items"]
        self.assertEqual("0", old_index["pageType"])
        fragments = self.tool("legacy-source", key=key, args=["fragments", "--record-id", str(located["recordId"])])
        self.assertEqual([], fragments["modifiedPointers"])
        self.assertEqual({**service, "compScript": changed}, json.loads(json.loads(saved.read_text(encoding="utf-8"))))


class TableSchemaExportTests(WorkspaceCase):
    def setUp(self):
        super().setUp()
        self.workspace = self.register("database")
        self.key = self.workspace["workspaceKey"]
        self.output = self.workspace["databaseDir"] / "schema"
        remote = self.enterContext(closing(sqlite3.connect(":memory:")))
        remote.row_factory = lambda cursor, row: dict(zip((column[0] for column in cursor.description), row))
        remote.executescript("""
            CREATE TABLE gdp_data_source (DATA_SOURCE_ID TEXT PRIMARY KEY);
            INSERT INTO gdp_data_source VALUES ('0001'), ('0003'), ('0004');
            CREATE TABLE gd_system (DATA_SOURCE_ID TEXT, SYSTEM_NAME TEXT, SYSTEM_ID TEXT);
            INSERT INTO gd_system VALUES ('0001', '贸易', 'SYS-TRADE'), ('0003', '合同', 'SYS-CONTRACT');
            CREATE TABLE gd_tables (TABLE_ID TEXT UNIQUE, TABLE_NAME TEXT, DATA_SOURCE_ID TEXT);
            INSERT INTO gd_tables VALUES ('REGULAR', '普通表', '0001'), ('RECOVERABLE', '历史登记', 'RETIRED'),
                ('AMBIGUOUS', '多归属', 'RETIRED'), ('CONFLICT', '归属冲突', '0003'),
                ('OUTSIDE', '其他数据源', '0004'), ('NO_FIELDS', '缺少字段', '0003');
            CREATE TABLE gd_tables_field (
                TABLE_ID TEXT, FIELD_ID TEXT, DATA_SOURCE_ID TEXT, ORDER_NO INTEGER, PKID INTEGER PRIMARY KEY
            );
            INSERT INTO gd_tables_field VALUES
                ('REGULAR','ID','0001',1,1), ('RECOVERABLE','LATER','0001',2,2), ('RECOVERABLE','ID','0001',1,3),
                ('AMBIGUOUS','F1','0001',1,4), ('AMBIGUOUS','F2','0004',2,5),
                ('CONFLICT','ID','0004',1,6), ('OUTSIDE','ID','0001',1,7), ('ORPHAN','ID','0001',1,8);
        """)

        @contextmanager
        def cursor():
            with closing(remote.cursor()) as query:
                yield SimpleNamespace(
                    execute=lambda sql, params: query.execute(sql.replace("%s", "?"), params),
                    fetchall=query.fetchall,
                )

        self.source = SimpleNamespace(cursor=cursor)
        self.enterContext(patch.object(legacy_source, "resolve_datasource", return_value=("fixture", {})))
        self.enterContext(patch.object(legacy_source, "db_connect", side_effect=lambda _: nullcontext(self.source)))
        self.enterContext(patch.object(legacy_source, "resolve_system_scope",
                                       return_value={"data_source_ids": ["0001", "0003"]}))

    def test_full_export_and_exact_refresh_use_project_field_identity(self):
        old_empty = self.output / "0003_合同" / "CONFLICT.归属冲突.json"
        old_empty.parent.mkdir(parents=True)
        old_bytes = b'{"tableId":"CONFLICT","dataSourceId":"0003","fields":[]}'
        old_empty.write_bytes(old_bytes)

        summary = self.tool("export-schema", key=self.key)
        self.assertEqual(2, summary["exported_table_count"])
        self.assertEqual(3, summary["field_count"])
        self.assertEqual({"AMBIGUOUS", "CONFLICT", "NO_FIELDS"}, {item["tableId"] for item in summary["diagnostics"]})
        metadata = json.loads((self.output / "table_metadata.json").read_text(encoding="utf-8"))
        self.assertEqual({("REGULAR", "0001"), ("RECOVERABLE", "0001")},
                         {(item["TABLE_ID"], item["DATA_SOURCE_ID"]) for item in metadata})
        self.assertFalse((self.output / "RETIRED_空").exists())
        recovered = self.output / "0001_贸易" / "RECOVERABLE.历史登记.json"
        data = json.loads(recovered.read_text(encoding="utf-8"))
        self.assertEqual("0001", data["dataSourceId"])
        self.assertEqual(["ID", "LATER"], [field["fieldId"] for field in data["fields"]])

        updated = self.tool("legacy-source", key=self.key, args=["sync-node"], payload={"sourceType": "table"})
        self.assertEqual(2, updated["changed"])
        self.assertEqual({"AMBIGUOUS", "CONFLICT", "NO_FIELDS"},
                         {item["tableId"] for item in updated["diagnostics"] if "tableId" in item})
        self.assertEqual(old_bytes, old_empty.read_bytes())
        catalog = self.tool("legacy-source", key=self.key, args=["catalog", "--type", "table"])["items"]
        keys = {item["sourceId"]: item["exportKey"] for item in catalog}
        self.assertEqual({"REGULAR", "RECOVERABLE"}, set(keys))
        before = recovered.read_bytes()
        exact = self.tool("legacy-source", key=self.key, args=["sync-node"],
                          payload={"sourceType": "table", "exportKey": keys["RECOVERABLE"]})
        self.assertEqual(1, exact["changed"])
        self.assertEqual(before, recovered.read_bytes())
        self.assertEqual(metadata, json.loads((self.output / "table_metadata.json").read_text(encoding="utf-8")))

    def test_targeted_conflict_stops_before_writing_any_schema(self):
        with self.assertRaisesRegex(ValueError, "CONFLICT.*表定义 0003，字段 0004"):
            export_table_schema_sql.export_table_schema(
                self.source, self.output, ["0001", "0003"], ["REGULAR", "CONFLICT"]
            )
        self.assertEqual([], list(self.output.rglob("*.json")))


class BillExportTests(WorkspaceCase):
    data_source = "0015"

    def setUp(self):
        super().setUp()
        self.workspace = self.register("database")
        self.key = self.workspace["workspaceKey"]
        self.legacy = legacy_bill_type_dir(self.workspace) / "0015 旧系统名.json"
        self.current = bill_type_output_dir(self.workspace) / self.legacy.name
        self.legacy.parent.mkdir(parents=True)
        self.old_export = {"dataSourceId": self.data_source, "systemName": "旧系统名", "billTypes": [
            {"billTypeCode": "BT_A", "billTypeName": "旧甲", "tableId": "T_A"},
            {"billTypeCode": "BT_B", "billTypeName": "乙", "tableId": "T_B"},
        ]}
        self.legacy.write_text(json.dumps(self.old_export, ensure_ascii=False), encoding="utf-8")
        self.old_bytes = self.legacy.read_bytes()
        self.index()

    def index(self):
        with closing(legacy_source.connect_index_for_workspace(self.workspace)) as conn, conn:
            self.assertEqual([], database_source_exports.rebuild(conn, self.workspace))

    def catalog(self):
        result = self.tool("legacy-source", key=self.key, args=["catalog", "--type", "bill-type"])
        return {item["sourceId"]: item for item in result["items"]}

    def detail(self, export_key):
        row = self.tool("legacy-source", key=self.key, args=["read", "--export-key", export_key])
        return json.loads(row["content"])

    def mock_query(self, _conn, table, ids, bill_type_codes=None):
        self.assertEqual([self.data_source], ids)
        if table == "gd_system":
            return [{"DATA_SOURCE_ID": self.data_source, "SYSTEM_NAME": "新系统名"}]
        return [{"DATA_SOURCE_ID": self.data_source, "BILL_TYPE_CODE": code,
                 "BILL_TYPE_NAME": "新甲" if code == "BT_A" else "乙", "TABLE_ID": "T_" + code[-1]}
                for code in ("BT_A", "BT_B") if not bill_type_codes or code in bill_type_codes]

    def test_previous_index_row_survives_upgrade_and_rebuild(self):
        with closing(legacy_source.connect_index_for_workspace(self.workspace)) as conn, conn:
            conn.execute("UPDATE database_source_export SET export_key='historic' WHERE source_id='BT_A'")
        self.assertEqual(self.old_export["billTypes"][0], self.detail("historic"))
        self.index()
        items = self.catalog()
        self.assertEqual({"BT_A", "BT_B"}, set(items))
        self.assertEqual(self.old_export["billTypes"][1], self.detail(items["BT_B"]["exportKey"]))
        self.assertEqual(self.old_bytes, self.legacy.read_bytes())
        self.assertFalse(self.current.exists())

    def test_filtered_command_preserves_other_bills_and_indexes_old_and_new_files(self):
        before = self.catalog()
        with (patch.object(gusen_hub, "resolve_datasource", return_value=("fixture", {})),
              patch.object(gusen_hub, "db_connect", return_value=nullcontext(object())),
              patch.object(exporter, "resolve_data_source_ids", return_value=[self.data_source]),
              patch.object(exporter, "fetch_rows", side_effect=self.mock_query)):
            result = self.tool("export-bill-type", key=self.key, args=["--bill-type-codes", "BT_A"])
        self.assertEqual(1, result["exported_bill_type_count"])
        self.assertEqual([], result["indexDiagnostics"])
        self.assertEqual(self.old_bytes, self.legacy.read_bytes())
        self.assertEqual({"BT_A", "BT_B"}, set(self.catalog()))
        self.assertEqual("新甲", self.detail(before["BT_A"]["exportKey"])["billTypeName"])
        self.assertEqual(self.old_export["billTypes"][1], self.detail(before["BT_B"]["exportKey"]))
        self.assertTrue(self.current.is_file())

    def test_exact_node_refresh_can_promote_an_old_export(self):
        items = self.catalog()
        with (patch.object(legacy_source, "resolve_datasource", return_value=("fixture", {})),
              patch.object(legacy_source, "db_connect", return_value=nullcontext(object())),
              patch.object(legacy_source, "resolve_system_scope", return_value={"data_source_ids": [self.data_source]}),
              patch.object(exporter, "fetch_rows", side_effect=self.mock_query)):
            result = self.tool("legacy-source", key=self.key, args=["sync-node"],
                               payload={"sourceType": "bill-type", "exportKey": items["BT_A"]["exportKey"]})
        self.assertEqual(1, result["changed"])
        self.assertEqual({"BT_A", "BT_B"}, set(self.catalog()))
        self.assertEqual("新甲", self.detail(items["BT_A"]["exportKey"])["billTypeName"])
        self.assertEqual(self.old_bytes, self.legacy.read_bytes())


class LegacyDatabaseUpgradeTest(WorkspaceCase):
    def test_yaml_upgrade_keeps_project_identity_and_the_old_export_catalog(self):
        directory = self.home / "config"
        unified = directory / "guthon.json"
        template = json.loads(unified.read_text(encoding="utf-8"))
        unified.unlink()
        legacy = {
            "projects.yaml": {"projects": {"old": {"name": "旧项目", "source_mode": "database"}}},
            "products.yaml": {"products": {}},
            "source-tables.yaml": {"source_tables": template["sourceTables"]},
            "sync.yaml": template["sync"],
            "datasource.yaml": {"datasource": {}},
        }
        for filename, payload in legacy.items():
            (directory / filename).write_text(json.dumps(payload, ensure_ascii=False), encoding="utf-8")
        key = "projects.old"
        old = gusen_hub.resolve_workspace(gusen_hub.load_config(), key)
        archive = legacy_bill_type_dir(old) / "0015 历史系统.json"
        archive.parent.mkdir(parents=True)
        archive.write_text('{"dataSourceId":"0015","billTypes":[{"billTypeCode":"BT_OLD","tableId":"T_OLD"}]}', encoding="utf-8")
        with closing(legacy_source.connect_index_for_workspace(old)) as conn, conn:
            database_source_exports.rebuild(conn, old)
        before = self.tool("legacy-source", key=key, args=["catalog", "--type", "bill-type"])["items"]
        plan = self.tool("configuration-upgrade", args=["plan"])
        self.assertEqual(0, plan["fromSchema"])
        self.assertEqual(3, plan["toSchema"])
        self.assertEqual("PUBLISHED", self.tool("configuration-upgrade",
            args=["apply", "--offline", "--confirm", plan["planId"]])["phase"])
        upgraded = gusen_hub.resolve_workspace(gusen_hub.load_config(), key)
        self.assertEqual(old["root"], upgraded["root"])
        self.assertEqual(old["indexPath"], upgraded["indexPath"])
        with closing(legacy_source.connect_index_for_workspace(upgraded)) as conn, conn:
            self.assertEqual([], database_source_exports.rebuild(conn, upgraded))
        after = self.tool("legacy-source", key=key, args=["catalog", "--type", "bill-type"])["items"]
        self.assertEqual(before, after)
        self.assertEqual(["BT_OLD"], [item["sourceId"] for item in after])
