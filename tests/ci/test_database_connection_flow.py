"""Public synthetic fixtures only. No machine DBX configuration, keychain or database."""
import asyncio
import copy
import io
import json
import os
from pathlib import Path
import sys
import tempfile
import unittest
from unittest.mock import patch

import guthon_tool
from common import database_cli as cli
from common import database_dbx as dbx
from common import database_dbx_mcp as mcp
from common import database_readonly as readonly
from common import database_operations as operations
from common import database_test_artifacts as artifacts
from common import config_store, gusen_hub
from common.runtime_paths import runtime_home_context
from common.workspace_config import create_workspace

KEY = "projects.sample"
SQL = "SELECT COUNT(*) AS total FROM DEMO_ORDER WHERE TENANT_ID=7 AND ORDER_ID=1001"


def definition(environment="dev"):
    return dict(targetId=environment + "-trade", environment=environment, engine="mysql", host="db.invalid",
                port=3306, database="trade", username="reader", password="fixture-only")


def capture(columns, *rows, **kwargs):
    return {"result": {"columns": columns, "rows": list(rows), "truncated": False, **kwargs}}


class FakeDbx:
    def __init__(self):
        self.tools = {mcp.LIST, mcp.QUERY}
        self.row = dict(id="dbx-test", db_type="mysql", host="db.invalid", port=3306, name="任意环境名称",
                        database="trade", note="private-note", group_path=["private-folder"], password="private-demo")
        self.identity = capture(["database_name"], ["trade"])
        self.business = capture(["total"], ["2"])
        self.calls = []

    async def call(self, name, args):
        self.calls.append((name, args))
        if name == mcp.LIST:
            return {"connections": [self.row, {"id": "skip", "name": "other", "db_type": "sqlite"}]}
        if name != "dbx_query":
            raise AssertionError(name)
        return self.identity if args["max_rows"] == 10 and "database_name" in args["sql"] else self.business


