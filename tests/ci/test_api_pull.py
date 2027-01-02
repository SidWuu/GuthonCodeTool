"""Full API pull through the CLI with a local, paged platform fixture."""

from contextlib import closing
from copy import deepcopy
import base64
import json
import os
import sqlite3
from unittest.mock import patch
from urllib.parse import unquote

from providers.api import cli, documents, editor_state, index, native_page, page_source, session_proxy
from providers.api.client import ApiError
from providers.api.download import BASE, SourceFile, source_file
from providers.api.progress import output_to
from providers.api.store import ApiStore, digest
from providers.api.workspace import project_metadata
from providers.source_helper import SourceHelperMcpServer
from test_provider_regressions import WorkspaceCase


class PullPlatform:
    root_url = "https://fixture.invalid/guthon"

    def __init__(self):
        self.system_name = "Fixture"
        self.functions = {
            "first": {"funId": "first", "funScript": "#return('alpha')\n"},
            "second": {"funId": "second", "funScript": "#return('beta')\n"},
        }
        self.requests = []
        self.pages = []
        self.native_pages = {}
        self.menu = []
        self.menu_error = None
        self.repeat_page = False
        self.first_page = None

    def ensure_login(self):
        pass

    @staticmethod
    def _page(functions, guid=None):
        return {"list": [{"dataSourceId": "D1", "procedureId": "P1", "subPath": "fixture",
                          "funs": functions}], "guid": guid}

    def request(self, path, params=None, *, form=None):
        self.requests.append((path, params))
        if path == "/develop/systems/apps/developSystemList.htm":
            return [{"systemId": "S1", "systemName": self.system_name, "dataSourceId": "D1"}]
        if path == "/develop/systems/datasource/list.htm":
            return [{"dataSourceId": "D1"}]
        if path == BASE + "getProcedures.htm":
            self.first_page = self._page(list(self.functions.values())[:1], "fixture-next")
            return self.first_page
        if path == BASE + "getNextPage.htm" and params == {"guid": "fixture-next"}:
            return self.first_page if self.repeat_page else self._page(list(self.functions.values())[1:])
        if path == BASE + "getProcFun.htm" and params["procedureId"] == "P1":
            return {"item": self.functions[params["funId"]]}
        if path == "/develop/dev/models/config/getConfigs.htm" and form == {
            "systemId": "S1", "tempId": "", "flName": "",
        }:
            return []
        if path == BASE + "getModulePages.htm":
            return self.pages
        if path == BASE + "getModulePage.htm":
            return {"item": next(page for page in self.pages if page["pageId"] == params["pageId"])}
        if path == page_source.READ:
            return self.native_pages[form["pageId"]]
        if path == BASE + "getModuleTree.htm":
            if self.menu_error is not None:
                raise self.menu_error
            return {"list": self.menu}
        if path in {BASE + endpoint for endpoint in ("getSystemScripts.htm", "getTables.htm", "getViews.htm")}:
            return []
        raise AssertionError(f"Unexpected platform request {path}")


class InterruptedAtIndex(BaseException):
    """Simulate process exit without the normal recoverable error handler."""


