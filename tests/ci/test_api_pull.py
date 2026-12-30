"""Full API pull through the CLI with a local, paged platform fixture."""

from contextlib import closing
from copy import deepcopy
import base64
import json
import os
import sqlite3
from unittest.mock import patch
from urllib.parse import unquote

from providers.api import cli, editor_state, index, native_page, page_source, session_proxy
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
            result = self.api("scope-apply", {"settings": scope})
        self.assertEqual(1, result["cleanup"]["removedCount"])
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
            self.assertEqual((home, key), (self.home, self.key))
            return cli.execute(self.workspace, action, payload)

        with patch.object(self.platform, "request", side_effect=request), patch.object(
            session_proxy, "execute", side_effect=nexus_session
        ) as delegate:
            pending = self.mcp_tool(server, "api_upload_sources", **options)
            self.assertFalse(pending["ok"])
            self.assertEqual(pending["data"]["results"][0]["stage"], "UNKNOWN")
            duplicate = self.api("upload-reviewed", options)
            self.assertEqual(duplicate["operationId"], options["operationId"])
            self.assertEqual(duplicate["results"][0]["stage"], "UNKNOWN")
            replay = self.mcp_tool(server, "api_upload_sources", **options)
            self.assertEqual(replay["data"], pending["data"])
            changed = self.mcp_tool(server, "api_upload_sources", **{
                **options, "expectedHashes": {path: "c" * 64},
            })
            self.assertEqual(changed["error"]["code"], "API_UPLOAD_OPERATION_MISMATCH")
            original = self.mcp_tool(server, "api_get_api_operation", operationId=options["operationId"])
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
        self.assertIn("## remote", self.store.read(path)["content"])
        self.assertFalse(any(endpoint.endswith("/commitProcFun.htm") for endpoint, _ in self.platform.requests))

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
                reread = self.mcp_tool(server, "api_read_source", path=path)["data"]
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
            self.assertTrue(any(f"{phase}结束 · 耗时" in line for line in logs))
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
        self.api("scope-save", scope)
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
        self.api("scope-save", {"systemIds": ["S1"], "dataSourceIds": [], "allSystems": False})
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
