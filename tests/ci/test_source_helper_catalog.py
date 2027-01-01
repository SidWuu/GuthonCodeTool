"""Verify source-helper discovery, dispatch and permissions against temporary workspaces."""
import json
import sqlite3
from contextlib import closing
from unittest.mock import patch

from common.source_facts import exact_procedure
from providers.api.client import ApiError
from providers.api.local_mutation import error_recovery_actions
from providers.api.session_proxy import _stale_owner_error
from providers.source_helper import SourceHelperMcpServer
from test_provider_regressions import WorkspaceCase


class SourceHelperCatalogTest(WorkspaceCase):
    def server(self, **options):
        server = SourceHelperMcpServer(self.home, "fixture", **options)
        server.handle({"jsonrpc": "2.0", "id": 1, "method": "initialize",
                       "params": {"protocolVersion": "2025-11-25"}})
        server.handle({"jsonrpc": "2.0", "method": "notifications/initialized"})
        return server

    def call(self, server, key, name, **args):
        return server.handle({"jsonrpc": "2.0", "id": 2, "method": "tools/call",
                              "params": {"name": name, "arguments": {"workspaceKey": key, **args}}})

    def caps(self, server, key, **args):
        result = self.call(server, key, "get_workspace_source_capabilities", **args)["result"]
        self.assertFalse(result["isError"], result)
        return result["structuredContent"]["data"]

    def test_exact_identity_rejects_alias_collision_and_out_of_scope_records(self):
        with closing(sqlite3.connect(":memory:")) as conn:
            conn.execute("""CREATE TABLE gusen_source_record (
                scope_id, provider, source_table, data_source_id, source_id, source_alias_id, fun_id, status)""")
            row = ("ws", "api", "procedure", "D", "P", "pkg", "run", "OK")
            insert = "INSERT INTO gusen_source_record VALUES (?, ?, ?, ?, ?, ?, ?, ?)"
            for column, other in enumerate(("other", "database", "page", "D2", None, None, "run2", "OUT_OF_SCOPE")):
                if other:
                    conn.execute(insert, (*row[:column], other, *row[column+1:]))
            args = (conn, "ws", "api", "D", "pkg", "run")
            with self.assertRaises(ValueError):
                exact_procedure(*args)
            conn.execute(insert, row)
            self.assertEqual(exact_procedure(*args), row)
            conn.execute(insert, (*row[:4], "pkg", "another", *row[6:]))
            with self.assertRaises(ValueError):
                exact_procedure(*args)

    def test_legacy_database_has_no_checkout_procedure_shortcut(self):
        workspace = self.register("database")
        server = self.server(enable_writes=False)
        original = server._workspace_routes(workspace)
        legacy = server._workspace_routes({**workspace, "databaseCheckout": False})
        self.assertIn("read_procedure", original["source_read"])
        self.assertNotIn("read_procedure", legacy["source_read"])
        self.assertIn("database_read_workcopy", legacy)
        self.assertIn("read_procedure", server._workspace_routes(workspace)["source_read"])

    def test_inventory_budget_unique_dispatch_and_permission_hints(self):
        for writes, platform, budget in [(False, True, 18), (True, False, 36), (True, True, 41)]:
            server = self.server(enable_writes=writes, enable_platform_tools=platform)
            tools = server.handle({"jsonrpc": "2.0", "id": 2, "method": "tools/list"})["result"]["tools"]
            self.assertEqual(len(tools), budget)
            self.assertLess(len(json.dumps(tools)), 48000)
            by_name = {tool["name"]: tool for tool in tools}
            self.assertEqual(len(tools), len(by_name))
            self.assertEqual(set(server.routes) | {"get_workspace_source_capabilities"}, set(by_name))
            seen = set()
            for name, modes in server.routes.items():
                hints = by_name[name]["annotations"]
                if not writes:
                    self.assertTrue(hints["readOnlyHint"], name)
                if name.startswith("platform_"):
                    self.assertTrue(platform and writes and hints["openWorldHint"])
                    self.assertNotIn("database", modes)
                for mode, choices in modes.items():
                    for action, native in choices.items():
                        key = (mode, native["name"])
                        self.assertNotIn(key, seen)
                        seen.add(key)
                        if action:
                            self.assertIn(action, by_name[name]["inputSchema"]["properties"]["action"]["enum"])
                        if not native["annotations"]["readOnlyHint"]:
                            self.assertFalse(hints["readOnlyHint"], name)
                        if native["annotations"]["destructiveHint"]:
                            self.assertTrue(hints["destructiveHint"], name)
            if platform and writes:
                for name in ("api_preview_document", "api_write_document", "api_verify_document_operation",
                             "api_apply_source_batch", "api_verify_source_batch", "svn_preview_procedure",
                             "svn_update_procedure", "svn_update_page_structure", "database_preview_workcopy",
                             "database_save_workcopy"):
                    self.assertIn(name, by_name)
                    self.assertNotIn("args", by_name[name]["inputSchema"]["properties"])
                for mode, provider in server.providers.items():
                    excluded = {"api": set(), "database": set(),
                                "svn": {"resolve_workspace", "get_runtime_status", "search_all_workspaces",
                                        "resolve_database_target"}}[mode]
                    self.assertEqual({t["name"] for t in provider.tools} - excluded,
                                     {op for provider_mode, op in seen if provider_mode == mode})

    def test_first_lookup_describes_common_args_from_enabled_native_contracts(self):
        keys = {mode: self.register(mode)["workspaceKey"] for mode in ("api", "svn", "database")}
        for writes in (False, True):
            server = self.server(enable_writes=writes, enable_platform_tools=True)
            for mode, key in keys.items():
                data = self.caps(server, key)
                hints = data["argHints"]
                self.assertEqual(mode == "api", "api_read_procedure" in data["tools"])
                self.assertEqual(mode in ("database", "svn"), "read_procedure" in data["actions"]["source_read"])
                self.assertNotIn("platform_apply", hints)
                self.assertNotIn("read_objects_batch", hints["source_read"])
                self.assertEqual("svnContext" in data, mode == "svn")
                if not writes:
                    self.assertNotIn("source_prepare", hints)
                if mode == "svn":
                    self.assertIn("get_indexed_context", data["svnContext"])
                    self.assertIn("PAGE only", data["svnContext"])
                    self.assertIn("get_indexed_context", hints["source_read"])
                else:
                    field = "path" if mode == "api" else "recordId:integer"
                    self.assertEqual(field, hints["source_read"]["read_source"].split(",")[0])
                for group, actions in hints.items():
                    for action, signature in actions.items():
                        self.assertIn(action, data["actions"][group])
                        schema = self.caps(server, key, tool=group, action=action)["argsSchema"]
                        fields = signature.split(",") if signature else []
                        self.assertEqual(len(fields), len(schema["properties"]))
                        for field in fields:
                            name, _, suffix = field.partition(":")
                            arg = name.rstrip("?")
                            self.assertEqual(arg in schema["required"], not name.endswith("?"))
                            prop = schema["properties"][arg]
                            if "enum" in prop:
                                self.assertEqual(suffix.split("|"), prop["enum"])
                            else:
                                self.assertEqual(suffix or "string", prop["type"])

    def test_grouped_contracts_are_workspace_specific_and_preserve_native_validation(self):
        api = self.register("api")["workspaceKey"]
        db = self.register("database")["workspaceKey"]
        svn = self.register("svn")["workspaceKey"]
        server = self.server(enable_platform_tools=True)
        for key, required in ((api, ["path"]), (db, ["recordId"])):
            data = self.caps(server, key, tool="source_read", action="read_source")
            self.assertEqual(required, data["argsSchema"]["required"])
            self.assertNotIn("workspaceKey", data["argsSchema"]["properties"])
        self.assertIn("query", self.caps(server, api, tool="source_search",
                                         action="search_sources")["argsSchema"]["required"])
        self.assertIn("keyword", self.caps(server, svn, tool="source_search",
                                           action="search_sources")["argsSchema"]["required"])
        db_caps = self.caps(server, db)
        self.assertNotIn("database_create_workcopy", db_caps["tools"])
        self.assertFalse(db_caps["platformTools"])
        self.assertIn("legacy-source", db_caps["cliFallbackCommands"])
        self.assertFalse(any(name.startswith("platform_") for name in db_caps["tools"]))
        for key, name, arguments in [
            (db, "api_read_procedure", {}), (svn, "api_read_procedure", {}),
            (api, "source_read", {"action": "read_procedure"}), (svn, "source_read", {"action": "read_platform_reference"}),
            (db, "database_create_workcopy", {}), (db, "platform_apply", {"action": "apply_page_lifecycle"}),
            (svn, "source_read", {"action": "read_source"}), (db, "api_open_document", {"path": "x"}),
        ]:
            result = self.call(server, key, name, **arguments)["result"]["structuredContent"]
            self.assertEqual("SOURCE_MODE_MISMATCH", result["error"]["code"])
        with patch.object(server.providers["api"], "_call") as invoke:
            result = self.call(server, api, "source_read", action="read_source", args={"recordId": 12})
            self.assertEqual("INVALID_ARGUMENT", result["result"]["structuredContent"]["error"]["code"])
            result = self.call(server, api, "platform_apply", action="create_procedure_function", args={})
            self.assertEqual("NOT_STARTED", result["result"]["structuredContent"]["error"]["mutation"]["state"])
            invoke.assert_not_called()
            invoke.return_value = {}
            self.call(server, api, "source_page", action="get_page_design_contract")
            invoke.assert_called_once_with("get_page_design_contract", {})

    def test_hidden_and_cross_workspace_calls_cannot_dispatch(self):
        key = self.register("api")["workspaceKey"]
        for writes in (True, False):
            server = self.server(enable_writes=writes)
            cases = [
                ("api_search_sources", {"query": "x"}), ("source_write", {}), ("api_upload_sources", {}),
                ("platform_query", {"action": "preview_page_lifecycle"}),
                ("source_search", {"action": "search_sources", "args": {"workspaceKey": "other"}}),
                ("source_read", {"action": "read_source", "path": "x"}),
                ("source_read", {"action": "write_document"}), ("source_status", {"action": "platform_request"}),
                ("get_workspace_source_capabilities", {"tool": "source_read"}),
            ]
            if not writes:
                cases.extend([("api_write_document", {}), ("source_prepare", {"action": "close_document"})])
            with patch.object(server.providers["api"], "handle") as dispatch:
                for name, args in cases:
                    self.assertEqual(-32602, self.call(server, key, name, **args)["error"]["code"], name)
                dispatch.assert_not_called()

    def test_platform_changes_require_an_enabled_api_workspace_and_explicit_confirmation(self):
        api, svn, db = (self.register(mode)["workspaceKey"] for mode in ("api", "svn", "database"))
        server = self.server(enable_platform_tools=True)
        limited = [self.server(), self.server(enable_writes=False, enable_platform_tools=True)]
        for action, path in (("platform_request", "/develop/example.htm"),
                             ("sync_database_structure", "datasources/D/tables/demo.json")):
            with self.subTest(action=action), patch.object(server.providers["api"], "_online") as online:
                contract = self.caps(server, api, tool="platform_apply", action=action)["argsSchema"]
                self.assertIn("confirm", contract["required"])
                self.assertEqual([True], contract["properties"]["confirm"]["enum"])
                for srv in limited:
                    self.assertNotIn("platform_apply", self.caps(srv, api)["tools"])
                    result = self.call(srv, api, "platform_apply", action=action, args={"path": path, "confirm": True})
                    self.assertEqual(-32602, result["error"]["code"])
                for key in (svn, db):
                    self.assertNotIn(action, self.caps(server, key)["actions"].get("platform_apply", []))
                    result = self.call(server, key, "platform_apply", action=action, args={"path": path, "confirm": True})
                    self.assertEqual("SOURCE_MODE_MISMATCH", result["result"]["structuredContent"]["error"]["code"])
                for extra in ({}, {"confirm": False}, {"confirm": 1}, {"confirm": True, "unknown": 1}):
                    result = self.call(server, api, "platform_apply", action=action, args={"path": path, **extra})
                    error = result["result"]["structuredContent"]["error"]
                    self.assertEqual("NOT_STARTED", error["mutation"]["state"])
                    self.assertEqual("INVALID_ARGUMENT", error["code"])
                online.assert_not_called()

    def test_platform_request_same_key_returns_original_receipt_without_replaying(self):
        key = self.register("api")["workspaceKey"]
        server = self.server(enable_platform_tools=True)
        args = {"path": "/develop/example.htm", "method": "POST", "confirm": True, "idempotencyKey": "first"}

        def apply(payload):
            reply = self.call(server, key, "platform_apply", action="platform_request", args=payload)
            self.assertIn("result", reply, reply)
            return reply["result"]["structuredContent"]

        with patch("providers.api.cli.client_for") as client:
            send = client.return_value.request
            send.return_value = {"value": "fixture"}
            first = apply(args)
            self.assertTrue(first["ok"], first)
            self.assertFalse(first["data"]["truncated"])
            repeated = apply(args)
            self.assertTrue(repeated["ok"], repeated)
            self.assertEqual(repeated["data"]["operationId"], first["data"]["operationId"])
            self.assertEqual(repeated["data"]["readbackStatus"], "NOT_PERFORMED")
            self.assertFalse(repeated["data"]["mutationRetried"])
            self.assertNotIn("content", repeated["data"])
            conflict = apply({**args, "path": "/develop/other.htm"})
            self.assertEqual(conflict["error"]["code"], "API_IDEMPOTENCY_CONFLICT")
            send.assert_called_once()

            send.side_effect = ApiError("API_CONNECTION_FAILED", "lost")
            unknown = {**args, "idempotencyKey": "lost"}
            failure = apply(unknown)
            pending = apply(unknown)
            self.assertFalse(pending["ok"], pending)
            self.assertFalse(pending["complete"])
            self.assertEqual(pending["data"]["stage"], "UNKNOWN")
            self.assertEqual(pending["data"]["operationId"], failure["error"]["mutation"]["operationId"])
            self.assertEqual(send.call_count, 2)

    def test_delegated_platform_error_preserves_uncertainty_and_original_lookup(self):
        from providers.api import session_proxy

        key = self.register("api")["workspaceKey"]
        server = self.server(enable_platform_tools=True)
        path = session_proxy.descriptor_path(self.home, key)
        path.parent.mkdir(parents=True, exist_ok=True)
        path.write_text(json.dumps({"schemaVersion": 1, "workspaceKey": key, "token": "a" * 64,
                                    "url": "http://127.0.0.1:1/mcp-api"}))
        args = {"path": "/develop/example.htm", "method": "POST", "confirm": True, "idempotencyKey": "lost"}
        for fields, expected in (
            ({"code": "API_CONNECTION_FAILED"}, "WRITE_STARTED"),  # Older Nexus only sends code and message.
            ({"code": "API_HTTP_ERROR", "operationId": "b" * 32}, "WRITE_STARTED"),
            ({"code": "TOOLHOST_EXIT", "outcomeKnown": False}, "WRITE_STARTED"),
            ({"code": "QUEUE_FULL", "dispatched": False}, "NOT_STARTED"),
            ({"code": "API_INPUT_INVALID"}, "NOT_STARTED"),
        ):
            with self.subTest(fields=fields), patch.object(session_proxy.http.client, "HTTPConnection") as http:
                response = http.return_value.getresponse.return_value
                response.status = 400
                response.read.return_value = json.dumps({"error": {**fields, "message": "fixture"}}).encode()
                reply = self.call(server, key, "platform_apply", action="platform_request", args=args)
                error = reply["result"]["structuredContent"]["error"]
                http.return_value.request.assert_called_once()
                self.assertEqual(error["code"], fields["code"])
                self.assertEqual(error["mutation"]["state"], expected)
                self.assertEqual(error["mutation"]["idempotencyKey"], args["idempotencyKey"])
                self.assertEqual(error["mutation"]["path"], args["path"])
                if expected == "WRITE_STARTED":
                    self.assertFalse(error["outcomeKnown"])
                    lookup = error["recoveryActions"][0]
                    self.assertEqual(lookup["command"], "source_status")
                    self.assertEqual(lookup["args"]["action"], "get_api_operation")
                    self.assertEqual(lookup["args"]["args"], {"operationId": fields["operationId"]}
                                     if "operationId" in fields else {"idempotencyKey": "lost"})

    def test_recovery_commands_match_discovered_actions_and_original_identity(self):
        key = self.register("api")["workspaceKey"]
        server = self.server(enable_platform_tools=True)
        caps = self.caps(server, key)
        args = {"workspaceKey": key, "operationId": "a" * 32}
        stale = _stale_owner_error(key, 12345, "upload-reviewed", args)
        steps = list(stale.details["recoveryActions"])
        for name in ("upload_sources", "apply_page_lifecycle", "upload_module_parameters",
                     "create_procedure_function", "platform_request", "sync_database_structure"):
            for state in ("NOT_STARTED", "WRITE_STARTED"):
                steps.extend(error_recovery_actions(name, args, ApiError("FIXTURE", "fixture"), {"state": state}))
        for step in steps:
            name, params = step["command"], step["args"]
            self.assertIn(name, caps["tools"])
            self.assertEqual(key, params["workspaceKey"])
            if name in caps["actions"]:
                self.assertIn(params["action"], caps["actions"][name])
                self.assertNotIn("workspaceKey", params.get("args", {}))
        lookup = next(item for item in steps if item["action"] == "inspect-operation")
        self.assertEqual({"workspaceKey": key, "action": "get_api_operation",
                          "args": {"operationId": args["operationId"]}}, lookup["args"])

    def test_stdio_cached_inventory_gets_one_refresh_without_dispatching_legacy_tools(self):
        from io import StringIO
        from providers.source_helper import serve_stdio
        requests = [
            {"id": 1, "method": "initialize", "params": {"protocolVersion": "2025-11-25"}},
            {"method": "notifications/initialized"},
            {"id": 2, "method": "tools/call", "params": {"name": "api_search_sources", "arguments": {}}},
            {"id": 3, "method": "tools/call", "params": {"name": "api_read_source", "arguments": {}}},
            {"id": 4, "method": "tools/list"},
        ]
        with patch("providers.source_helper.gusen_hub.load_config", side_effect=AssertionError("no dispatch")):
            output = StringIO()
            source = StringIO("".join(json.dumps({"jsonrpc": "2.0", **msg}) + "\n" for msg in requests))
            serve_stdio(self.home, "fixture", enable_platform_tools=True, input_stream=source, output_stream=output)
        frames = [json.loads(line) for line in output.getvalue().splitlines()]
        responses = {frame["id"]: frame for frame in frames if "id" in frame}
        self.assertTrue(responses[1]["result"]["capabilities"]["tools"]["listChanged"])
        self.assertEqual([frame for frame in frames if "id" not in frame],
                         [{"jsonrpc": "2.0", "method": "notifications/tools/list_changed"}])
        self.assertEqual(len(responses[4]["result"]["tools"]), 41)
        for i in (2, 3):
            self.assertEqual(responses[i]["error"]["code"], -32602)
            self.assertIn("tools/list", responses[i]["error"]["message"])

    def test_current_catalog_clients_get_no_spurious_refresh(self):
        server = self.server(enable_platform_tools=True)
        sent = []
        server.notify_tools_changed = lambda: sent.append(True)
        server.handle({"jsonrpc": "2.0", "id": 10, "method": "tools/list"})
        self.caps(server, self.register("api")["workspaceKey"])
        self.assertEqual(sent, [])
        self.call(server, "missing", "api_read_platform_reference")
        self.assertEqual(sent, [True])