class DatabaseConnectionFlowTest(unittest.TestCase):
    def setUp(self):
        self.home = Path(self.enterContext(tempfile.TemporaryDirectory()))
        self.enterContext(runtime_home_context(self.home))
        guthon_tool.setup_config(self.home)
        create_workspace(self.home, {"id": KEY, "name": "Fixture"}, gusen_hub)
        self.path = self.home / "config" / "database-testing.yaml"
        self.workspace = {"workspaceKey": KEY}
        self.config = artifacts.load_yaml(self.path)
        self.revision = cli.target_revision(self.config, KEY)
        self.dbx = FakeDbx()
        self.enterContext(patch.object(mcp, "run_local", side_effect=lambda op: asyncio.run(op(self.dbx))))

    def invoke(self, action, payload=None, env="test", target=""):
        args = ["--" + action]
        if action != "list":
            args += ["--environment", env]
        parsed = guthon_tool.build_database_parser("database-dbx-readonly").parse_args(args)
        with patch.object(sys, "stdin", io.StringIO(json.dumps(payload))):
            return cli.dbx_readonly(self.path, KEY, parsed, target)

    def choice(self):
        listing = self.invoke("list")
        self.assertTrue(listing["queryAvailable"])
        self.assertFalse(listing["executed"])
        self.assertEqual(len(listing["connections"]), 1)
        self.assertNotIn("private-", json.dumps(listing))
        row = listing["connections"][0]
        return {key: row[key] for key in ("connectionId", "connectionDigest", "database")}

    def test_first_builtin_save_probes_before_writing_and_never_serializes_password(self):
        request = {**definition(), "expectedRevision": self.revision}
        before = config_store.path(self.home).read_bytes()
        with patch.object(readonly, "_keyring") as ring, patch.object(readonly, "probe") as probe:
            vault = {}
            ring.return_value.get_password.side_effect = lambda service, ref: vault.get((service, ref))
            ring.return_value.set_password.side_effect = lambda service, ref, value: vault.update({(service, ref): value})
            ring.return_value.delete_password.side_effect = lambda service, ref: vault.pop((service, ref))
            probe.side_effect = readonly.DatabaseReadonlyError("ENVIRONMENT_MISMATCH", "wrong database")
            with self.assertRaises(readonly.DatabaseReadonlyError):
                cli.configure(self.path, self.workspace, request)
            self.assertEqual(before, config_store.path(self.home).read_bytes())
            ring.return_value.delete_password.assert_called_once()
            self.assertEqual(vault, {})
            probe.assert_called_once()
            probe.side_effect = None
            probe.return_value = {"ok": True}
            result = cli.configure(self.path, self.workspace, request)
            self.assertTrue(result["probe"]["ok"])
            self.assertNotIn(b"fixture-only", config_store.path(self.home).read_bytes())
            self.assertEqual("dev", result["environment"])
            with self.assertRaisesRegex(readonly.DatabaseReadonlyError, "已变化"):
                cli.configure(self.path, self.workspace, request)
            self.assertEqual(probe.call_count, 2)
        self.assertFalse(self.path.exists())

    def test_explicit_production_never_selected_by_default_profile_or_target_alone(self):
        config, _ = readonly.build_diagnosis_config({}, KEY, definition("prod"))
        config["profiles"] = {"p": {"workspaceKey": KEY, "targetId": "prod-trade"}}
        for options in ({}, {"profile": "p"}, {"target_id": "prod-trade"}, {"environment": "dev"}):
            with self.subTest(options=options), self.assertRaises(artifacts.ArtifactError):
                artifacts.resolve_diagnosis_target(config, KEY, **options)
        production, _ = artifacts.resolve_diagnosis_target(config, KEY, environment="prod", target_id="prod-trade")
        self.assertEqual(production["validationScope"], "diagnosis-only")
        self.assertNotIn("diagnosisTargetId", config["databaseTests"][KEY]["defaults"])
        with self.assertRaises(artifacts.ArtifactError):
            readonly.build_diagnosis_config({}, KEY, {**definition("prod"), "makeDefault": True})
        changed = copy.deepcopy(config)
        changed["databaseTests"][KEY]["targets"][0]["validationScope"] = "full"
        changed["databaseTests"][KEY]["targets"][0].update(systemId="sys", dataSourceId="ds",
            tenantScope={"field": "TENANT_ID", "evidenceRef": "fixture-check"})
        with self.assertRaisesRegex(artifacts.ArtifactError, "生产库"):
            artifacts.validate_config(changed)
        normal, _ = readonly.build_diagnosis_config(config, KEY, {**definition("dev"), "host": "dev.invalid", "makeDefault": False})
        self.assertEqual(artifacts.resolve_diagnosis_target(normal, KEY)[0]["environment"], "dev")
        with self.assertRaisesRegex(readonly.DatabaseReadonlyError, "不能改变"):
            readonly.build_diagnosis_config(normal, KEY, {**definition("prod"), "environment": "test"})

    def test_unbound_query_verifies_again_and_leaves_config_untouched(self):
        payload = {**self.choice(), "sql": SQL}
        before = config_store.path(self.home).read_bytes()
        result = self.invoke("query", payload)
        self.assertTrue(result["executed"])
        self.assertTrue(result["identityVerified"])
        self.assertEqual(result["result"], {"columns": ["total"], "rows": [{"total": "2"}], "truncation": "none"})
        self.assertEqual([name for name, args in self.dbx.calls],
                         ["dbx_list_connections", "dbx_list_connections", "dbx_query", "dbx_query"])
        for _, args in self.dbx.calls[2:]:
            self.assertEqual(args["connection_id"], "dbx-test")
            self.assertEqual(args["database"], "trade")
            self.assertLessEqual(args["max_rows"], 100)
            self.assertNotIn("session_id", args)
        self.assertEqual(before, config_store.path(self.home).read_bytes())

    def test_bind_dbx_uses_actual_evidence_and_locks_exact_target(self):
        self.dbx.row["database"] = ""
        payload = {**self.choice(), "database": "trade", "expectedRevision": self.revision, "targetId": "test-trade"}
        saved = self.invoke("save", payload)
        self.assertTrue(saved["saved"])
        self.assertFalse(saved["executed"])
        self.assertNotIn("binding", saved)
        value = artifacts.load_yaml(self.path)
        self.assertEqual(value["connections"], {})
        self.assertNotIn("private-", str(value))
        target = artifacts.resolve_diagnosis_target(value, KEY, environment="test")[0]
        self.assertEqual(target["connectionId"], "dbx-test")
        handoff = dbx.handoff(value, KEY, target, sql=SQL)
        self.assertFalse(handoff["executed"])
        self.assertEqual([call["tool"] for call in handoff["calls"]], ["mcp__dbx__dbx_query"] * 2)
        self.assertTrue(self.invoke("query", {"sql": SQL}, target=target["id"])["executed"])
        with self.assertRaisesRegex(readonly.DatabaseReadonlyError, "已变化"):
            self.invoke("save", payload)
        self.dbx.row["host"] = "changed.invalid"
        with self.assertRaisesRegex(readonly.DatabaseReadonlyError, "端点"):
            self.invoke("query", {"sql": SQL}, target=target["id"])
        self.assertEqual(self.dbx.calls[-1][0], mcp.LIST)
        with self.assertRaises(artifacts.ArtifactError):
            self.invoke("query", {"sql": SQL}, target=target["id"], env="dev")

    def test_rejects_drift_unsafe_or_ambiguous_inputs_before_business_sql(self):
        choice = self.choice()
        for override in [{"sql": "DELETE FROM DEMO_ORDER"}, {"sql": SQL+"; SELECT 1"},
                         {"sql": "SELECT * FROM other.DEMO_ORDER"}, {"connectionDigest": "old"},
                         {"database": "other"}, {"connectionId": "missing"}, {"maxRows": 101},
                         {"sql": ""}, {"session_id": "no"}, {"command": "no"}]:
            with self.subTest(override=override), self.assertRaises((artifacts.ArtifactError, readonly.DatabaseReadonlyError)):
                self.invoke("query", {**choice, "sql": SQL, **override})
        self.assertTrue(all(name == mcp.LIST for name, args in self.dbx.calls))
        for identity in [capture(["database_name"], ["wrong"]), capture(["database_name"]),
                         capture(["database_name"], ["trade"], truncated=True),
                         capture(["database_name"], ["trade"], ["trade"])]:
            self.dbx.identity = identity
            with self.assertRaises(readonly.DatabaseReadonlyError):
                self.invoke("query", {**choice, "sql": SQL})
        self.assertFalse(any(args.get("sql") == SQL for name, args in self.dbx.calls))

    def test_link_existing_builtin_requires_exact_identity_and_never_replaces_a_binding(self):
        built, _ = readonly.build_diagnosis_config({}, KEY, definition("test"))
        cli.save_config(self.path, built)
        payload = {**self.choice(), "targetId": "test-trade", "expectedRevision": cli.target_revision(built, KEY),
                   "attachToBuiltin": True, "makeDefault": False}
        before = config_store.path(self.home).read_bytes()
        for change in [{"attachToBuiltin": False}, {"makeDefault": True}, {"schema": "other"},
                       {"targetId": "unknown"}, {"attachToBuiltin": "yes"}]:
            with self.subTest(change=change), self.assertRaises((readonly.DatabaseReadonlyError, artifacts.ArtifactError)):
                self.invoke("save", {**payload, **change})
            self.assertEqual(before, config_store.path(self.home).read_bytes())
        self.assertTrue(all(name == mcp.LIST for name, _ in self.dbx.calls))
        self.assertTrue(self.invoke("save", payload)["saved"])
        after = artifacts.load_yaml(self.path)
        selected = artifacts.resolve_diagnosis_target(after, KEY)[0]
        self.assertEqual(len(after["databaseTests"][KEY]["targets"]), 1)
        self.assertEqual(selected["connectionId"], "dbx-test")
        self.assertEqual(selected["connectionRef"], KEY + ".test-trade")
        self.assertEqual(after["connections"], built["connections"])
        self.assertEqual(after["databaseTests"][KEY]["defaults"], built["databaseTests"][KEY]["defaults"])
        self.dbx.row["id"] = "other"
        with self.assertRaisesRegex(readonly.DatabaseReadonlyError, "只能关联"):
            self.invoke("save", {**payload, **self.choice(), "expectedRevision": cli.target_revision(after, KEY)})
        self.assertEqual(after, artifacts.load_yaml(self.path))

    def test_add_builtin_to_dbx_only_keeps_target_defaults_and_stops_address_changes(self):
        saved = {**self.choice(), "targetId": "test-trade", "expectedRevision": self.revision, "makeDefault": True}
        self.invoke("save", saved)
        value = artifacts.load_yaml(self.path)
        for change in [{"host": "other.invalid"}, {"database": "other"}, {"schema": "another"}, {"port": 3307}]:
            with self.subTest(change=change), self.assertRaisesRegex(readonly.DatabaseReadonlyError, "已绑定"):
                readonly.build_diagnosis_config(value, KEY, {**definition("test"), **change})
        result, _ = readonly.build_diagnosis_config(value, KEY, {**definition("test"), "makeDefault": False})
        target = artifacts.resolve_diagnosis_target(result, KEY)[0]
        self.assertEqual(len(result["databaseTests"][KEY]["targets"]), 1)
        self.assertEqual(target["connectionId"], "dbx-test")
        self.assertEqual(result["connections"][target["connectionRef"]]["host"], "db.invalid")
        self.assertEqual(value["expectedIdentities"], result["expectedIdentities"])
        with self.assertRaisesRegex(artifacts.ArtifactError, "不能共用"):
            readonly.build_diagnosis_config(value, KEY, definition("prod"))

    def test_password_rotation_rolls_back_on_failed_identity_and_config_save_even_in_production(self):
        original, ref = readonly.build_diagnosis_config({}, KEY, definition("prod"))
        cli.save_config(self.path, original)
        request = {"targetId": "prod-trade", "environment": "prod", "username": "new_user",
                   "password": "new-password", "expectedRevision": cli.target_revision(original, KEY)}
        vault = {ref: "previous-password"}
        with patch.object(readonly, "_keyring") as ring, patch.object(readonly, "probe") as probe:
            ring.return_value.get_password.side_effect = lambda service, key: vault.get(key)
            ring.return_value.set_password.side_effect = lambda service, key, value: vault.update({key: value})
            probe.side_effect = readonly.DatabaseReadonlyError("ENVIRONMENT_MISMATCH", "unexpected target")
            with self.assertRaisesRegex(readonly.DatabaseReadonlyError, "unexpected target"):
                cli.configure(self.path, self.workspace, request)
            self.assertEqual(vault, {ref: "previous-password"})
            self.assertEqual(artifacts.load_yaml(self.path), original)
            probe.side_effect = None
            probe.return_value = {"ok": True}
            with patch.object(cli, "save_config", side_effect=OSError("disk unavailable")), self.assertRaises(OSError):
                cli.configure(self.path, self.workspace, request)
            self.assertEqual(vault, {ref: "previous-password"})
            self.assertEqual(artifacts.load_yaml(self.path), original)
            self.assertEqual(cli.configure(self.path, self.workspace, request)["environment"], "prod")
            self.assertEqual(vault, {ref: "new-password"})
            after = artifacts.load_yaml(self.path)
            self.assertEqual(after["connections"][ref]["username"], "new_user")
            self.assertNotIn("new-password", str(after))
            with self.assertRaises(artifacts.ArtifactError):
                artifacts.resolve_diagnosis_target(after, KEY)
            with self.assertRaises(artifacts.ArtifactError):
                operations.compare_counts(after, KEY, tables=["DEMO_ORDER"], target_ids=["prod-trade", "test-trade"])

    def test_shared_credentials_and_identities_cannot_be_changed_from_a_single_project(self):
        config, ref = readonly.build_diagnosis_config({}, KEY, definition())
        other = "projects.second"
        config["databaseTests"][other] = copy.deepcopy(config["databaseTests"][KEY])
        peer = config["databaseTests"][other]["targets"][0]
        before = copy.deepcopy(config)
        with self.assertRaisesRegex(readonly.DatabaseReadonlyError, "多个目标"):
            readonly.build_diagnosis_config(config, KEY, {**definition(), "password": "different"})
        self.assertEqual(config, before)
        peer["connectionRef"] = "another"
        config["connections"]["another"] = copy.deepcopy(config["connections"][ref])
        with self.assertRaisesRegex(readonly.DatabaseReadonlyError, "凭据"):
            readonly.build_diagnosis_config(config, KEY, definition())
        config["connections"]["another"]["credentialRef"] = "separate"
        with self.assertRaisesRegex(readonly.DatabaseReadonlyError, "身份"):
            readonly.build_diagnosis_config(config, KEY, {**definition(), "host": "new.invalid"})
        peer["connectionId"] = "other-dbx"
        with self.assertRaisesRegex(artifacts.ArtifactError, "身份"):
            dbx.import_target(config, KEY, [{"connectionId": "dbx-test", "engine": "mysql", "host": "db.invalid",
                "port": 3306, "database": "trade"}], {"targetId": "dev-trade", "environment": "dev",
                "connectionId": "dbx-test"}, source_ref="evidence")

    def test_postgres_default_schema_is_public_for_quick_and_formal_queries(self):
        target = {"database": "trade", "validationScope": "full"}
        query = SQL.replace("DEMO_ORDER", "public.DEMO_ORDER")
        self.assertEqual(dbx.checked_query("postgresql", target, query), query)
        with self.assertRaisesRegex(artifacts.ArtifactError, "目标之外"):
            dbx.checked_query("postgresql", target, query.replace("public.", "trade."))
        with self.assertRaisesRegex(artifacts.ArtifactError, "MySQL"):
            dbx.checked_query("mysql", {**target, "schema": "public"}, query)

    def test_oracle_and_postgres_schemas_and_result_completeness(self):
        self.dbx.row["db_type"] = "oracle"
        self.dbx.identity = capture(["DATABASE_NAME", "SCHEMA_NAME", "SCHEMA_EXISTS", "VISIBLE_TABLES"],
                                    ["trade", "APP", "1", "2"])
        payload = {**self.choice(), "sql": SQL.replace("DEMO_ORDER", "APP.DEMO_ORDER"), "schema": "APP"}
        self.assertTrue(self.invoke("query", payload)["executed"])
        self.dbx.identity["result"]["rows"][0][-1] = "0"
        with self.assertRaisesRegex(readonly.DatabaseReadonlyError, "可见表"):
            self.invoke("query", payload)
        self.dbx.row["db_type"] = "postgres"
        self.dbx.identity = capture(["database_name", "schema_name"], ["trade", "other"])
        with self.assertRaisesRegex(readonly.DatabaseReadonlyError, "schema"):
            self.invoke("query", {**self.choice(), "sql": SQL})
        self.assertEqual(mcp.normalize(capture(["a"], [None]), 1)["truncation"], "unknown")
        self.assertEqual(mcp.normalize(capture(["a"], ["x"*2001]), 2)["truncation"], "cell")
        self.assertEqual(mcp.normalize(capture(["a"], ["1"], has_more=True), 2)["truncation"], "rows")
        with self.assertRaises(readonly.DatabaseReadonlyError):
            mcp.normalize(capture(["x", "X"], ["x", "y"]), 2)