class ApiFullPullTest(WorkspaceCase):
    def setUp(self):
        super().setUp()
        self.workspace = self.register("api")
        self.key = self.workspace["workspaceKey"]
        self.platform = PullPlatform()
        self.tool("api", key=self.key, args=["configure"], payload={
            "serverUrl": self.platform.root_url, "systemIds": ["S1"], "dataSourceIds": ["D1"],
            "allSystems": False, "includeProjectFiles": False,
        })
        self.store = ApiStore(self.workspace)

    def api(self, action, payload=None):
        with patch("providers.api.cli.client_for", return_value=self.platform):
            return self.tool("api", key=self.key, args=[action], payload=payload)

    def mcp_tool(self, server, name, **arguments):
        with patch("providers.api.cli.client_for", return_value=self.platform):
            return server.handle({
                "jsonrpc": "2.0", "id": 1, "method": "tools/call",
                "params": {"name": name, "arguments": {"workspaceKey": self.key, **arguments}},
            })["result"]["structuredContent"]

    def test_pull_merges_single_replacements_without_duplicating_repeated_lines(self):
        self.platform.functions["first"]["funScript"] = "a();\na();\na();\n"
        self.api("pull")
        path = self.path("first")
        (self.store.root / path).write_bytes(b"local();\na();\na();\n")
        remote = self.platform.functions["first"]["funScript"] = "a();\nremote();\na();\n"
        result = self.api("pull")
        self.assertTrue(result["complete"])
        self.assertEqual(self.store.baseline(path), remote)
        self.assertEqual((self.store.root / path).read_bytes(), b"local();\nremote();\na();\n")

    def test_pull_does_not_double_an_insertion_at_a_repeated_line_boundary(self):
        self.platform.functions["first"]["funScript"] = "a();\nend();\n"
        self.api("pull")
        path = self.path("first")
        local = b"a();\nb();\nend();\n"
        (self.store.root / path).write_bytes(local)
        self.platform.functions["first"]["funScript"] = "a();\na();\nb();\nend();\n"
        result = self.api("pull")
        self.assertEqual([item["path"] for item in result["conflicts"]], [path])
        self.assertEqual((self.store.root / path).read_bytes(), local)

    def test_pull_keeps_one_file_signature_when_the_first_line_is_inserted(self):
        self.platform.functions["first"]["funScript"] = "A"
        self.api("pull")
        path = self.path("first")
        local = self.store.root / path
        local.write_bytes("\ufeffX\r\nA".encode())
        self.platform.functions["first"]["funScript"] = "\ufeffR"
        self.assertTrue(self.api("pull")["complete"])
        self.assertEqual(local.read_bytes(), "\ufeffX\r\nR".encode())
        self.assertEqual(self.store.baseline(path), "\ufeffR")

    def test_pull_preserves_both_sides_when_a_carriage_return_would_absorb_a_blank_line(self):
        self.platform.functions["first"]["funScript"] = "a();\nb();\nz();\n"
        self.api("pull")
        path = self.path("first")
        local = b"a();\rb();\nz();\n"
        (self.store.root / path).write_bytes(local)
        remote = self.platform.functions["first"]["funScript"] = "a();\n\nz();\n"
        result = self.api("pull")
        self.assertEqual([item["path"] for item in result["conflicts"]], [path])
        self.assertEqual((self.store.root / path).read_bytes(), local)
        self.assertEqual(self.store.conflict(path)["remote"], remote)

    def test_metadata_summary_counts_the_same_sources_as_scm_with_module_parameters(self):
        self.api("pull")
        for name in ("first", "second"):
            (self.store.root / self.path(name)).write_text("edited\n", encoding="utf-8")
        scan = self.api("status", {"changesOnly": True})
        self.assertEqual(scan["summary"]["sourceCount"], 3)
        self.assertEqual(scan["summary"]["uploadableCount"], 2)
        with patch.object(ApiStore, "status", side_effect=AssertionError("unexpected checkout scan")):
            summary = self.api("status", {"summaryOnly": True, "changesOnly": True})
        self.assertEqual(summary["summary"]["sourceCount"], scan["summary"]["sourceCount"])

    def test_metadata_count_matches_scope_for_project_files_and_unselected_systems(self):
        self.api("pull")
        self.store.publish([SourceFile("otherconfig/info.txt", "demo", "public", {})],
                           locked_scope={"systemIds": {"S1"}, "dataSourceIds": {"D1"}, "includeProjectFiles": True})
        for systems, project_files, expected in ((set(), False, 2), (set(), True, 3),
                                                 ({"S1"}, False, 3), ({"S1"}, True, 4)):
            scope = {"systemIds": systems, "dataSourceIds": {"D1"}, "includeProjectFiles": project_files}
            with self.subTest(scope=scope), patch("providers.api.store.active_scope", return_value=scope):
                self.assertEqual(sum(row["inScope"] for row in self.store.status()), expected)
                self.assertEqual(self.store.registered_count(), expected)

    def test_scope_noop_does_not_create_pending_state_or_rebuild_the_index(self):
        original = self.api("pull")
        settings = {"systemIds": ["S1"], "dataSourceIds": ["D1"], "allSystems": False}
        saved = self.api("scope-save", settings)
        self.assertFalse(saved["changed"])
        self.assertIsNone(saved["pendingScope"])
        self.assertFalse((self.store.directory / "pending-scope.json").exists())
        self.platform.requests.clear()
        result = self.api("pull")
        self.assertTrue(self.platform.requests)
        self.assertEqual(result["index"]["indexGeneration"], original["index"]["indexGeneration"])

    def test_toolhost_does_not_report_an_unconfirmed_scope_as_saved_to_legacy_clients(self):
        from pathlib import Path
        import subprocess
        import sys

        self.api("pull")
        pending = self.api("scope-save", {"allSystems": True, "systemIds": [], "dataSourceIds": ["D1"]})
        self.assertTrue(pending["pendingScope"]["allSystems"])
        record = self.store.directory / "pending-scope.json"
        before = record.read_bytes()
        selected = {"allSystems": False, "systemIds": ["S1"], "dataSourceIds": []}
        preview = self.api("scope-save", selected)
        self.assertTrue(preview["requiresConfirmation"])
        requests = {
            "legacy": selected,
            "explicit-preview": {**selected, "previewOnly": True},
            "revision": {**selected, "expectedRevision": pending["scopeRevision"]},
        }
        frames = [
            {"id": key, "command": "api", "args": ["scope-save", "--stdin"],
             "workspaceKey": self.key, "requestKind": "write", "input": payload}
            for key, payload in requests.items()
        ]
        script = Path(__file__).resolve().parents[2] / "scripts" / "guthon_tool.py"
        process = subprocess.run(
            [sys.executable, "-B", str(script), "serve", "--stdio", "--home", str(self.home)],
            input="".join(json.dumps(frame) + "\n" for frame in frames),
            text=True, encoding="utf-8", capture_output=True, timeout=30, check=True,
        )
        messages = [json.loads(line) for line in process.stdout.splitlines()]
        results = {row["id"]: row for row in messages if row["type"] == "result"}
        self.assertEqual(results.keys(), requests.keys())
        self.assertFalse(results["legacy"]["ok"])
        error = results["legacy"]["error"]
        self.assertEqual(error["code"], "API_SCOPE_CONFIRMATION_REQUIRED")
        self.assertIn("未保存", error["message"])
        for name in ("explicit-preview", "revision"):
            self.assertTrue(results[name]["ok"])
            self.assertTrue(results[name]["result"]["requiresConfirmation"])
            self.assertEqual(results[name]["result"]["impactHash"], preview["impactHash"])
        self.assertEqual(record.read_bytes(), before)
        self.assertEqual(self.api("status")["settings"]["dataSourceIds"], ["D1"])

    def test_first_scope_can_continue_with_its_own_revision_only(self):
        form = self.api("systems", {"forScope": True})
        selection = {"systemIds":["S1"], "dataSourceIds":["D1"], "allSystems":False,
                     "associations":{"S1":"D1"}, "expectedRevision":form["scopeRevision"]}
        saved = self.api("scope-save", selection)
        self.assertTrue(saved["changed"])
        self.assertFalse(self.store.path.exists())
        self.platform.requests.clear()
        with self.assertRaisesRegex(ApiError, "范围已变化"):
            self.api("pull", {"expectedRevision": form["scopeRevision"]})
        self.assertFalse(self.platform.requests)
        self.assertTrue(self.api("pull", {"expectedRevision": saved["scopeRevision"]})["complete"])
        self.assertEqual("#return('alpha')\n", self.store.read(self.path("first"))["content"])

    def test_scope_revisions_preserve_pending_intent_and_reject_stale_forms(self):
        self.api("pull")
        form = self.api("systems", {"forScope": True})
        revision = form["scopeRevision"]
        wider = {"systemIds": ["S1"], "dataSourceIds": ["D1", "D2"], "allSystems": False}
        self.assertTrue(self.api("scope-save", {**wider, "expectedRevision": revision})["changed"])
        path = self.store.directory / "pending-scope.json"
        original = path.read_bytes(), path.stat().st_mtime_ns
        self.assertFalse(self.api("scope-save", {**wider, "dataSourceIds": ["D2", "D1"]})["changed"])
        with self.assertRaisesRegex(ApiError, "范围已变化"):
            self.api("scope-save", {**wider, "expectedRevision": revision})
        self.assertEqual((path.read_bytes(), path.stat().st_mtime_ns), original)
        current = self.api("systems", {"forScope": True})
        restore = {"expectedRevision": current["scopeRevision"], "systemIds": ["S1"], "dataSourceIds": ["D1"],
                   "allSystems": False}
        preview = self.api("scope-save", restore)
        self.assertTrue(preview["requiresConfirmation"])
        self.assertEqual(path.read_bytes(), original[0])
        result = self.api("scope-save", {**restore, "impactHash": preview["impactHash"]})
        self.assertIsNone(result["pendingScope"])
        self.assertFalse(path.exists())

    def test_scope_catalog_reads_do_not_publish_new_mappings_or_silently_apply_them(self):
        self.api("pull")
        original = project_metadata(self.workspace)
        original_request = self.platform.request

        def changed_mapping(endpoint, params=None, *, form=None):
            if endpoint.endswith("developSystemList.htm"):
                return [{"systemId": "S1", "dataSourceId": "D2"}]
            return original_request(endpoint, params, form=form)

        with patch.object(self.platform, "request", side_effect=changed_mapping):
            rows = self.api("systems", {"forScope": True})
            self.assertEqual(rows["systems"][0]["dataSourceId"], "D2")
            self.assertEqual(project_metadata(self.workspace), original)
            payload = {"systemIds": ["S1"], "allSystems": False, "dataSourceIds": ["D1"],
                       "expectedRevision": rows["scopeRevision"], "associations": {"S1": "D2"}}
            preview = self.api("scope-save", payload)
            self.assertTrue(preview["requiresConfirmation"])
            self.assertEqual(preview["changedSystems"], ["S1"])
            self.assertFalse((self.store.directory / "pending-scope.json").exists())
            self.api("scope-save", {**payload, "impactHash": preview["impactHash"]})
        with self.assertRaisesRegex(ApiError, "关联已变化"):
            self.api("pull")
        self.assertEqual(project_metadata(self.workspace), original)
        self.assertTrue(self.api("status")["pendingScope"])

    def test_scope_exit_blocks_an_unverified_save_even_if_the_working_file_is_clean(self):
        from providers.api.scope_selection import snapshot
        self.api("pull")
        path = self.path("first")
        self.store._receipt({"operationId":"pending","kind":"upload","stage":"PARTIAL",
                             "paths":[path],"results":[{"stage":"UNKNOWN","path":path}]})
        with self.assertRaisesRegex(ApiError, "待核对"):
            snapshot(self.workspace, self.store,
                     {"allSystems":False,"systemIds":["S2"],"dataSourceIds":[],"includeProjectFiles":False},
                     {"S2":"D2"})
        self.assertTrue((self.store.root / path).is_file())

    def test_scope_corrupt_pending_is_reported_and_preserved(self):
        self.api("pull")
        record = self.store.directory / "pending-scope.json"
        for content in ('{', '{}', '{"serverUrl":null}', json.dumps({"serverUrl":self.platform.root_url,"settings":{}})):
            record.write_text(content, encoding="utf-8")
            with self.assertRaisesRegex(ApiError, "待应用"):
                self.api("pull")
            self.assertEqual(record.read_text(encoding="utf-8"), content)

    def test_readonly_export_stays_readonly_on_a_windows_sharing_violation(self):
        import stat
        from providers.api import scope_selection as scope

        path = self.home / "readonly.gss"
        path.write_bytes(b"fixture")
        path.chmod(0o400)
        mode = stat.S_IMODE(path.stat().st_mode)
        expected = {"readonly": True, "identity": scope._file_identity(path.stat())}

        def locked(target):
            self.assertTrue(target.stat().st_mode & stat.S_IWUSR)
            raise PermissionError("in use")

        with patch.object(scope, "os", wraps=os) as windows, patch.object(type(path), "unlink", locked):
            windows.name = "nt"
            with self.assertRaises(PermissionError):
                scope._remove_backed_up(path, expected, mode)
        self.assertEqual(stat.S_IMODE(path.stat().st_mode), mode)
        self.assertEqual(path.read_bytes(), b"fixture")
        path.chmod(0o600)

    def _prepare_scope_exit(self):
        self.api("pull")
        targets = [self.path(name).replace("datasources/D1/", "datasources/D2/") for name in ("first","second")]
        for name, path in zip(("first","second"), targets):
            source = self.path(name)
            with closing(sqlite3.connect(self.store.path)) as conn, conn:
                conn.execute("INSERT INTO source SELECT ?,content,metadata,readonly FROM source WHERE path=?",
                             (path, source))
            target = self.store.root / path
            target.parent.mkdir(parents=True, exist_ok=True)
            target.write_bytes((self.store.root / source).read_bytes())
        originals = {p: (self.store.root / p).read_bytes() for p in targets}
        selection = {"systemIds": ["S1"], "dataSourceIds": [], "allSystems": False}
        return targets, originals, selection

    def test_direct_scope_failure_preserves_intent_before_first_backup(self):
        from providers.api import scope_selection
        from providers.api.workspace import settings

        targets, originals, selection = self._prepare_scope_exit()
        before = settings(self.workspace)
        preview = self.api("scope-save", {**selection, "previewOnly": True})
        with patch("providers.api.sync.client_for", return_value=self.platform), \
                patch.object(scope_selection, "atomic_bytes", side_effect=OSError("backup unavailable")):
            failed = self.api("scope-apply", {"settings": selection, "impactHash": preview["impactHash"]})
        self.assertEqual((failed["failedStage"], failed["complete"]), ("CLEANUP", False))
        self.assertEqual(settings(self.workspace), before)
        self.assertEqual(self.api("status")["pendingScope"]["dataSourceIds"], [])
        for path in targets:
            self.assertEqual((self.store.root / path).read_bytes(), originals[path])
        with self.assertRaisesRegex(ApiError, "重新预览"):
            self.api("pull")
        preview = self.api("scope-save", selection)
        self.assertTrue(preview["requiresConfirmation"])
        self.assertEqual(preview["excludedPaths"], targets)
        saved = self.api("scope-save", {**selection, "impactHash": preview["impactHash"]})
        self.assertTrue(self.api("pull", {"expectedRevision": saved["scopeRevision"]})["complete"])
        self.assertIsNone(self.api("status")["pendingScope"])
        self.assertFalse(any((self.store.root / p).exists() for p in targets))

    def test_scope_lookup_recovers_verified_backups_if_final_receipt_is_unwritable(self):
        from pathlib import Path

        targets, originals, selection = self._prepare_scope_exit()
        preview = self.api("scope-save", selection)
        self.api("scope-save", {**selection, "impactHash": preview["impactHash"]})
        replace = os.replace
        failed = []

        def full_disk(src, dst, **kwargs):
            path = Path(dst)
            if path.is_relative_to(self.store.directory / "operations") and (
                    failed or path.suffix == ".bin" and any(path.parent.glob("*.bin"))):
                failed.append(path)
                raise OSError(28, "operation storage full")
            return replace(src, dst, **kwargs)

        with patch.object(os, "replace", side_effect=full_disk):
            with self.assertRaisesRegex(OSError, "storage full"):
                self.api("pull")
        identifier = failed[0].parent.parent.name
        self.assertEqual(failed[-1].name, "record.json")
        raw = failed[-1].read_bytes()
        self.assertFalse(json.loads(raw)["complete"])
        for row in (self.api("operation", {"operationId": identifier}),
                    next(r for r in self.store.history() if r["operationId"] == identifier)):
            self.assertFalse(row["complete"])
            self.assertEqual(row["cleanup"]["removedPaths"], targets[:1])
            self.assertEqual(row["cleanup"]["removedCount"], 1)
            self.assertEqual(Path(row["cleanup"]["backupPath"]), failed[0].parent)
        self.assertEqual(failed[-1].read_bytes(), raw)
        self.assertEqual((self.store.root / targets[1]).read_bytes(), originals[targets[1]])
        self.assertTrue(self.api("status")["pendingScope"])

    def test_interrupted_scope_cleanup_can_be_reconfirmed_without_losing_first_backup(self):
        from pathlib import Path
        from providers.api import scope_selection

        targets, originals, selection = self._prepare_scope_exit()
        preview = self.api("scope-save", selection)
        saved = self.api("scope-save", {**selection, "impactHash":preview["impactHash"]})
        backup = scope_selection.atomic_bytes
        def fail_second(path, content):
            if content == originals[targets[1]]:
                raise OSError("fixture full disk")
            return backup(path, content)
        with patch.object(scope_selection, "atomic_bytes", side_effect=fail_second):
            result = self.api("pull", {"expectedRevision":saved["scopeRevision"]})
        self.assertFalse(result["complete"])
        self.assertEqual(result["failedStage"], "CLEANUP")
        self.assertEqual(result["cleanup"]["removedPaths"], targets[:1])
        self.assertTrue(self.api("status")["pendingScope"])
        with self.assertRaisesRegex(ApiError, "重新预览"):
            self.api("pull")
        self.assertEqual((self.store.root / targets[1]).read_bytes(), originals[targets[1]])
        preview = self.api("scope-save", selection)
        self.assertTrue(preview["requiresConfirmation"])
        saved = self.api("scope-save", {**selection, "impactHash":preview["impactHash"]})
        finished = self.api("pull", {"expectedRevision":saved["scopeRevision"]})
        self.assertTrue(finished["complete"])
        self.assertIsNone(self.api("status")["pendingScope"])
        for report, path in zip([result,finished], targets):
            folder = Path(report["cleanup"]["backupPath"])
            row = json.loads((folder / "manifest.ndjson").read_text(encoding="utf-8"))
            self.assertEqual((folder / row["backupFile"]).read_bytes(), originals[path])
            self.assertEqual(row["path"], path)
            self.assertFalse((self.store.root / path).exists())

    def test_reading_systems_cannot_retarget_an_existing_checkout(self):
        self.api("pull")
        before = project_metadata(self.workspace)
        with patch.object(self.platform, "request", return_value=[{"systemId":"S1","dataSourceId":"D2"}]):
            self.assertEqual(self.api("systems")["systems"][0]["dataSourceId"], "D2")
        self.assertEqual(project_metadata(self.workspace), before)

    def test_scope_cleanup_removes_old_and_new_excluded_baselines(self):
        from providers.api.direct_edit import changed_files

        self.api("pull")
        active = self.store.status()[0]["path"]
        old = active.replace("datasources/D1/", "datasources/D2/")
        clean = active.replace("datasources/D1/", "datasources/D3/")
        self.assertNotEqual(old, active)
        with closing(sqlite3.connect(self.store.path)) as conn, conn:
            for path in (old, clean):
                conn.execute("INSERT INTO source SELECT ?,content,metadata,readonly FROM source WHERE path=?",
                             (path, active))
        target = self.store.root / clean
        target.parent.mkdir(parents=True, exist_ok=True)
        original = self.store.root / active
        target.write_bytes(original.read_bytes())
        missing = self.store.root / old
        self.assertNotIn(str(missing), changed_files(self.workspace))
        missing.mkdir(parents=True)
        self.assertIn(str(missing), changed_files(self.workspace))
        missing.rmdir()
        scope = {"systemIds": ["S1"], "dataSourceIds": [], "allSystems": False}
        with patch("providers.api.sync.client_for", return_value=self.platform):
            review = self.api("scope-save", {**scope, "previewOnly": True})
            self.assertTrue(review["requiresConfirmation"])
            self.assertEqual(set(review["excludedPaths"]), {old, clean})
            self.assertTrue(target.exists())
            with self.assertRaisesRegex(ApiError, "确认"):
                self.api("scope-apply", {"settings": scope})
            target.write_bytes(b"local change")
            with self.assertRaisesRegex(ApiError, "本地修改"):
                self.api("scope-save", {**scope, "impactHash": review["impactHash"]})
            target.write_bytes(original.read_bytes())
            review = self.api("scope-save", {**scope, "previewOnly": True})
            result = self.api("scope-apply", {"settings": scope, "impactHash": review["impactHash"]})
        self.assertEqual(1, result["cleanup"]["removedCount"])
        self.assertTrue((self.store.directory / "operations" / result["operationId"] / "cleanup/manifest.ndjson").is_file())
        self.assertFalse(target.exists())
        self.assertTrue(original.exists())
        self.assertFalse({old, clean} & {row["path"] for row in self.store.status()})
        original.unlink()
        self.assertIn(str(original), changed_files(self.workspace))

    def test_index_catalog_tree_batch_keeps_a_continuation_when_meeting_its_byte_budget(self):
        self.api("pull")
        original = self.api("catalog")["objects"]
        self.assertGreaterEqual(len(original), 2)
        with patch.object(index, "_TREE_CATALOG_PAGE_BYTES", 1):
            first = self.api("catalog", {"tree": True, "limit": 500})
        self.assertEqual([original[0]], first["objects"])
        self.assertEqual(1, first["nextOffset"])
        self.assertEqual(500, first["treePageSize"])
        remainder = self.api("catalog", {"tree": True, "limit": 500, "offset": first["nextOffset"]})
        self.assertEqual(original, first["objects"] + remainder["objects"])
        self.assertIsNone(remainder["nextOffset"])

    def test_platform_receipts_separate_acknowledgement_from_function_readback(self):
        path = "datasources/D1/tables/T.json"
        self.store.publish([SourceFile(path, "{}", "table", {"dataSourceId": "D1", "tableId": "T", "pkid": 7})])
        original = self.platform.request
        saves = []

        def request(endpoint, params=None, *, form=None):
            if endpoint == BASE + "getProcedures.htm":
                return self.platform._page(list(self.platform.functions.values()))
            if form is None:
                return original(endpoint, params)
            saves.append(endpoint)
            if endpoint.endswith("/saveFunInfo.htm"):
                self.platform.functions["new"] = {"funId": "new", "funScript": "#return(9)"}
            return {"accepted": True}

        with patch.object(self.platform, "request", side_effect=request):
            for action, args in (
                ("platform-request", {"path": "/develop/example.htm", "method": "POST"}),
                ("sync-database", {"path": path}),
                ("create-function", {"dataSourceId": "D1", "procedureId": "P1", "funId": "new",
                                     "funName": "New", "isTran": False, "isReturn": True}),
            ):
                with self.subTest(action=action):
                    payload = {**args, "confirm": True, "idempotencyKey": action}
                    result = self.api(action, payload)
                    op = result["operationId"]
                    if action == "create-function":
                        self.assertEqual(self.store.read(result["path"])["sourceHash"], result["afterHash"])
                        expected = ("REMOTE_READBACK_VERIFIED", "VERIFIED", "VERIFIED", "VERIFIED")
                    else:
                        expected = ("PLATFORM_ACKNOWLEDGED", "ACKNOWLEDGED", "ACKNOWLEDGED", "NOT_PERFORMED")
                    if action == "sync-database":
                        self.assertEqual(result["databaseVerification"], "NOT_PERFORMED")
                    for record in (result, self.store.operation(op), self.api("operation", {"operationId": op}),
                                   self.api("operation", {"idempotencyKey": action}), self.api(action, payload)):
                        self.assertEqual(tuple(record[k] for k in ("stage", "receiptStatus", "platformResult", "readbackStatus")), expected)
                        self.assertEqual(record["dispatchStatus"], "ACKNOWLEDGED")
                        self.assertEqual(record["mutation"], "WRITE_STARTED")
                        self.assertEqual(record["operationId"], op)
        self.assertEqual(len(saves), 3)

    def test_platform_lookup_corrects_old_pending_fields_without_rewriting_history(self):
        record = {"workspaceKey": self.key, "operationId": "c" * 32, "kind": "platform-request",
                  "stage": "PLATFORM_ACKNOWLEDGED", "receiptStatus": "PENDING", "dispatchStatus": "DISPATCHED",
                  "platformResult": "UNKNOWN", "localWrite": "NOT_STARTED", "readbackStatus": "PENDING",
                  "mutation": "WRITE_STARTED"}
        self.store._receipt(record)
        found = self.api("operation", {"operationId": record["operationId"]})
        self.assertEqual(found["receiptStatus"], "ACKNOWLEDGED")
        self.assertEqual(found["platformResult"], "ACKNOWLEDGED")
        self.assertEqual(found["readbackStatus"], "NOT_PERFORMED")
        self.assertFalse(found["mutationRetried"])
        recent = next(row for row in self.store.history() if row["operationId"] == record["operationId"])
        for field in ("receiptStatus", "platformResult", "readbackStatus"):
            self.assertEqual(recent[field], found[field])
        self.assertEqual(self.store.operation(record["operationId"]), record)
        self.assertFalse(self.platform.requests)

    def test_platform_lost_response_keeps_original_operation_for_nexus(self):
        from common.command_errors import error_payload

        payload = {"path": "/develop/example.htm", "method": "POST", "idempotencyKey": "lost", "confirm": True}
        with (patch.object(cli, "client_for", return_value=self.platform),
              patch.object(self.platform, "request", side_effect=ApiError("API_CONNECTION_FAILED", "lost")) as send):
            with self.assertRaises(ApiError) as raised:
                cli.execute(self.workspace, "platform-request", payload)
            found = self.api("operation", {"idempotencyKey": "lost"})
            self.assertEqual(found["stage"], "UNKNOWN")
            self.assertEqual(found["mutation"], "WRITE_STARTED")
            self.assertEqual(found["receiptStatus"], "UNKNOWN")
            self.assertEqual(found["readbackStatus"], "UNKNOWN")
            self.assertEqual(error_payload(raised.exception)["details"]["operationId"], found["operationId"])
            send.assert_called_once()

    def test_reviewed_upload_mcp_session_cli_fallback_and_lost_save_response(self):
        server = SourceHelperMcpServer(self.home, "fixture", enable_platform_tools=True)
        server.handle({"jsonrpc": "2.0", "id": 1, "method": "initialize",
                       "params": {"protocolVersion": "2025-06-18"}})
        server.handle({"jsonrpc": "2.0", "method": "notifications/initialized"})
        options = {"operationId": "a" * 32, "paths": ["pending.gss"],
                   "expectedHashes": {"pending.gss": "b" * 64}, "confirm": True}
        missing = self.mcp_tool(server, "api_upload_sources", **options)
        self.assertEqual(missing["error"]["code"], "API_MCP_SESSION_REQUIRED")
        self.assertFalse(self.platform.requests)

        self.api("pull")
        path = next(item["path"] for item in self.store.status() if item["path"].endswith("/first.gss"))
        unrelated_path = next(item["path"] for item in self.store.status() if item["path"].endswith("/second.gss"))
        submitted = "#return('reviewed')\n"
        (self.store.root / path).write_text(submitted, encoding="utf-8")
        (self.store.root / unrelated_path).write_text("#return('unrelated')\n", encoding="utf-8")
        options.update(paths=[path], expectedHashes={path: digest(submitted)})
        original_request = self.platform.request
        saves = []
        readback_ready = False

        def request(endpoint, params=None, *, form=None):
            if endpoint.endswith("/commitProcFun.htm"):
                saves.append(dict(form))
                operation_id = options["operationId"] if form["funId"] == "first" else "f" * 32
                self.assertEqual(self.store.operation(operation_id)["results"][0]["stage"], "REMOTE_REQUEST_STARTED")
                self.platform.functions[form["funId"]]["funScript"] = base64.b64decode(unquote(form["base64"])).decode()
                raise ApiError("API_CONNECTION_FAILED", "合成平台保存后断开应答")
            if saves and endpoint == BASE + "getProcFun.htm" and not readback_ready:
                raise ApiError("API_CONNECTION_FAILED", "合成平台回读暂时不可用")
            return original_request(endpoint, params, form=form)

        def nexus_session(home, key, action, payload):
            from common import gusen_hub
            self.assertEqual((home, key), (self.home, self.key))
            # The ToolHost resolves the current registration after configure.
            return cli.execute(gusen_hub.resolve_workspace(gusen_hub.load_config(), key), action, payload)

        with patch.object(self.platform, "request", side_effect=request), patch.object(
            session_proxy, "execute", side_effect=nexus_session
        ) as delegate:
            pending = self.mcp_tool(server, "api_upload_sources", **options)
            self.assertFalse(pending["ok"])
            self.assertEqual(pending["data"]["results"][0]["stage"], "UNKNOWN")
            duplicate = self.api("upload-reviewed", options)
            self.assertEqual(duplicate["operationId"], options["operationId"])
            self.assertEqual(duplicate["results"][0]["stage"], "UNKNOWN")
            with self.assertRaisesRegex(ApiError, "待核对的原操作"):
                self.api("upload", {"paths": [path], "confirm": True})
            replay = self.mcp_tool(server, "api_upload_sources", **options)
            self.assertEqual(replay["data"], pending["data"])
            changed = self.mcp_tool(server, "api_upload_sources", **{
                **options, "expectedHashes": {path: "c" * 64},
            })
            self.assertEqual(changed["error"]["code"], "API_UPLOAD_OPERATION_MISMATCH")
            original = self.mcp_tool(server, "source_status", action="get_api_operation",
                                     args={"operationId": options["operationId"]})
            self.assertEqual(original["data"]["paths"], [path])
            readback_ready = True
            verified = self.mcp_tool(server, "api_verify_source_upload", operationId=options["operationId"])
            self.assertTrue(verified["ok"])
            self.assertFalse(verified["data"]["mutationRetried"])
            self.assertEqual([call.args[2] for call in delegate.call_args_list],
                             ["upload-reviewed", "verify-upload"])

        self.assertEqual(len(saves), 1)
        self.assertEqual(self.store.baseline(path), submitted)
        self.assertEqual(self.store.read(unrelated_path)["content"], "#return('unrelated')\n")
        self.assertEqual(self.platform.functions["second"]["funScript"], "#return('beta')\n")

        # A later, independently approved file can use the same backend directly from the CLI.
        with patch.object(self.platform, "request", side_effect=request):
            fallback = self.api("upload-reviewed", {
                "operationId": "f" * 32, "paths": [unrelated_path], "confirm": True,
                "expectedHashes": {unrelated_path: self.store.read(unrelated_path)["sourceHash"]},
            })
        self.assertTrue(fallback["complete"], fallback)
        self.assertEqual([form["funId"] for form in saves], ["first", "second"])

    def test_verify_procedure_upload_preserves_submitted_newlines_and_rejects_tampering(self):
        self.api("pull")
        path = next(row["path"] for row in self.store.status() if row["path"].endswith("/first.gss"))
        for index, endings in enumerate((("\n", "\n"), ("\r\n", "\r\n"), ("\r\n", "\n")), 1):
            with self.subTest(endings=endings):
                submitted = f"#set($n = {index}){endings[0]}#return($n){endings[1]}"
                self.platform.functions["first"]["funScript"] = submitted
                (self.store.root / path).write_bytes(submitted.encode("utf-8"))
                operation_id = f"{index:032x}"
                self.store._receipt({
                    "operationId": operation_id, "kind": "upload", "stage": "PARTIAL",
                    "paths": [path], "results": [{"path": path, "stage": "UNKNOWN",
                                                  "submittedHash": digest(submitted)}],
                })
                folder = self.store.directory / "operations" / operation_id
                original = folder / ("submitted-" + digest(path) + ".txt")
                baseline = self.store.baseline(path)
                original.write_bytes((submitted + "changed").encode("utf-8"))
                with self.assertRaisesRegex(ApiError, "提交记录正文与哈希不一致"):
                    self.api("verify-upload", {"operationId": operation_id})
                self.assertEqual(self.store.baseline(path), baseline)
                self.assertEqual(self.store.operation(operation_id)["results"][0]["stage"], "UNKNOWN")

                original.write_bytes(submitted.encode("utf-8"))
                result = self.api("verify-upload", {"operationId": operation_id})
                self.assertEqual(result["results"][0]["stage"], "REMOTE_READBACK_VERIFIED")
                self.assertEqual(result["results"][0]["remoteHash"], digest(submitted))
                self.assertFalse(result["mutationRetried"])
                self.assertEqual(self.store.baseline(path), submitted)
        self.assertFalse(any(path.endswith("/commitProcFun.htm") for path, _ in self.platform.requests))

    def test_mcp_review_covers_source_and_workspace_across_pagination_and_delegation(self):
        from common import gusen_hub
        server = SourceHelperMcpServer(self.home, "fixture", enable_platform_tools=True)
        server.handle({"jsonrpc": "2.0", "id": 1, "method": "initialize",
                       "params": {"protocolVersion": "2025-06-18"}})
        server.handle({"jsonrpc": "2.0", "method": "notifications/initialized"})
        self.api("pull")
        path = self.path("first")
        (self.store.root / path).write_bytes(b"edited();\n")

        def read(**options):
            result = self.mcp_tool(server, "source_read", action="read_source", args={"path": path, **options})
            self.assertTrue(result["ok"], result.get("error"))
            return result["data"]

        self.assertNotIn("reviewHash", read())
        start = read(forUpload=True, maxChars=3)
        end = read(forUpload=True, offset=start["nextOffset"])
        self.assertEqual(start["reviewHash"], end["reviewHash"])
        self.assertEqual(start["reviewHash"], self.api("read", {"path": path, "forUpload": True})["reviewHash"])
        approval = {"operationId": "e" * 32, "paths": [path], "confirm": True,
                    "expectedHashes": {path: start["sourceHash"]}, "reviewHashes": {path: start["reviewHash"]}}
        self.api("configure", {"includeProjectFiles": True})
        self.assertEqual(read()["sourceHash"], start["sourceHash"])
        saves = self.procedure_upload()

        def delegate(home, key, action, payload):
            self.assertEqual(payload["reviewHashes"], approval["reviewHashes"])
            return cli.execute(gusen_hub.resolve_workspace(gusen_hub.load_config(), key), action, payload)

        with patch.object(session_proxy, "execute", side_effect=delegate):
            stale = self.mcp_tool(server, "api_upload_sources", **approval)
            self.assertEqual(stale["error"]["code"], "API_SOURCE_STALE")
            self.assertFalse(saves)
            approval.update(operationId="f" * 32, reviewHashes={path: read(forUpload=True)["reviewHash"]})
            result = self.mcp_tool(server, "api_upload_sources", **approval)
            self.assertTrue(result["ok"], result.get("error"))
            self.assertTrue(self.mcp_tool(server, "api_upload_sources", **approval)["ok"])
        self.assertEqual(saves, [("first", "edited();\n")])

    def test_reviewed_upload_rejects_missing_hashes_stale_candidates_and_rebased_content(self):
        self.platform.functions["first"]["funScript"] = "#set($fixture = 1)\n## base\n#return($fixture)\n"
        self.api("pull")
        path = next(item["path"] for item in self.store.status() if item["path"].endswith("/first.gss"))
        submitted = "#set($fixture = 2)\n## base\n#return($fixture)\n"
        (self.store.root / path).write_text(submitted, encoding="utf-8")
        payload = {"paths": [path], "confirm": True, "operationId": "b" * 32}
        with self.assertRaisesRegex(ApiError, "逐项已审阅"):
            self.api("upload-reviewed", payload)
        with self.assertRaisesRegex(ApiError, "源码发生变化"):
            self.api("upload-reviewed", {**payload, "expectedHashes": {path: "c" * 64}})
        receipt = self.store.operation(payload["operationId"])
        self.assertEqual(receipt["stage"], "REJECTED_BEFORE_WRITE")
        self.assertEqual(receipt["results"], [])

        self.platform.functions["first"]["funScript"] = "#set($fixture = 1)\n## remote\n#return($fixture)\n"
        result = self.api("upload-reviewed", {
            **payload, "operationId": "d" * 32, "expectedHashes": {path: digest(submitted)},
        })
        self.assertFalse(result["complete"])
        self.assertEqual(result["results"][0]["code"], "API_SOURCE_STALE")
        self.assertEqual(submitted, self.store.read(path)["content"])
        self.assertIn("## remote", self.api("conflict", {"path": path})["candidate"])
        self.assertFalse(any(endpoint.endswith("/commitProcFun.htm") for endpoint, _ in self.platform.requests))

    def procedure_upload(self, *, before_post=None, after_post=None):
        original = self.platform.request
        saves = []

        def request(endpoint, params=None, *, form=None):
            if endpoint.endswith("/commitProcFun.htm"):
                body = base64.b64decode(unquote(form["base64"])).decode()
                saves.append((form["funId"], body))
                row = self.platform.functions[form["funId"]]
                row["funScript"] = body
                if after_post:
                    after_post(row)
                return {"item": dict(row)}
            result = original(endpoint, params, form=form)
            if before_post and endpoint == BASE + "getProcFun.htm" and not saves:
                before_post()
            return result

        self.enterContext(patch.object(self.platform, "request", side_effect=request))
        return saves

    def test_reviewed_upload_and_recovery_emit_one_bound_summary_without_private_text(self):
        self.api("pull")
        source = self.path("first")
        content = "#return('private中文')\n"
        (self.store.root / source).write_bytes(content.encode())
        operation = "a"*32
        payload = {"operationId":operation,"paths":[source],"confirm":True,"expectedHashes":{source:digest(content)}}
        posts = self.procedure_upload()
        lines = []
        with output_to(lines.append):
            result = self.api("upload-reviewed", payload)
        self.assertTrue(result["complete"])
        self.assertEqual(len(posts),1)
        self.assertEqual([],lines)
        self.assertIn(operation,result["timing"])
        self.assertIn(f"提交{len(content.encode())}B",result["timing"])
        for label in ("预检","保存","回读","本地源码更新","索引核对与更新"):
            self.assertRegex(result["timing"],label+r"\d+")
        self.assertNotIn("timing",self.store.operation(operation))
        for value in ("private",self.key,source):
            self.assertNotIn(value,result["timing"])
        with output_to(lines.append), patch.object(index, "update") as update, patch.object(ApiStore, "_receipt") as write:
            checked = self.api("verify-upload", {"operationId":operation})
            self.assertTrue(checked["complete"])
            self.assertFalse(checked["mutationRetried"])
            update.assert_not_called()
            write.assert_not_called()
        self.assertIn(operation,lines[-1])
        self.assertEqual(len(posts),1)

    def test_verified_receipt_keeps_diagnostic_count_and_retries_only_pending_index(self):
        self.api("pull")
        path = self.path("first")
        (self.store.root / path).write_bytes(b"edited\n")
        saves = self.procedure_upload()
        with patch.object(index, "update", return_value={"complete": False, "diagnosticCount": 3}):
            result = self.api("upload", {"paths": [path], "confirm": True})
        self.assertFalse(result["complete"])
        self.assertEqual(result["index"]["diagnosticCount"], 3)
        self.assertEqual(result["stage"], "REMOTE_READBACK_VERIFIED")
        with patch.object(index, "update", wraps=index.update) as update:
            checked = self.api("verify-upload", {"operationId": result["operationId"]})
            update.assert_called_once()
        self.assertTrue(checked["complete"])
        self.assertEqual(len(saves), 1)

    def test_ordinary_upload_keeps_unreviewed_merge_out_of_checkout_and_off_platform(self):
        base = self.platform.functions["first"]["funScript"] = "a();\na();\na();\n"
        self.api("pull")
        path = self.path("first")
        local = "local();\na();\na();\n"
        remote = self.platform.functions["first"]["funScript"] = "a();\nremote();\na();\n"
        candidate = "local();\nremote();\na();\n"
        (self.store.root / path).write_bytes(local.encode())
        saves = self.procedure_upload()
        result = self.api("upload", {"confirm": True, "paths": [path], "expectedHashes": {path: digest(local)}})
        self.assertEqual(saves, [])
        self.assertFalse(result["complete"])
        self.assertEqual(result["results"][0]["code"], "API_SOURCE_STALE")
        self.assertEqual(self.store.baseline(path), base)
        self.assertEqual(self.store.read(path)["content"], local)
        review = self.api("conflict", {"path": path})
        self.assertEqual((review["base"], review["local"], review["remote"], review["candidate"]),
                         (base, local, remote, candidate))
        self.assertEqual(review["uploadReview"]["operationId"], result["operationId"])
        self.assertNotIn("candidate", self.api("conflict", {"path": path, "summaryOnly": True}))
        self.api("resolve-conflict", {"path": path, "choice": "manual", "content": candidate,
                 "expectedHash": digest(local), "expectedRemoteHash": digest(remote)})
        self.assertEqual(saves, [])
        approved = {"confirm": True, "paths": [path], "expectedHashes": {path: digest(candidate)},
                    "operationId": "6" * 32}
        self.assertTrue(self.api("upload-reviewed", approved)["complete"])
        self.assertTrue(self.api("upload-reviewed", approved)["complete"])
        self.assertEqual(saves, [("first", candidate)])

    def test_unversioned_cli_upload_freezes_even_without_explicit_hashes(self):
        self.api("pull")
        path = self.path("first")
        target = self.store.root / path
        target.write_bytes(b"first edit\n")
        saves = self.procedure_upload(before_post=lambda: target.write_bytes(b"later edit\n"))
        result = self.api("upload", {"paths": [path], "confirm": True})
        self.assertEqual(saves, [])
        self.assertEqual(result["results"][0]["code"], "API_SOURCE_STALE")
        self.assertEqual(target.read_bytes(), b"later edit\n")

    def test_upload_rechecks_permission_after_remote_fetch(self):
        from common import config_store

        self.api("pull")
        path = self.path("first")
        (self.store.root / path).write_bytes(b"edited\n")

        def disable():
            def change(document):
                document["workspaces"][self.key]["sourceUpload"] = {"enabled": False}
            config_store.mutate(self.home, change)

        saves = self.procedure_upload(before_post=disable)
        result = self.api("upload", {"paths": [path], "confirm": True})
        self.assertEqual(saves, [])
        self.assertEqual(result["results"][0]["code"], "SOURCE_UPLOAD_DISABLED")

    def test_review_token_rejects_changed_baseline_or_binding_with_same_local_hash(self):
        self.api("pull")
        path = self.path("first")
        target = self.store.root / path
        target.write_bytes(b"edited\n")
        current = self.api("read", {"path": path, "forUpload": True})
        payload = {"paths": [path], "confirm": True, "operationId": "9" * 32,
                   "expectedHashes": {path: current["sourceHash"]}, "reviewHashes": {path: current["reviewHash"]}}
        self.api("configure", {"includeProjectFiles": True})
        self.assertEqual(self.store.read(path)["sourceHash"], current["sourceHash"])
        saves = self.procedure_upload()
        with self.assertRaisesRegex(ApiError, "绑定已变化"):
            self.api("upload-reviewed", payload)
        self.assertEqual(saves, [])
        self.assertEqual(self.store.operation(payload["operationId"])["stage"], "REJECTED_BEFORE_WRITE")

    def test_upload_does_not_expand_a_partial_or_unrelated_hash_selection(self):
        self.api("pull")
        paths = [self.path(name) for name in ("first", "second")]
        for path in paths:
            (self.store.root / path).write_bytes(b"edited\n")
        saves = self.procedure_upload()
        for fields in (
            {"paths": paths, "expectedHashes": {paths[0]: digest("edited\n")}},
            {"paths": [paths[0]], "expectedHashes": {paths[1]: digest("edited\n")}},
            {"expectedHashes": {paths[0]: digest("edited\n")}},
        ):
            with self.subTest(selection=fields):
                with self.assertRaisesRegex(ApiError, "expectedHashes"):
                    self.api("upload", {"confirm": True, **fields})
                self.assertFalse(saves)

    def test_unreadable_snapshot_cannot_clear_a_verified_save(self):
        self.api("pull")
        path = self.path("first")
        (self.store.root / path).write_bytes(b"edited\n")
        saves = self.procedure_upload()
        with patch.object(ApiStore, "publish", side_effect=OSError("disk full")):
            result = self.api("upload", {"paths": [path], "confirm": True})
        operation = result["operationId"]
        snapshot = self.store.directory / "operations" / operation / ("submitted-" + digest(path) + ".txt")
        original = snapshot.read_bytes()
        snapshot.unlink()
        with self.assertRaisesRegex(ApiError, "提交"):
            self.api("verify-upload", {"operationId": operation})
        self.assertEqual(self.api("status", {"summaryOnly": True})["unverifiedUploadCount"], 1)
        snapshot.write_bytes(original)
        self.assertTrue(self.api("verify-upload", {"operationId": operation})["complete"])
        self.assertEqual(saves, [("first", "edited\n")])

    def test_batch_upload_rechecks_every_item_and_preserves_concurrent_local_changes(self):
        self.api("pull")
        paths = [self.path(name) for name in ("first", "second")]
        for path in paths:
            (self.store.root / path).write_bytes(b"edited\n")

        def concurrent_edit(row):
            for path in paths:
                (self.store.root / path).write_bytes(b"edited later\n")

        saves = self.procedure_upload(after_post=concurrent_edit)
        result = self.api("upload", {"paths": paths, "confirm": True})
        self.assertEqual(saves, [("first", "edited\n")])
        self.assertEqual(result["results"][0]["stage"], "REMOTE_READBACK_VERIFIED")
        self.assertEqual(result["results"][1]["code"], "API_SOURCE_STALE")
        self.assertEqual(self.store.baseline(paths[0]), "edited\n")
        self.assertEqual([self.store.read(p)["content"] for p in paths], ["edited later\n"] * 2)

    def test_stopped_upload_acknowledgement_is_reported_and_recovered_without_another_post(self):
        self.api("pull")
        path = self.path("first")
        (self.store.root / path).write_bytes(b"edited\n")
        saves = self.procedure_upload()
        payload = {"confirm": True, "paths": [path], "expectedHashes": {path: digest("edited\n")},
                   "operationId": "d" * 32}
        write = ApiStore._receipt

        def stop_after_ack(store, record):
            write(store, record)
            if (record["operationId"] == payload["operationId"] and record["results"]
                    and record["results"][0]["stage"] == "REMOTE_ACKNOWLEDGED"):
                raise OSError("fixture stop after acknowledgement")

        with patch.object(ApiStore, "_receipt", stop_after_ack), self.assertRaisesRegex(OSError, "fixture stop"):
            self.api("upload-reviewed", payload)
        self.assertEqual(self.api("upload-reviewed", payload)["platformResult"], "ACKNOWLEDGED")
        self.assertEqual(self.api("status", {"summaryOnly": True})["unverifiedUploadCount"], 1)
        verified = self.api("verify-upload", {"operationId": payload["operationId"]})
        self.assertTrue(verified["complete"])
        self.assertEqual(verified["platformResult"], "VERIFIED")
        self.assertEqual(self.api("status")["unverifiedUploadCount"], 0)
        self.assertEqual(saves, [("first", "edited\n")])

    def _pending_procedure(self):
        self.api("pull")
        path = self.path("first")
        (self.store.root / path).write_bytes(b"edited\n")
        saves = self.procedure_upload()
        with patch.object(ApiStore, "publish", side_effect=OSError("disk full")):
            pending = self.api("upload", {"paths": [path], "confirm": True})
        self.assertEqual(pending["results"][0]["stage"], "REMOTE_VERIFIED_LOCAL_PENDING")
        return path, saves, self.store.operation(pending["operationId"])

    def test_pull_cannot_verify_another_server_even_when_content_and_paths_match(self):
        path, saves, pending = self._pending_procedure()
        pending["serverUrl"] = "https://former.invalid/project"
        self.store._receipt(pending)
        before = self.store.baseline(path)
        with self.assertRaises(ApiError) as error:
            self.api("pull")
        self.assertEqual(error.exception.code, "API_IDENTITY_MISMATCH")
        self.assertEqual(self.store.baseline(path), before)
        self.assertEqual(self.store.operation(pending["operationId"]), pending)
        self.assertEqual(self.api("status", {"summaryOnly": True})["unverifiedUploadCount"], 1)
        self.assertEqual(saves, [("first", "edited\n")])

    def test_pull_cannot_reassign_an_unresolved_save_to_a_recreated_procedure(self):
        path, saves, pending = self._pending_procedure()
        original = self.platform._page

        def recreated(*args, **kwargs):
            page = original(*args, **kwargs)
            page["list"][0]["procedureId"] = "P2"
            return page

        with patch.object(self.platform, "_page", side_effect=recreated):
            for content in ("different\n", "edited\n"):
                self.platform.functions["first"]["funScript"] = content
                with self.assertRaises(ApiError) as error:
                    self.api("pull")
                self.assertEqual(error.exception.code, "API_IDENTITY_MISMATCH")
                self.assertEqual(self.store.read(path)["metadata"]["procedureId"], "P1")
                self.assertEqual(self.store.operation(pending["operationId"]), pending)
        self.assertTrue(self.api("pull")["complete"])
        self.assertEqual(self.api("status")["unverifiedUploadCount"], 0)
        self.assertEqual(saves, [("first", "edited\n")])

    def test_explicit_readback_remains_bound_after_a_different_checkout_reuses_the_path(self):
        path, saves, pending = self._pending_procedure()
        # The same alias, file name and bytes can refer to a different procedure.
        item = self.store.read(path)
        self.store.publish([SourceFile(path, item["content"], "procedure", {**item["metadata"], "procedureId": "P2"})])
        original = self.platform.request

        def other(endpoint, params=None, *, form=None):
            if endpoint == BASE + "getProcFun.htm" and params["procedureId"] == "P2":
                return {"item": self.platform.functions["first"]}
            return original(endpoint, params, form=form)

        with patch.object(self.platform, "request", side_effect=other) as request:
            with self.assertRaises(ApiError) as error:
                self.api("verify-upload", {"operationId": pending["operationId"]})
            self.assertEqual(error.exception.code, "API_IDENTITY_MISMATCH")
            request.assert_not_called()
        self.assertEqual(self.store.operation(pending["operationId"]), pending)
        self.assertEqual(saves, [("first", "edited\n")])

    def test_upload_final_receipt_waits_for_the_index_even_after_remote_verification(self):
        self.api("pull")
        path = self.path("first")
        (self.store.root / path).write_bytes(b"edited\n")
        saves = self.procedure_upload()
        payload = {"confirm": True, "paths": [path], "expectedHashes": {path: digest("edited\n")},
                   "operationId": "6a" * 16}

        # Interrupt before the first index operation, after the last verified item.
        with patch.object(index, "update", side_effect=InterruptedAtIndex), self.assertRaises(InterruptedAtIndex):
            self.api("upload-reviewed", payload)
        operation = {"operationId": payload["operationId"]}
        self.assertEqual(index.check_pending_paths(self.workspace, self.store, [path])["updatedPaths"], [path])
        for record in (self.api("operation", operation), self.api("upload-reviewed", payload)):
            self.assertFalse(record["complete"])
            self.assertEqual(record["platformResult"], "VERIFIED")
        self.assertEqual(self.api("status", {"summaryOnly": True})["unverifiedUploadCount"], 1)
        self.assertTrue(self.api("verify-upload", operation)["complete"])
        self.assertTrue(self.api("operation", operation)["complete"])
        self.assertEqual(index.check_pending_paths(self.workspace, self.store, [path])["updatedPaths"], [])
        self.assertEqual(saves, [("first", "edited\n")])

    def test_interrupted_readback_stays_discoverable_until_its_index_finishes(self):
        _, saves, pending = self._pending_procedure()
        operation = {"operationId": pending["operationId"]}
        with patch.object(index, "update", side_effect=InterruptedAtIndex), self.assertRaises(InterruptedAtIndex):
            self.api("verify-upload", operation)
        self.assertFalse(self.api("operation", operation)["complete"])
        self.assertEqual(self.api("status", {"summaryOnly": True})["unverifiedUploadCount"], 1)
        self.assertTrue(self.api("verify-upload", operation)["complete"])
        self.assertEqual(self.api("status", {"summaryOnly": True})["unverifiedUploadCount"], 0)
        self.assertEqual(saves, [("first", "edited\n")])

    def test_recovery_during_pull_does_not_clear_an_index_failure(self):
        _, saves, pending = self._pending_procedure()
        operation = {"operationId": pending["operationId"]}
        with patch.object(index, "reconcile_pull", side_effect=OSError("disk full")):
            with self.assertRaisesRegex(OSError, "disk full"):
                self.api("pull")
        record = self.api("operation", operation)
        self.assertFalse(record["complete"])
        self.assertFalse(record["index"]["complete"])
        self.assertEqual(record["platformResult"], "VERIFIED")
        self.assertTrue(self.api("verify-upload", operation)["complete"])
        self.assertEqual(saves, [("first", "edited\n")])

    def test_verified_upload_survives_mirror_then_index_failure_without_resending(self):
        self.api("pull")
        path = self.path("first")
        (self.store.root / path).write_bytes(b"edited\n")
        saves = self.procedure_upload()
        payload = {"confirm": True, "paths": [path], "expectedHashes": {path: digest("edited\n")},
                   "operationId": "5" * 32}
        with patch.object(ApiStore, "publish", side_effect=OSError("disk full")):
            pending = self.api("upload-reviewed", payload)
        self.assertFalse(pending["complete"])
        self.assertEqual(pending["platformResult"], "VERIFIED")
        self.assertEqual(pending["results"][0]["stage"], "REMOTE_VERIFIED_LOCAL_PENDING")
        with patch.object(index, "update", side_effect=RuntimeError("index busy")):
            verified = self.api("verify-upload", {"operationId": payload["operationId"]})
        self.assertEqual(verified["stage"], "REMOTE_READBACK_VERIFIED")
        self.assertEqual(verified["platformResult"], "VERIFIED")
        self.assertFalse(verified["index"]["complete"])
        self.assertFalse(verified["complete"])
        self.assertFalse(self.api("upload-reviewed", payload)["complete"])
        recovered = self.api("verify-upload", {"operationId": payload["operationId"]})
        self.assertTrue(recovered["complete"])
        self.assertTrue(self.api("upload-reviewed", payload)["complete"])
        self.assertEqual(saves, [("first", "edited\n")])

    def test_ordinary_native_page_never_publishes_unreviewed_merged_model(self):
        page_id = "PG-REBASE"
        path = f"systems/S1/pages/main/{page_id}/{page_id}.xml"
        meta = {"systemId": "S1", "pageId": page_id, "pageSubId": "main",
                "pageType": 1, "fileName": f"{page_id}.xml"}
        before = {"pageId": page_id, "pageType": 1, "title": "Before", "name": "Old"}
        source = SourceFile(path, native_page.encode(before), "page", meta)
        self.store.publish([page_source.as_file(page_source.Snapshot(before, "v1"), source)])
        local = native_page.encode({**before, "title": "Edited"})
        (self.store.root / path).write_bytes(local.encode())
        self.platform.pages = [meta]
        self.platform.native_pages[page_id] = {"bean": {**before, "name": "New"}, "version": "v2"}
        request = self.platform.request

        def serve(endpoint, params=None, *, form=None):
            if endpoint == page_source.INFO:
                return {"page": meta}
            self.assertNotEqual(endpoint, page_source.SAVE)
            return request(endpoint, params, form=form)

        with patch.object(self.platform, "request", side_effect=serve):
            result = self.api("upload", {"paths": [path], "confirm": True, "expectedHashes": {path: digest(local)}})
        self.assertEqual(result["results"][0]["code"], "API_SOURCE_STALE")
        self.assertEqual(self.store.read(path)["content"], local)
        self.assertEqual(page_source.model(self.store.conflict(path)["candidate"]),
                         {**before, "name": "New", "title": "Edited"})

    def test_reviewed_native_page_upload_saves_only_the_reviewed_model(self):
        page_id = "PG-REVIEWED"
        path = f"systems/S1/pages/main/{page_id}/{page_id}.xml"
        metadata = {"systemId": "S1", "pageId": page_id, "pageSubId": "main",
                    "pageType": 1, "fileName": f"{page_id}.xml"}
        before = {"pageId": page_id, "pageType": 1, "title": "Before"}
        candidate = {**before, "title": "Reviewed"}
        source = SourceFile(path, native_page.encode(before), "page", metadata)
        self.store.publish([page_source.as_file(page_source.Snapshot(before, "v1"), source)])
        submitted = native_page.encode(candidate)
        (self.store.root / path).write_bytes(submitted.encode())
        self.platform.pages = [metadata]
        self.platform.session = {"userId": "fixture"}
        self.platform.native_pages[page_id] = {"bean": before, "version": "v1"}
        original_request = self.platform.request
        saves = []

        def request(endpoint, params=None, *, form=None):
            if endpoint == page_source.INFO:
                return {"page": metadata}
            if endpoint == page_source.SAVE:
                self.assertEqual(form["pageVersion"], "v1")
                saves.append(json.loads(base64.b64decode(unquote(form["json"]))))
                self.platform.native_pages[page_id] = {"bean": saves[-1], "version": "v2"}
                return {"version": "v2"}
            return original_request(endpoint, params, form=form)

        with patch.object(self.platform, "request", side_effect=request):
            result = self.api("upload-reviewed", {
                "operationId": "e" * 32, "paths": [path], "confirm": True,
                "expectedHashes": {path: digest(submitted)},
            })
        self.assertTrue(result["complete"], result)
        self.assertEqual(saves, [candidate])
        self.assertEqual(result["results"][0]["submittedHash"], digest(submitted))
        self.assertEqual(result["results"][0]["nativeRemoteVersion"], "v2")

    def test_initial_page_authorization_and_lost_response_are_bound_to_review(self):
        from providers.api import sync

        page_id = "PG-INITIAL"
        path = f"systems/S1/pages/main/{page_id}/{page_id}.xml"
        metadata = {"systemId": "S1", "pageId": page_id, "pageSubId": "main",
                    "pageType": 1, "fileName": f"{page_id}.xml"}
        base = {"pageId": page_id, "pageType": 1}
        candidate = {**base, "title": "First"}
        source = SourceFile(path, native_page.encode(base), "page", metadata)
        snapshot = page_source.Snapshot(base, None)
        self.assertTrue(page_source.as_file(snapshot, source).readonly)
        self.store.publish([page_source.as_file(snapshot, source, allow_initial_save=True)])
        submitted = native_page.encode(candidate)
        (self.store.root / path).write_bytes(submitted.encode())
        self.platform.pages = [metadata]
        self.platform.session = {"userId": "fixture"}
        self.platform.native_pages[page_id] = {"bean": base, "version": ""}
        request = self.platform.request
        payload = {"operationId": "a" * 32, "paths": [path], "confirm": True,
                   "allowInitialSave": True, "expectedHashes": {path: digest(submitted)}}
        for changes in ({"allowInitialSave": "false"}, {"initialSave": False}, {"initialSave": 1}):
            with self.assertRaises(ApiError) as rejected:
                sync.upload(self.workspace, self.platform, {**payload, **changes}, reviewed=True)
            self.assertEqual(rejected.exception.code, "API_INPUT_INVALID")
        actions = []

        def lost_response(endpoint, params=None, *, form=None):
            if endpoint == page_source.INFO:
                return {"page": metadata}
            if endpoint == page_source.READ:
                actions.append("read")
            if endpoint == page_source.SAVE:
                actions.append("save")
                self.assertEqual(form["pageVersion"], "")
                saved = json.loads(base64.b64decode(unquote(form["json"])))
                self.assertEqual(saved, candidate)
                self.platform.native_pages[page_id] = {"bean": saved, "version": "v1"}
                raise ApiError("API_CONNECTION_FAILED", "fixture timeout")
            return request(endpoint, params, form=form)

        with patch.object(self.platform, "request", side_effect=lost_response):
            result = self.api("upload-reviewed", payload)
            self.assertTrue(result["complete"], result)
            self.assertEqual(result["results"][0]["nativeRemoteVersion"], "v1")
            self.assertEqual(result["results"][0]["readbackStatus"], "VERIFIED")
            self.assertTrue(sync.existing_reviewed_upload(self.workspace, payload)["complete"])
            with self.assertRaises(ApiError) as mismatch:
                sync.existing_reviewed_upload(self.workspace, {**payload, "allowInitialSave": False})
            self.assertEqual(mismatch.exception.code, "API_UPLOAD_OPERATION_MISMATCH")
        self.assertEqual(actions, ["read", "read", "save", "read"])

    def test_service_component_first_save_and_versioned_update_use_native_form(self):
        for position, empty_version in enumerate(({}, {"version": None}, {"version": ""})):
            with self.subTest(empty_version=empty_version):
                page_id = f"PG-SERVICE-{position}"
                metadata = {
                    "systemId": "S1", "pageId": page_id, "pageSubId": "service", "pageType": 0,
                    "pageAliasId": f"fixture.service{position}", "fileName": f"fixture.service{position}.gss",
                }
                path = f"systems/S1/pages/service/{page_id}/{metadata['fileName']}"
                exported = {**metadata, "xml": ""}
                if "version" in empty_version:
                    exported["versionMac"] = empty_version["version"]
                self.platform.pages.append(exported)
                model = {"pageId": page_id, "pageType": 0, "runInTran": 1, "isCanInter": 0}
                self.platform.native_pages[page_id] = {"bean": model, **empty_version}
                self.assertTrue(self.api("pull")["complete"])
                original_request = self.platform.request
                actions = []

                def request(endpoint, params=None, *, form=None):
                    if endpoint == page_source.INFO:
                        self.assertEqual(form, {"pageId": page_id})
                        return {"page": metadata}
                    if endpoint == page_source.READ:
                        actions.append("read")
                    if endpoint == page_source.SAVE:
                        actions.append("save")
                        before = self.platform.native_pages[page_id].get("version") or ""
                        self.assertEqual(form["pageVersion"], before)
                        self.assertEqual(set(form), {"pageId", "pageVersion", "json", "isBase64", "flag"})
                        self.assertEqual((form["pageId"], form["flag"], form["isBase64"]), (page_id, 0, 1))
                        candidate = json.loads(base64.b64decode(unquote(form["json"])))
                        self.assertEqual(candidate, {
                            **model, "pageAliasId": metadata["pageAliasId"], "compScript": submitted,
                        })
                        version = "native-v1" if not before else "native-v2"
                        self.platform.native_pages[page_id] = {"bean": candidate, "version": version}
                        exported.update(xml=submitted, versionMac="catalog-version")
                        return {"version": version}
                    return original_request(endpoint, params, form=form)

                with patch.object(self.platform, "request", side_effect=request):
                    for step, (script, version) in enumerate((
                        ("#return('首次')\n", "native-v1"), ("#return('更新')\n", "native-v2"),
                    )):
                        submitted = script
                        current = self.store.read(path)
                        self.store.write(path, submitted, current["sourceHash"])
                        payload = {"paths": [path], "confirm": True, "expectedHashes": {path: digest(submitted)}}
                        action = "upload"
                        if step:
                            action = "upload-reviewed"
                            payload["operationId"] = f"{position + 1:032x}"
                        result = self.api(action, payload)
                        self.assertTrue(result["complete"], result)
                        self.assertEqual(result["results"][0]["nativeRemoteVersion"], version)
                        self.assertEqual(self.store.baseline(path), submitted)
                        self.assertEqual(self.store.read(path)["metadata"]["versionMac"], version)
                self.assertEqual(actions, ["read", "read", "save", "read", "read", "save", "read"])

    def test_service_component_pull_uses_native_script_and_version(self):
        page_id = "PG-SERVICE-NATIVE-PULL"
        metadata = {
            "systemId": "S1", "pageId": page_id, "pageSubId": "service", "pageType": 0,
            "pageAliasId": "fixture.native-pull", "fileName": "fixture.native-pull.gss",
        }
        path = f"systems/S1/pages/service/{page_id}/{metadata['fileName']}"
        self.platform.pages.append({**metadata, "xml": "bulk catalog placeholder", "versionMac": "native-v1"})
        native_script = "#return('native service source')\n"
        self.platform.native_pages[page_id] = {
            "bean": {"pageId": page_id, "pageType": 0, "compScript": native_script},
            "version": "native-v1",
        }

        result = self.api("pull")

        self.assertTrue(result["complete"], result)
        self.assertEqual(self.store.read(path)["content"], native_script)
        self.assertEqual(self.store.read(path)["metadata"]["versionMac"], "native-v1")
        self.assertEqual(self.store.baseline(path), native_script)

    def test_service_component_first_save_rechecks_remote_and_recovers_mismatched_readback(self):
        page_id = "PG-SERVICE-RECOVERY"
        path = f"systems/S1/pages/service/{page_id}/fixture.service.gss"
        metadata = {"pageId": page_id, "systemId": "S1", "pageType": 0, "pageSubId": "service",
                    "fileName": "fixture.service.gss"}
        model = {"pageId": page_id, "pageType": 0}
        self.platform.pages = [{**metadata, "xml": ""}]
        self.platform.native_pages[page_id] = {"bean": model}
        self.assertTrue(self.api("pull")["complete"])
        submitted = "#return('reviewed')\n"
        self.store.write(path, submitted, self.store.read(path)["sourceHash"])
        original_request = self.platform.request
        native_reads = 0
        saves = 0
        drift = True

        def request(endpoint, params=None, *, form=None):
            nonlocal native_reads, saves
            if endpoint == page_source.INFO:
                return {"page": metadata}
            if endpoint == page_source.READ:
                native_reads += 1
                if drift and native_reads == 2:
                    return {"bean": {**model, "compScript": "#return('another edit')\n"}}
            if endpoint == page_source.SAVE:
                saves += 1
                self.platform.native_pages[page_id] = {
                    "bean": {**model, "compScript": "unexpected script"}, "version": "accepted",
                }
                return {"version": "accepted"}
            return original_request(endpoint, params, form=form)

        with patch.object(self.platform, "request", side_effect=request):
            rejected = self.api("upload", {"paths": [path], "confirm": True})
            self.assertEqual(rejected["results"][0]["code"], "API_SOURCE_STALE")
            self.assertEqual(saves, 0)
            drift = False
            pending = self.api("upload", {"paths": [path], "confirm": True})
            self.assertEqual(pending["results"][0]["stage"], "UNKNOWN")
            self.assertEqual(pending["results"][0]["code"], "API_PAGE_NATIVE_READBACK_MISMATCH")
            self.assertEqual(self.store.baseline(path), "")

            self.platform.native_pages[page_id] = {"bean": {**model, "compScript": submitted}, "version": "other"}
            unverified = self.api("verify-upload", {"operationId": pending["operationId"]})
            self.assertEqual(unverified["results"][0]["stage"], "UNKNOWN")
            self.assertIn("回读版本", unverified["results"][0]["message"])
            self.assertEqual(self.store.baseline(path), "")
            comparison = self.api("review-upload", {"operationId":pending["operationId"], "path":path})
            self.assertEqual((comparison["acceptedVersion"], comparison["remoteVersion"]), ("accepted", "other"))
            self.assertFalse(comparison["canResolve"])
            self.assertEqual(json.loads(comparison["submitted"])["compScript"], submitted)
            self.assertEqual(self.store.operation(pending["operationId"])["results"][0]["stage"], "UNKNOWN")

            later = "#return('later local edit')\n"
            self.store.write(path, later, self.store.read(path)["sourceHash"])
            self.platform.native_pages[page_id] = {"bean": {**model, "compScript": submitted}, "version": "accepted"}
            verified = self.api("verify-upload", {"operationId": pending["operationId"]})
            self.assertTrue(verified["complete"], verified)
            self.assertEqual(verified["results"][0]["nativeRemoteVersion"], "accepted")
        self.assertEqual(saves, 1)
        self.assertEqual(self.store.baseline(path), submitted)
        self.assertEqual(self.store.read(path)["content"], later)

    def test_page_first_project_events_across_native_and_json_controlled_edits(self):
        server = SourceHelperMcpServer(self.home, "fixture", enable_writes=True, enable_platform_tools=False)
        server.handle({"jsonrpc": "2.0", "id": 1, "method": "initialize",
                       "params": {"protocolVersion": "2025-06-18"}})
        server.handle({"jsonrpc": "2.0", "method": "notifications/initialized"})

        def event_operation(name):
            return {"kind": "event", "ownerPointer": "/pageSetup", "eventType": "pageEvents",
                    "eventName": name, "content": "projectEvent();"}

        for suffix in ("json", "xml"):
            with self.subTest(format=suffix):
                page_id = "PG-INHERIT-" + suffix
                path = f"systems/S1/pages/main/{page_id}/{page_id}.{suffix}"
                parent = {"onCreateScript": None, "onBeforeWinCloseScript": "productEvent();"}
                if suffix == "xml":
                    parent["onShowScript"] = ""
                model = {"pageId": page_id, "pageType": 1, "pageSetup": {
                    "pageEvents": {name: "inherit();" for name in (
                        "onOpenScript", "onShowScript", "onCreateScript", "onBeforeWinCloseScript")},
                    "superPageEvents": parent,
                }}
                original = json.dumps(model) if suffix == "json" else native_page.encode(model)
                self.store.publish([source_file(path, original, "page", {
                    "pageId": page_id, "pageType": 1, "systemId": "S1", "pageSubId": "main"})])
                pointer = "/pageSetup/pageEvents/onOpenScript"
                projection = self.mcp_tool(server, "api_read_inheritance", path=path, jsonPointer=pointer)["data"]
                self.assertEqual(("ACTIVE", ""), (projection["status"], projection["effective"]))
                snapshot = self.api("page", {"action": "open", "path": path})
                request = {"path": path, "editToken": snapshot["editToken"],
                           "operations": [{"kind": "text", "jsonPointer": pointer, "content": "projectOpen();"}],
                           "inheritance": {"jsonPointer": pointer, "parentPointer": projection["parentPointer"],
                                           "parentHash": snapshot["sourceHash"], "sourceHash": snapshot["sourceHash"],
                                           "materialized": True}}
                preview = self.api("page", {**request, "action": "preview"})
                self.assertEqual(original, self.store.read(path)["content"])
                saved = self.api("page", {**request, "action": "save", "idempotencyKey": "open-" + suffix})
                self.assertEqual(preview["candidateSourceHash"], saved["sourceHash"])

                lease = self.mcp_tool(server, "api_open_document", path=path)["data"]
                for event in ("onCreateScript", "onBeforeWinCloseScript"):
                    rejected = self.mcp_tool(server, "api_preview_document", leaseId=lease["leaseId"],
                                             operations=[event_operation(event)])
                    self.assertFalse(rejected["ok"], rejected)
                    self.assertIn("without inheritance markers", rejected["error"]["message"])
                preview = self.mcp_tool(server, "api_preview_document", leaseId=lease["leaseId"],
                                        operations=[event_operation("onShowScript")])["data"]
                self.assertEqual(lease["sourceHash"], self.store.read(path)["sourceHash"])
                saved = self.mcp_tool(server, "api_write_document", leaseId=lease["leaseId"],
                                      previewId=preview["previewId"], idempotencyKey="show-" + suffix)["data"]
                reread = self.mcp_tool(server, "source_read", action="read_source", args={"path": path})["data"]
                self.assertEqual(preview["candidateHash"], saved["afterHash"])
                self.assertEqual(preview["candidateHash"], reread["sourceHash"])
                decode = json.loads if suffix == "json" else native_page.decode
                setup = decode(reread["content"])["pageSetup"]
                self.assertEqual(parent, setup["superPageEvents"])
                self.assertEqual({**model["pageSetup"]["pageEvents"], "onOpenScript": "projectOpen();",
                                  "onShowScript": "projectEvent();"}, setup["pageEvents"])

    def test_mcp_previews_and_saves_nonempty_inherited_page_events(self):
        server = SourceHelperMcpServer(self.home, "fixture", enable_writes=True, enable_platform_tools=False)
        server.handle({"jsonrpc": "2.0", "id": 1, "method": "initialize",
                       "params": {"protocolVersion": "2025-06-18"}})
        server.handle({"jsonrpc": "2.0", "method": "notifications/initialized"})

        pointer = "/modalSaveBnt/serviceEvents/beforeSaveScript"
        returning_pointer = "/modalSaveBnt/serviceEvents/afterSaveScript"
        for suffix, encode, decode in (("json", json.dumps, json.loads),
                                        ("xml", native_page.encode, native_page.decode)):
            with self.subTest(format=suffix):
                page_id = "PG-INHERITED-EVENT-" + suffix
                path = f"systems/S1/pages/main/{page_id}/{page_id}.{suffix}"
                model = {"pageId": page_id, "pageType": 1, "notes": "x" * 659_000, "modalSaveBnt": {
                    "id": "save-button", "name": "保存", "bntType": "save", "bntSubType": 2,
                    "serviceEvents": {"beforeSaveScript": "before();\n@inherit();\nafter();",
                                      "afterSaveScript": "return @inherit();"},
                    "superServiceEvents": {"beforeSaveScript": "product();",
                                           "afterSaveScript": "return value();"},
                }}
                original = encode(model)
                self.store.publish([source_file(path, original, "page", {
                    "pageId": page_id, "pageType": 1, "systemId": "S1", "pageSubId": "main"})])
                lease = self.mcp_tool(server, "api_open_document", path=path)["data"]
                self.assertGreater(lease["totalChars"], 650_000)

                projection = self.mcp_tool(server, "api_read_inheritance", path=path, jsonPointer=pointer)["data"]
                self.assertEqual("before();\nproduct();\nafter();", projection["effective"])
                content = projection["effective"].replace("product();", "projectChange();")
                inheritance = {"jsonPointer": pointer, "parentPointer": projection["parentPointer"],
                               "sourceHash": projection["sourceHash"], "parentHash": projection["sourceHash"],
                               "materialized": True}
                operation = {"kind": "text", "jsonPointer": pointer, "content": content}
                args = {"leaseId": lease["leaseId"], "operations": [operation]}
                rejected = self.mcp_tool(server, "api_preview_document", **args)
                self.assertIn("unavailable or inherited", rejected["error"]["message"])
                rejected = self.mcp_tool(server, "api_preview_document", **args,
                                         inheritance={**inheritance, "parentHash": "0" * 64})
                self.assertEqual("API_SOURCE_STALE", rejected["error"]["code"])
                rejected = self.mcp_tool(server, "api_preview_document", **args,
                                         inheritance={**inheritance, "materialized": False})
                self.assertEqual("API_INHERITANCE_INVALID", rejected["error"]["code"])
                rejected = self.mcp_tool(server, "api_preview_document", leaseId=lease["leaseId"],
                                         operations=[operation, operation], inheritance=inheritance)
                self.assertEqual("API_INHERITANCE_INVALID", rejected["error"]["code"])
                retained = self.mcp_tool(server, "api_preview_document", leaseId=lease["leaseId"],
                                         operations=[{**operation, "content": "projectBefore();\n@inherit();\nafter();"}],
                                         inheritance={**inheritance, "materialized": False})["data"]
                self.assertIn("+projectBefore();\n @inherit();", retained["diff"])

                preview = self.mcp_tool(server, "api_preview_document", **args, inheritance=inheritance)["data"]
                self.assertEqual(original, self.store.read(path)["content"])
                self.assertIn(pointer, preview["diff"])
                self.assertIn("-@inherit();\n+projectChange();", preview["diff"])
                self.assertFalse(preview["diffTruncated"])
                write_args = {"leaseId": lease["leaseId"], "previewId": preview["previewId"],
                              "idempotencyKey": "materialize-" + suffix}
                saved = self.mcp_tool(server, "api_write_document", **write_args)["data"]
                self.assertEqual(saved["operationId"], self.mcp_tool(server, "api_write_document", **write_args)["data"]["operationId"])
                actual = self.store.read(path)
                self.assertEqual(preview["candidateHash"], saved["afterHash"])
                self.assertEqual(preview["candidateHash"], actual["sourceHash"])
                expected = deepcopy(model)
                expected["modalSaveBnt"]["serviceEvents"]["beforeSaveScript"] = content
                self.assertEqual(expected, decode(actual["content"]))

                lease = self.mcp_tool(server, "api_open_document", path=path)["data"]
                projection = self.mcp_tool(server, "api_read_inheritance", path=path, jsonPointer=returning_pointer)["data"]
                args = {"leaseId": lease["leaseId"], "operations": [{"kind": "text", "jsonPointer": returning_pointer,
                                                                     "content": "return projectValue();"}]}
                inheritance = {"jsonPointer": returning_pointer, "parentPointer": projection["parentPointer"],
                               "sourceHash": projection["sourceHash"], "parentHash": projection["sourceHash"],
                               "materialized": True}
                rejected = self.mcp_tool(server, "api_preview_document", **args, inheritance=inheritance)
                self.assertEqual("API_INHERITANCE_REVIEW_REQUIRED", rejected["error"]["code"])
                preview = self.mcp_tool(server, "api_preview_document", **args,
                                        inheritance={**inheritance, "controlFlowConfirmed": True})["data"]
                expected["modalSaveBnt"]["serviceEvents"]["afterSaveScript"] = "unrelatedEdit();"
                self.store.write(path, encode(expected), actual["sourceHash"])
                rejected = self.mcp_tool(server, "api_write_document", leaseId=lease["leaseId"],
                                         previewId=preview["previewId"], idempotencyKey="stale-" + suffix)
                self.assertEqual("API_SOURCE_STALE", rejected["error"]["code"])
                self.assertEqual(expected, decode(self.store.read(path)["content"]))

    def prepare_page_fixture(self):
        path = "systems/S1/pages/main/PG-EDIT/PG-EDIT.xml"
        model = {"pageId": "PG-EDIT", "pageType": 1, "title": "Native model"}
        self.platform.pages.append({
            "systemId": "S1", "pageSubId": "main", "pageId": "PG-EDIT",
            "fileName": "PG-EDIT.xml", "versionMac": "v1", "pageType": 1,
            "xml": native_page.encode({**model, "title": "Export"}),
        })
        self.platform.native_pages["PG-EDIT"] = {"bean": model, "version": "v1"}
        self.assertTrue(self.api("pull")["complete"])
        self.platform.requests.clear()
        server = SourceHelperMcpServer(self.home, "test", enable_writes=True, enable_platform_tools=False)
        server.handle({"jsonrpc": "2.0", "id": 0, "method": "initialize",
                       "params": {"protocolVersion": "2025-11-25"}})
        server.handle({"jsonrpc": "2.0", "method": "notifications/initialized"})
        return path, model, server

    def test_mcp_opens_and_edits_native_page_in_local_write_mode(self):
        path, model, server = self.prepare_page_fixture()
        self.assertTrue(self.store.read(path)["readonly"])
        original = self.mcp_tool(server, "api_open_document", path=path)
        self.assertTrue(original["ok"], original)
        lease = original["data"]
        self.assertEqual(lease["metadata"]["pageSource"], page_source.ORIGIN)
        self.assertEqual(page_source.model(lease["content"]), model)
        self.assertEqual(lease["sourceHash"], digest(self.store.baseline(path)))
        first_requests = [(BASE + "getModulePage.htm", {"pageId": "PG-EDIT"}), (page_source.READ, None)]
        self.assertEqual(first_requests, self.platform.requests)
        preview = self.mcp_tool(server, "api_preview_document", leaseId=lease["leaseId"],
                                content=native_page.encode({**model, "title": "Local edit"}))
        self.assertTrue(preview["ok"], preview)
        saved = self.mcp_tool(server, "api_write_document", leaseId=lease["leaseId"],
                              previewId=preview["data"]["previewId"], idempotencyKey="fixture-edit")
        self.assertTrue(saved["ok"], saved)
        self.assertEqual(page_source.model(self.store.read(path)["content"])["title"], "Local edit")
        self.assertEqual(self.store.read(path)["sourceHash"], saved["data"]["afterHash"])
        reopened = self.mcp_tool(server, "api_open_document", path=path)
        self.assertTrue(reopened["ok"], reopened)
        self.assertEqual(first_requests, self.platform.requests)

    def test_document_index_recovery_and_old_journals_do_not_replay_writes(self):
        self.assertTrue(self.api("pull")["complete"])
        path = next(row["path"] for row in self.store.status() if row["path"].endswith("/first.gss"))
        lease = documents.open_document(self.workspace, path)
        draft = documents.preview(self.workspace, lease["leaseId"], "#return('changed')\n")
        args = (self.workspace, lease["leaseId"], draft["previewId"], "restore-index")
        with patch.object(index, "update", side_effect=OSError("index unavailable")):
            saved = documents.write(*args)
        self.assertEqual(saved["phase"], "INDEX_FAILED")
        self.assertEqual(saved["receiptStatus"], "PARTIAL")
        self.assertEqual(saved["localWrite"], "VERIFIED")
        self.assertEqual(saved["readbackStatus"], "VERIFIED")
        op = saved["operationId"]
        journal = self.workspace["contextDir"] / "api/documents/operations" / (op + ".json")
        self.assertEqual(json.loads(journal.read_text()), saved)
        with patch.object(ApiStore, "write", side_effect=AssertionError("unexpected replay")):
            restored = documents.resume_operation(self.workspace, op)
            self.assertEqual(restored["phase"], "VERIFIED")
            self.assertNotIn("indexError", restored)
            self.assertFalse(restored["mutationRetried"])
            self.assertEqual(restored["recoveryActions"], [])
            self.assertEqual(json.loads(journal.read_text()), restored)
            old = dict(restored, localWrite="NOT_STARTED", readbackStatus="NOT_PERFORMED",
                       receiptStatus="PENDING", mutation="PREPARED")
            journal.write_text(json.dumps(old))
            for item in (restored, documents.operation(self.workspace, op), documents.write(*args),
                         documents.find_operation(self.workspace, "restore-index"), documents.verify(self.workspace, op)):
                self.assertEqual(item["mutation"], "WRITE_STARTED")
                for key in ("localWrite", "receiptStatus", "readbackStatus"):
                    self.assertEqual(item[key], "VERIFIED")
            self.assertEqual(json.loads(journal.read_text()), old)
            with patch.object(ApiStore, "read", return_value={"sourceHash": saved["beforeHash"]}):
                mismatch = documents.resume_operation(self.workspace, op)
            self.assertFalse(mismatch["matchesAfter"])
            self.assertEqual(mismatch["phase"], "RECOVERY_REQUIRED")
            self.assertEqual(mismatch["receiptStatus"], "FAILED")
            self.assertEqual(mismatch["readbackStatus"], "MISMATCH")
            self.assertEqual(json.loads(journal.read_text()), old)

    def test_document_failure_states_replace_pending_without_claiming_success(self):
        self.assertTrue(self.api("pull")["complete"])
        path = next(row["path"] for row in self.store.status() if row["path"].endswith("/first.gss"))
        lease = documents.open_document(self.workspace, path)
        draft = documents.preview(self.workspace, lease["leaseId"], "#return('changed')\n")
        for key, error, status, mutation in (
            ("dirty", ApiError("API_EDITOR_DIRTY", "dirty"), "REJECTED", "REJECTED"),
            ("lost", OSError("interrupted"), "UNKNOWN", "WRITE_STARTED"),
        ):
            with patch.object(ApiStore, "write", side_effect=error), self.assertRaises(type(error)):
                documents.write(self.workspace, lease["leaseId"], draft["previewId"], key)
            record = documents.find_operation(self.workspace, key)
            self.assertEqual(record["receiptStatus"], status)
            self.assertEqual(record["mutation"], mutation)
            self.assertEqual(record["localWrite"], status)
            if status == "REJECTED":
                with patch.object(ApiStore, "read", return_value={"sourceHash": record["afterHash"]}):
                    checked = documents.resume_operation(self.workspace, record["operationId"])
                self.assertEqual(checked["phase"], "REJECTED")
                self.assertFalse(checked["mutationRetried"])

    def test_mcp_page_preparation_preserves_conflicts_and_local_edits(self):
        path, model, server = self.prepare_page_fixture()
        original = self.store.read(path)
        editor = editor_state.update(self.workspace, {
            "pid": os.getpid(), "documents": [{"path": path, "dirty": True}],
        })
        response = self.mcp_tool(server, "api_open_document", path=path)
        self.assertEqual("API_EDITOR_DIRTY", response["error"]["code"])
        self.assertEqual([], self.platform.requests)
        self.assertEqual(original, self.store.read(path))
        editor_state.update(self.workspace, {"editorToken": editor["editorToken"], "close": True})

        target = self.store.root / path
        target.chmod(0o600)
        local = native_page.encode({**model, "title": "Existing local edit"})
        target.write_bytes(local.encode())
        response = self.mcp_tool(server, "api_open_document", path=path)
        self.assertEqual("API_PAGE_EDIT_CONFLICT", response["error"]["code"])
        self.assertEqual([], self.platform.requests)
        self.assertEqual(local, self.store.read(path)["content"])
        self.assertEqual(original["baseHash"], self.store.read(path)["baseHash"])

        self.api("refresh", {"path": path})
        conflict = self.store.conflict(path)
        target.write_bytes(original["content"].encode())
        self.platform.requests.clear()
        response = self.mcp_tool(server, "api_open_document", path=path)
        self.assertEqual("API_PAGE_EDIT_CONFLICT", response["error"]["code"])
        self.assertEqual([], self.platform.requests)
        self.assertEqual(conflict["remoteHash"], self.store.conflict(path)["remoteHash"])
        self.assertEqual(original, self.store.read(path))

    def test_mcp_page_preparation_requires_editable_native_version_and_fresh_source(self):
        path, model, server = self.prepare_page_fixture()
        original = self.store.read(path)
        self.platform.native_pages["PG-EDIT"] = {"bean": {"pageId": "PG-EDIT"}, "version": None}
        response = self.mcp_tool(server, "api_open_document", path=path)
        self.assertEqual("API_PAGE_NATIVE_VERSION_REQUIRED", response["error"]["code"])
        self.assertEqual(original, self.store.read(path))

        self.platform.native_pages["PG-EDIT"] = {"bean": model, "version": "v1"}
        page = self.platform.pages[0]
        page["fileName"] = "moved.xml"
        response = self.mcp_tool(server, "api_open_document", path=path)
        self.assertEqual("API_REMOTE_PATH_CHANGED", response["error"]["code"])
        self.assertEqual(original, self.store.read(path))
        page["fileName"] = "PG-EDIT.xml"

        request = self.platform.request
        target = self.store.root / path
        local = native_page.encode({**model, "title": "Changed while loading"})

        def change_during_read(endpoint, params=None, *, form=None):
            if endpoint == page_source.READ:
                target.chmod(0o600)
                target.write_bytes(local.encode())
            return request(endpoint, params, form=form)

        with patch.object(self.platform, "request", side_effect=change_during_read):
            response = self.mcp_tool(server, "api_open_document", path=path)
        self.assertEqual("API_SOURCE_STALE", response["error"]["code"])
        self.assertEqual(local, self.store.read(path)["content"])
        self.assertEqual(original["baseHash"], self.store.read(path)["baseHash"])
        self.assertFalse(self.store._conflict_path(path).exists())

    @staticmethod
    def path(name):
        return f"datasources/D1/procedures/fixture/{name}.gss"

    def test_unchanged_pull_keeps_index_and_receipt_after_fetching_all_pages(self):
        initial = self.api("pull")
        initial_receipt = self.store.operation(initial["operationId"])
        self.assertTrue(initial["complete"])
        requests = self.platform.requests[:]
        self.platform.requests.clear()
        statements = []
        logs = []
        connect = sqlite3.connect

        def trace_baseline(path, *args, **kwargs):
            conn = connect(path, *args, **kwargs)
            if path == self.store.path:
                conn.set_trace_callback(statements.append)
            return conn

        with (
            patch.object(ApiStore, "_receipt", autospec=True, side_effect=ApiStore._receipt) as receipt,
            patch.object(index, "_index_item", side_effect=AssertionError("unchanged source was reindexed")),
            patch("providers.api.store.sqlite3.connect", side_effect=trace_baseline),
            output_to(logs.append),
        ):
            result = self.api("pull")
        self.assertEqual(requests, self.platform.requests)
        self.assertIn((BASE + "getNextPage.htm", {"guid": "fixture-next"}), requests)
        self.assertEqual([], result["updated"])
        self.assertEqual(initial["updated"], result["preserved"])
        self.assertEqual(initial["index"]["indexGeneration"], result["index"]["indexGeneration"])
        self.assertEqual(2, receipt.call_count)
        self.assertTrue(statements)
        self.assertFalse(any(sql.startswith("INSERT OR REPLACE INTO source") for sql in statements))
        for phase in ("远端源码下载", "本地源码更新", "索引核对与更新"):
            self.assertRegex(logs[-1], phase+r"\d+")
        self.assertIn(result["operationId"],logs[-1])
        self.assertIn("复用/无变化",logs[-1])
        self.assertIn("写入0B",logs[-1])
        progress = [line for line in logs if "本地源码更新 · 已处理" in line]
        total = result["downloadedFiles"]
        self.assertEqual([
            f"[谷神 API] 本地源码更新 · 已处理 0/{total} 个文件",
            f"[谷神 API] 本地源码更新 · 已处理 {total}/{total} 个文件",
        ], progress)
        final_receipt = self.store.operation(result["operationId"])
        for field in ("paths", "applied", "stage", "current", "conflicts"):
            self.assertEqual(initial_receipt[field], final_receipt[field])

    def test_package_refresh_removes_absent_functions_only_inside_selected_directory(self):
        self.api("pull")
        first, second = self.path("first"), self.path("second")
        package = first.rsplit("/", 1)[0]
        sibling = first.replace("/fixture/", "/fixture2/")
        self.store.publish([source_file(sibling, "other", "procedure", {
            "dataSourceId": "D1", "procedureId": "P2", "funId": "first", "subPath": "fixture2",
        })])
        index.rebuild(self.workspace)
        del self.platform.functions["second"]
        self.platform.repeat_page = True
        with self.assertRaises(ApiError) as error:
            self.api("refresh", {"prefix": package})
        self.assertEqual("API_PAGINATION_INVALID", error.exception.code)
        self.assertIn(second, self.store.paths())
        self.platform.repeat_page = False
        result = self.api("refresh", {"prefix": package})
        self.assertEqual([second], result["deleted"])
        self.assertFalse((self.store.root / second).exists())
        with patch.object(self.platform, "request", return_value=[]):
            result = self.api("refresh", {"prefix": package})
        self.assertEqual([first], result["deleted"])
        self.assertEqual("other", self.store.read(sibling)["content"])
        paths = {row["path"] for row in self.api("catalog", {"tree": True})["objects"]}
        self.assertEqual({sibling}, paths.intersection({first, second, sibling}))

    def test_datasource_refresh_removes_obsolete_inherited_companion(self):
        fun = self.platform.functions["first"]
        fun.update(isInhert="1", prodScript="inherited")
        self.api("pull")
        first = self.path("first")
        companion = first.replace(".gss", ".inherit.gss")
        self.assertTrue((self.store.root / companion).is_file())
        fun["isInhert"] = "0"
        result = self.api("refresh", {"prefix": "datasources/D1"})
        self.assertEqual([companion], result["deleted"])
        self.assertFalse((self.store.root / companion).exists())
        self.assertIn(first, self.store.paths())

    def test_procedure_category_refresh_preserves_locally_edited_remote_deletion(self):
        self.api("pull")
        first, second = self.path("first"), self.path("second")
        (self.store.root / first).write_bytes(b"local")
        self.platform.functions.clear()
        result = self.api("refresh", {"prefixes": ["datasources/D1/procedures"]})
        self.assertFalse(result["complete"])
        self.assertEqual([second], result["deleted"])
        self.assertEqual([first], [row["path"] for row in result["conflicts"]])
        self.assertEqual(b"local", (self.store.root / first).read_bytes())
        self.assertTrue(self.store.read(first)["metadata"]["remoteDeleted"])

    def test_incremental_index_matches_full_rebuild_after_metadata_edit_and_deletion(self):
        self.api("pull")
        first, second, third = map(self.path, ("first", "second", "third"))
        (self.store.root / first).write_bytes(b"#return('unindexed local edit')\n")
        self.platform.functions["first"]["funName"] = "New label"
        del self.platform.functions["second"]
        self.platform.functions["third"] = {"funId": "third", "funScript": "#return('new remote file')\n"}
        self.platform.functions["fourth"] = {"funId": "fourth", "funScript": "#return('other remote file')\n"}
        result = self.api("pull")
        self.assertTrue(result["complete"])
        self.assertIn(first, result["preserved"])
        self.assertNotIn(first, result["updated"])
        self.assertIn(second, result["deleted"])
        self.assertEqual(sorted([first, second, third, self.path("fourth")]), result["index"]["updatedPaths"])
        self.assertNotIn(second, self.store.paths())
        self.assertEqual("#return('unindexed local edit')\n", self.store.read(first)["content"])
        before = index.catalog(self.workspace)["objects"]
        hit = index.search(self.workspace, "unindexed local edit")["hits"]
        self.assertEqual([first], [row["path"] for row in hit])
        rebuilt = index.rebuild(self.workspace)
        self.assertEqual(before, index.catalog(self.workspace)["objects"])
        self.assertEqual(result["index"]["diagnostics"], rebuilt["diagnostics"])

    def test_a_later_pull_reconciles_a_publication_whose_index_update_failed(self):
        initial = self.api("pull")
        self.platform.functions["first"]["funScript"] = "#return('changed remote text')\n"
        with patch.object(index, "update", side_effect=RuntimeError("fixture index failure")):
            with self.assertRaisesRegex(RuntimeError, "fixture index failure"):
                self.api("pull")
        self.assertEqual(initial["index"]["indexGeneration"], index.catalog(self.workspace)["indexGeneration"])
        self.assertEqual("#return('changed remote text')\n", self.store.read(self.path("first"))["content"])
        result = self.api("pull")
        self.assertEqual([], result["updated"])
        self.assertEqual([self.path("first")], result["index"]["updatedPaths"])
        self.assertTrue(result["complete"])

    def test_pagination_failure_dirty_draft_and_conflict_protect_checkout(self):
        initial = self.api("pull")
        first = self.path("first")
        self.platform.functions["first"]["funScript"] = "#return('edited on platform')\n"
        self.platform.repeat_page = True
        with self.assertRaises(ApiError) as error:
            self.api("pull")
        self.assertEqual("API_PAGINATION_INVALID", error.exception.code)
        self.assertEqual("#return('alpha')\n", self.store.read(first)["content"])
        self.platform.repeat_page = False
        token = editor_state.update(self.workspace, {"pid": os.getpid(),
                                    "documents": [{"path": first, "dirty": True}]})["editorToken"]
        with self.assertRaises(ApiError) as error:
            self.api("pull")
        self.assertEqual("API_EDITOR_DIRTY", error.exception.code)
        self.assertEqual(initial["index"]["indexGeneration"], index.catalog(self.workspace)["indexGeneration"])
        editor_state.update(self.workspace, {"editorToken": token, "close": True})
        (self.store.root / first).write_bytes(b"#return('edited locally')\n")
        result = self.api("pull")
        self.assertFalse(result["downloadComplete"])
        self.assertFalse(result["complete"])
        self.assertEqual([first], [row["path"] for row in result["conflicts"]])
        self.assertEqual("#return('edited locally')\n", self.store.read(first)["content"])
        self.assertEqual("#return('alpha')\n", self.store.baseline(first))

    def test_older_index_and_changed_catalog_are_rebuilt(self):
        original = self.api("pull")
        with closing(sqlite3.connect(self.workspace["indexPath"])) as conn, conn:
            conn.execute("DELETE FROM gusen_sync_state WHERE state_key='pullCatalogFingerprint'")
        updated = self.api("pull")
        self.assertNotEqual(original["index"]["indexGeneration"], updated["index"]["indexGeneration"])
        self.assertNotIn("updatedPaths", updated["index"])
        self.platform.system_name = "Renamed fixture"
        renamed = self.api("pull")
        self.assertNotEqual(updated["index"]["indexGeneration"], renamed["index"]["indexGeneration"])
        self.assertNotIn("updatedPaths", renamed["index"])

    def test_page_menu_sync_validates_only_selected_systems_and_preserves_cache_on_failure(self):
        old_page = {"pageId": "PG-OLD", "pageSubId": "0F"}
        added_page = {"pageId": "PG-NEW", "pageSubId": "5F"}
        menu_pages = [old_page]
        menu = {"id": "group", "name": "Fixture group", "isDir": 1, "childs": [
            {"id": "entry", "name": "Fixture entry", "isDir": 0, "pages": menu_pages},
        ]}
        selected_menu = [{"systemId": "S1", "menus": [menu]}]
        self.platform.menu = [{"systemId": "S2"}, *selected_menu, {"systemId": "S3", "menus": []}]

        for page, action, selector in (
            (old_page, "pull", None),
            (added_page, "refresh", {"prefix": "systems/S1/pages"}),
        ):
            page_id = page["pageId"]
            self.platform.pages.append({
                **page, "pageType": 1, "fileName": f"{page_id}.xml", "versionMac": "v1",
                "xml": native_page.encode({"pageId": page_id, "title": "Fixture"}),
            })
            if page == added_page:
                menu_pages.append(page)
            self.platform.requests.clear()
            result = self.api(action, selector)
            self.assertTrue(result["downloadComplete"])
            self.assertNotIn("menuError", result)
            self.assertEqual(self.platform.requests.count((BASE + "getModuleTree.htm", None)), 1)
            catalog = self.api("catalog")
            self.assertIn(f"systems/S1/pages/{page['pageSubId']}/{page_id}/{page_id}.xml",
                          [obj["path"] for obj in catalog["objects"]])
            self.assertEqual(catalog["project"]["menuTree"], selected_menu)
            self.assertEqual(project_metadata(self.workspace, include_menu=True)["menuTree"], selected_menu)

        menu["name"] = "Renamed fixture group"
        result = self.api("pull")
        self.assertTrue(result["downloadComplete"])
        self.assertEqual(self.api("catalog")["project"]["menuTree"], selected_menu)

        scope = {"systemIds": ["S1"], "dataSourceIds": [], "allSystems": False}
        review = self.api("scope-save", scope)
        self.assertEqual(review["removedDataSourceIds"], ["D1"])
        self.api("scope-save", {**scope, "impactHash": review["impactHash"]})
        menu["name"] = "Menu after applying scope"
        result = self.api("pull")
        self.assertEqual(result["kind"], "scope-apply")
        self.assertTrue(result["downloadComplete"])
        self.assertNotIn("menuError", result)
        cached = self.api("catalog")["project"]["menuTree"]
        self.assertEqual(cached, selected_menu)

        self.assertEqual(self.api("system-menu")["menu"], {"list": self.platform.menu})
        self.assertEqual(project_metadata(self.workspace, include_menu=True)["menuTree"], cached)

        with (
            patch.object(self.platform, "menu", [{"systemId": "S1"}]),
            patch("providers.api.sync.client_for", return_value=self.platform),
        ):
            message = "系统菜单身份无效：Fixture（S1），缺少菜单列表字段（menus）"
            for action, payload in (
                ("pull", None),
                ("refresh", {"prefix": "systems/S1/pages"}),
                ("scope-apply", {"settings": scope}),
            ):
                with self.subTest(action=action):
                    result = self.api(action, payload)
                    self.assertTrue(result["complete"])
                    self.assertEqual(result["menuError"], {"code": "API_RESPONSE_INVALID", "message": message})
                    self.assertEqual(self.api("catalog")["project"]["menuTree"], cached)
            with self.assertRaises(ApiError) as failure:
                self.api("system-menu")
            self.assertEqual(failure.exception.code, "API_RESPONSE_INVALID")
            self.assertEqual(str(failure.exception), message)

        self.platform.menu_error = ApiError("API_HTTP_ERROR", "fixture menu unavailable")
        result = self.api("pull")
        self.assertTrue(result["downloadComplete"])
        self.assertEqual(result["menuError"]["code"], "API_HTTP_ERROR")
        self.assertEqual(self.api("catalog")["project"]["menuTree"], cached)

    def test_remote_deletion_preserves_local_work_and_drops_stale_index_entry(self):
        self.api("pull")
        first = self.path("first")
        (self.store.root / first).write_bytes(b"#return('keep my changes')\n")
        del self.platform.functions["first"]
        result = self.api("pull")
        self.assertFalse(result["complete"])
        self.assertEqual([first], [row["path"] for row in result["conflicts"]])
        self.assertEqual("#return('keep my changes')\n", self.store.read(first)["content"])
        self.assertTrue(self.store.read(first)["metadata"]["remoteDeleted"])
        self.assertNotIn(first, [obj["path"] for obj in index.catalog(self.workspace)["objects"]])

    def test_explicit_scope_apply_and_exact_refresh_use_their_original_index_routes(self):
        initial = self.api("pull")
        selected = {"systemIds": ["S1"], "dataSourceIds": [], "allSystems": False}
        review = self.api("scope-save", selected)
        self.assertTrue(review["requiresConfirmation"])
        self.api("scope-save", {**selected, "impactHash": review["impactHash"]})
        with patch.object(index, "reconcile_pull", side_effect=AssertionError("wrong index route")):
            scope = self.api("pull")
            self.assertEqual("scope-apply", scope["kind"])
            self.assertTrue(scope["complete"])
            self.assertNotEqual(initial["index"]["indexGeneration"], scope["index"]["indexGeneration"])
            self.platform.requests.clear()
            self.platform.functions["first"]["funScript"] = "#return('exact refresh')\n"
            first = self.path("first")
            refreshed = self.api("refresh", {"path": first})
        self.assertEqual([(BASE + "getProcFun.htm", {"procedureId": "P1", "funId": "first"})],
                         self.platform.requests)
        self.assertEqual([first], refreshed["updated"])
        self.assertEqual([first], refreshed["index"]["updatedPaths"])

    def test_native_page_comparison_and_pull_share_button_default_equivalence(self):
        page_id = "PG-BUTTON"
        path = f"systems/S1/pages/main/{page_id}/{page_id}.xml"
        metadata = {"systemId": "S1", "pageId": page_id, "pageSubId": "main",
                    "pageType": 1, "fileName": f"{page_id}.xml"}
        before_button = {"id": "BUTTON", "name": "Before", "isMoreBnt": 0, "isProduct": 0, "pcAndH5": 0}
        formatted_button = {"id": "BUTTON", "name": "Before", "authHide": {"isUse": 0, "hideType": 0},
                            "serviceEvents": {}, "params": {}}
        def page(button, title="Before", width=120):
            return {"pageId": page_id, "pageType": 1, "title": title, "views": {"rows": [{
                "component": {"id": "TABLE", "type": "table-main", "width": width, "buttons": [button]},
            }]}}

        original = page(before_button)
        base_source = SourceFile(path, native_page.encode(original), "page", metadata)
        self.store.publish([page_source.as_file(page_source.Snapshot(original, "v1"), base_source)])
        local = native_page.encode(page(formatted_button, width=120.0))
        (self.store.root / path).write_bytes(local.encode())
        status = next(row for row in self.api("status")["files"] if row["path"] == path)
        self.assertEqual(status["state"], "CLEAN")
        self.assertNotEqual(status["baseHash"], status["sourceHash"])
        self.assertEqual(self.api("status", {"changesOnly": True})["files"], [])
        self.assertEqual(self.api("diff", {"path": path, "view": "readable"})["totalChanges"], 0)
        comparison = self.api("page", {"action": "comparison", "path": path, "sourceHash": status["sourceHash"]})
        self.assertEqual(comparison["changes"]["total"], 0)
        self.assertTrue(comparison["formatOnly"])
        self.assertEqual(json.loads(comparison["baseSourceText"]), original)
        raw = self.api("diff", {"path": path, "view": "raw"})
        self.assertEqual((base_source.content, local), (raw["before"], raw["after"]))
        self.assertEqual(raw["sourceHash"], status["sourceHash"])

        # A genuine local button change and a platform change in the same XML
        # line can be merged using the native model and its current version.
        edited = {**formatted_button, "name": "Local"}
        (self.store.root / path).write_bytes(native_page.encode(page(edited)).encode())
        remote = page(formatted_button, title="Platform")
        self.platform.native_pages[page_id] = {"bean": remote, "version": "v2"}
        self.platform.pages = [{**metadata, "versionMac": "v2", "xml": native_page.encode(page(before_button))}]
        for action, payload in (("pull", None), ("refresh", {"prefix": "systems/S1/pages/main"})):
            with self.subTest(action=action):
                refreshed = self.api(action, payload)
                self.assertTrue(refreshed["complete"])
                self.assertEqual(refreshed["conflicts"], [])
                self.assertEqual(page_source.model(self.store.baseline(path)), remote)
                self.assertEqual(page_source.model(self.store.read(path)["content"]), page(edited, title="Platform"))
                diff = self.api("diff", {"path": path, "view": "readable"})
                self.assertEqual(diff["totalChanges"], 1)
                self.assertIn("/buttons/0/name", diff["after"])

        remote = page({**formatted_button, "name": "Platform button"}, title="Platform")
        self.platform.native_pages[page_id] = {"bean": remote, "version": "v3"}
        self.platform.pages[0]["versionMac"] = "v3"
        refreshed = self.api("pull")
        self.assertEqual([row["path"] for row in refreshed["conflicts"]], [path])
        self.assertEqual(page_source.model(self.store.read(path)["content"]), page(edited, title="Platform"))
        self.assertEqual(self.api("conflict", {"path": path, "view": "readable"})["totalChanges"], 1)

    def test_update_source_recovers_the_accepted_page_without_replaying_upload(self):
        page_id = "PG-RECOVER"
        path = f"systems/S1/pages/main/{page_id}/{page_id}.xml"
        metadata = {"systemId": "S1", "pageId": page_id, "pageSubId": "main",
                    "pageType": 1, "fileName": f"{page_id}.xml"}
        def page(field, *, native=False):
            search = {"type": "text", "id": "SEARCH-ID", "fieldId": "FILTER"}
            date = {"type": "datetime", "id": "DATE-ID", "fieldId": "CHANGE_TIME"}
            if native:
                search.update(isDisExtraSearch=0, pcAndH5=0)
                date.update(dataType="DATETIME", isDisExtraSearch=0)
                datasource, params = {"isProduct": 0}, {"isNeedSum": 0.0}
            else:
                search.update(isEndDate=0, isMust=0, selectBox={"forceSelection": 0})
                date.update(editable=0, isMust=0, selectBox={"forceSelection": 0})
                datasource, params = {}, {}
            button = {"id": "BUTTON", "name": "Confirm"}
            modal_save = {"id": "MODAL-SAVE", "name": "Save"}
            if native:
                button.update(isMoreBnt=0, isProduct=0, pcAndH5=0)
                modal_save.update(isDisDbClick=0, isMoreBnt=0, pcAndH5=0)
            else:
                button.update(authHide={"hideType": 0, "isUse": 0}, params={}, serviceEvents={})
            return {"pageId": page_id, "pageType": 1, "modalSaveBnt": modal_save, "views": {"rows": [
                {"component": {"type": "search-box", "fields": [search]}},
                {"component": {"type": "table-main", "fields": [field, date], "buttons": [button],
                               "datasource": datasource, "params": params}},
            ]}}

        field = {"id": "NATIVE-ID", "fieldId": "FIXTURE", "type": "text", "width": 120}
        base = page({**field, "width": 100}, native=True)
        candidate = page({**field, "editable": 0, "selectBox": {"forceSelection": 0}})
        accepted = page({**field, "isDisLabel": 0, "isDisExtraSearch": 0}, native=True)
        self.assertTrue(page_source.saved_model_matches(candidate, accepted))
        self.assertFalse(page_source.saved_model_matches(candidate, {
            **accepted, "modalSaveBnt": {**accepted["modalSaveBnt"], "isMoreBnt": 1},
        }))
        for row, parent, field_index, key, value in (
            (0, "fields", 0, "isMust", 1),
            (1, "fields", 1, "dataType", "DATE"),
            (1, "fields", 1, "selectBox", {"forceSelection": 0, "codeType": "configured"}),
            (1, "params", None, "isNeedSum", 1),
            (1, "datasource", None, "isProduct", 1),
            (1, "buttons", 0, "isProduct", 1),
            (1, "buttons", 0, "pcAndH5", "0"),
            (1, "buttons", 0, "isMoreBnt", False),
            (1, "buttons", 0, "authHide", {"hideType": 1, "isUse": 0}),
            (1, "buttons", 0, "authHide", {"hideType": 0, "isUse": 1, "auth": "change"}),
            (1, "buttons", 0, "serviceEvents", {"clickScript": "return 1;"}),
        ):
            with self.subTest(key=key):
                changed = deepcopy(accepted)
                target = changed["views"]["rows"][row]["component"][parent]
                if field_index is not None:
                    target = target[field_index]
                target[key] = value
                self.assertFalse(page_source.saved_model_matches(candidate, changed))
        base_source = SourceFile(path, native_page.encode(base), "page", metadata)
        self.store.publish([page_source.as_file(page_source.Snapshot(base, "before"), base_source)])
        submitted = native_page.encode(candidate)
        (self.store.root / path).write_bytes(submitted.encode())
        operation_id = "123456789abcdef0123456789abcdef0"
        original = {
            "operationId": operation_id, "kind": "upload", "stage": "PARTIAL",
            "paths": [path, "unattempted.xml"],
            "results": [{"path": path, "stage": "UNKNOWN", "pageProtocol": "native-json",
                         "nativeAcceptedVersion": "accepted", "submittedHash": digest(submitted),
                         "submittedModelHash": page_source.fingerprint(candidate),
                         "code": "API_PAGE_NATIVE_READBACK_MISMATCH"}],
        }
        self.store._receipt(original)
        folder = self.store.directory / "operations" / operation_id
        (folder / ("submitted-" + digest(path) + ".txt")).write_bytes(submitted.encode())
        (folder / ("submitted-native-" + digest(path) + ".json")).write_text(json.dumps(candidate), encoding="utf-8")
        self.platform.pages = [{**metadata, "versionMac": "accepted", "xml": native_page.encode(accepted)}]
        ordinary_request = self.platform.request
        observed_version = "unrelated"
        observed_model = accepted
        self.platform.session = {"userId": "reader"}

        def request(endpoint, params=None, *, form=None):
            if endpoint in {page_source.INFO, page_source.READ}:
                self.assertEqual(form, {"pageId": page_id})
                if endpoint == page_source.INFO:
                    return {"page": {"pageId": page_id, "systemId": "S1", "checkOutUserId": "another-owner"}}
                return {"bean": observed_model, "version": observed_version}
            return ordinary_request(endpoint, params, form=form)

        with patch.object(self.platform, "request", side_effect=request):
            mismatched = self.api("verify-upload", {"operationId": operation_id})
            self.assertEqual(mismatched["results"][0]["stage"], "UNKNOWN")
            self.assertEqual(mismatched["results"][0]["code"], "API_PAGE_NATIVE_READBACK_MISMATCH")
            self.assertIn("回读版本", mismatched["results"][0]["message"])
            self.assertEqual(self.store.read(path)["content"], submitted)
            with self.assertRaisesRegex(ApiError, "其他用户签出"):
                page_source.read(self.platform, metadata, check_info=True)

            # A matching version alone cannot verify a missing script or setting.
            observed_version = "accepted"
            observed_model = {**accepted, "pageSetup": {"afterSaveScript": "return 1;"}}
            genuine = self.api("verify-upload", {"operationId": operation_id})
            self.assertEqual(genuine["results"][0]["stage"], "UNKNOWN")
            self.assertEqual(genuine["results"][0]["code"], "API_PAGE_NATIVE_READBACK_MISMATCH")
            self.assertEqual(self.store.read(path)["content"], submitted)
            self.assertEqual(page_source.model(self.store.baseline(path)), base)

            observed_model = accepted
            self.platform.pages[0]["versionMac"] = "directory-version"
            later_title = "Changed while the earlier save was being checked"
            later = {**candidate, "title": later_title}
            (self.store.root / path).write_bytes(native_page.encode(later).encode())
            result = self.api("pull")
        self.assertTrue(result["downloadComplete"])
        self.assertEqual(result["uploadState"], "NOT_PERFORMED")
        self.assertEqual(result["uploadRecovery"], [
            {"path": path, "operationId": operation_id, "stage": "REMOTE_READBACK_VERIFIED"},
        ])
        receipt = self.store.operation(operation_id)
        self.assertEqual(receipt["stage"], "PARTIAL")
        self.assertEqual(receipt["results"][0]["nativeRemoteVersion"], "accepted")
        self.assertEqual(receipt["results"][0]["stage"], "REMOTE_READBACK_VERIFIED")
        self.assertEqual(len(receipt["results"]), 1)
        current = self.store.read(path)
        self.assertNotEqual(current["sourceHash"], current["baseHash"])
        self.assertEqual(page_source.model(self.store.baseline(path)), accepted)
        self.assertEqual(page_source.model(current["content"]), {**accepted, "title": later_title})
        self.assertNotIn(page_source.SAVE, [endpoint for endpoint, _ in self.platform.requests])