class DatabaseMcpTransportTest(unittest.TestCase):
    def test_database_int_display_preserves_ids_beyond_js_safe_integer(self):
        decode = guthon_tool._database_display_integer
        self.assertEqual(decode("9007199254740991"), 9007199254740991)
        for value in ("9007199254740993", "-9007199254740993"):
            self.assertEqual(decode(value), value)

    def test_offline_home_and_remote_service_never_start_a_local_process(self):
        home = Path(self.enterContext(tempfile.TemporaryDirectory()))
        binary = home / ".dbx/bin" / ("dbx-mcp.exe" if os.name == "nt" else "dbx-mcp")
        with patch.object(Path, "home", return_value=home), patch.object(asyncio, "create_subprocess_exec") as spawn:
            with self.assertRaisesRegex(readonly.DatabaseReadonlyError, "内置连接"):
                mcp.run_local(mcp.connections)
            binary.parent.mkdir(parents=True)
            binary.touch()
            with patch.dict(os.environ, {"DBX_WEB_URL": "https://db.invalid"}):
                with self.assertRaisesRegex(readonly.DatabaseReadonlyError, "本机 DBX"):
                    mcp.run_local(mcp.connections)
            spawn.assert_not_called()

    def test_stalled_service_is_terminated_and_reaped_before_a_timeout_is_reported(self):
        home = Path(self.enterContext(tempfile.TemporaryDirectory()))
        binary = home / ".dbx/bin" / ("dbx-mcp.exe" if os.name == "nt" else "dbx-mcp")
        binary.parent.mkdir(parents=True)
        binary.touch()
        children = []
        start = asyncio.create_subprocess_exec

        async def fixture(path, **kwargs):
            self.assertEqual(path, str(binary))
            child = await start(sys.executable, "-B", "-c", "import time; time.sleep(25)", **kwargs)
            children.append(child)
            return child

        with patch.object(Path, "home", return_value=home), patch.dict(os.environ, {"DBX_WEB_URL": ""}), \
                patch.object(mcp, "REQUEST_TIMEOUT", 0.1), patch.object(asyncio, "create_subprocess_exec", side_effect=fixture):
            with self.assertRaises(readonly.DatabaseReadonlyError) as caught:
                mcp.run_local(mcp.connections)
        self.assertEqual(caught.exception.code, "DBX_TIMEOUT")
        self.assertEqual(len(children), 1)
        self.assertIsNotNone(children[0].returncode)

    def test_real_stdio_scoped_executable_and_metadata_only(self):
        home = Path(self.enterContext(tempfile.TemporaryDirectory()))
        binary = home / ".dbx/bin" / ("dbx-mcp.exe" if os.name == "nt" else "dbx-mcp")
        binary.parent.mkdir(parents=True)
        binary.touch()
        adapter = """
import json, sys
for line in sys.stdin:
    msg = json.loads(line)
    if 'id' not in msg: continue
    method = msg['method']
    if method == 'initialize':
        result = {'serverInfo': {'name': 'dbx'}, 'protocolVersion':'2025-06-18'}
    elif method == 'tools/list':
        result = {'tools':[{'name':'dbx_list_connections'}, {'name':'dbx_query'}]}
    else:
        assert method=='tools/call' and msg['params']=={'name':'dbx_list_connections','arguments': {}}
        result = {'structuredContent':{'connections':[]}}
    print(json.dumps({'jsonrpc':'2.0', 'id':msg['id'], 'result':result}),flush=True)
"""
        start = asyncio.create_subprocess_exec

        async def fixture(path, **kwargs):
            self.assertEqual(str(binary), path)
            self.assertEqual(kwargs["env"]["DBX_MCP_ALLOW_WRITES"], "0")
            return await start(sys.executable, "-B", "-c", adapter, **kwargs)

        with patch.object(Path, "home", return_value=home), patch.dict(os.environ, {"DBX_WEB_URL": ""}), \
                patch.object(asyncio, "create_subprocess_exec", side_effect=fixture):
            self.assertEqual(mcp.run_local(mcp.connections), [])
        self.assertEqual(guthon_tool._toolhost_request_kind("database-dbx-readonly", ["--query"]), "read")
        self.assertEqual(guthon_tool._toolhost_request_kind("database-dbx-readonly", ["--save"]), "write")
