"""Run the Bridge's source snapshot query through the shared CLI."""

from contextlib import closing
from pathlib import Path
from unittest.mock import patch

from common import legacy_source, source_text_search
from providers.api import index
from test_provider_regressions import WorkspaceCase


class SourceRelationIndexTest(WorkspaceCase):
    def seed(self, workspace):
        api = workspace["sourceMode"] == "api"
        path = Path(workspace["indexPath"])
        path.parent.mkdir(parents=True, exist_ok=True)
        scope_id = workspace["workspaceKey"] if api else workspace["scopeId"]
        if api:
            import sqlite3

            conn = sqlite3.connect(path)
            index._setup(conn)
            conn.executemany("INSERT INTO gusen_sync_state VALUES (?, ?)", [
                ("workspaceKey", scope_id), ("scopeFingerprint", index._scope_fingerprint(workspace)),
            ])
        else:
            conn = legacy_source.connect_index(path)
        with closing(conn):
            for row, identity in enumerate([
                ("page", "PG-SERVICE", "fixture.service", "", "SYS-SERVICE", "D1"),
                ("procedure", "PR-CALLER", "fixture.caller", "run", "", "D1"),
                ("page", "PG-OTHER", "fixture.other", "", "SYS-OTHER", "D2"),
            ], 1):
                if api:
                    conn.execute(
                        """INSERT INTO gusen_source_record VALUES
                           (?, ?, ?, ?, ?, ?, 'Fixture', ?, '', '', 'api', ?, ?, 'script', 'OK', '', '{"versionMac":"v1"}', 0)""",
                        (row, scope_id, *identity[:4], f"fixture/{row}", *identity[4:]),
                    )
                else:
                    conn.execute(
                        """INSERT INTO gusen_source_record
                           (record_id, source_layer, scope_id, source_table, source_id, source_alias_id,
                            fun_id, system_id, data_source_id, version_mac, change_key, status, indexed_time)
                           VALUES (?, 'PROJECT', ?, ?, ?, ?, ?, ?, ?, 'v1', 'v1', 'OK', '')""",
                        (row, scope_id, *identity),
                    )
            source_text_search.index_body(conn, 1, "/compScript", '$vs.proc.invoke("fixture.caller", "run")', "")
            source_text_search.index_body(conn, 2, "", '$vs.proc.runServiceComp("PG-SERVICE", $args)', "")
            source_text_search.index_body(conn, 3, "/other", "unrelated", "")
            conn.commit()
        return path

    def test_exact_downstream_and_cross_system_upstream_use_existing_index_only(self):
        for mode in ("api", "svn", "database"):
            with self.subTest(mode=mode):
                workspace = self.register(mode)
                path = self.seed(workspace)
                before = path.read_bytes()
                req = {"target": {"kind": "page", "pageId": "PG-SERVICE", "systemId": "SYS-SERVICE"}}
                up = self.tool("source-relations", key=workspace["workspaceKey"], payload={**req, "direction": "up"})
                self.assertEqual([item["node"]["procedureId"] for item in up["documents"]], ["PR-CALLER"])
                down = self.tool("source-relations", key=workspace["workspaceKey"], payload={**req, "direction": "down"})
                self.assertEqual(down["documents"][0]["node"]["version"], "v1")
                self.assertEqual(down["documents"][0]["fragments"][0]["path"], "/compScript")
                other_scope = {"target": {**req["target"], "systemId": "SYS-OTHER"}, "direction": "down"}
                self.assertEqual(self.tool("source-relations", key=workspace["workspaceKey"], payload=other_scope)["documents"], [])
                with patch("common.source_relation_index.MAX_BYTES", 8):
                    limited = self.tool("source-relations", key=workspace["workspaceKey"], payload={**req, "direction": "down"})
                    self.assertEqual(limited, {"ok": True, "documents": [], "truncated": True})
                self.assertEqual(path.read_bytes(), before)

    def test_api_upstream_finds_calls_bound_across_indexed_inheritance_layers(self):
        import sqlite3

        workspace = self.register("api")
        path = self.seed(workspace)
        with closing(sqlite3.connect(path)) as conn:
            conn.execute(
                """INSERT INTO gusen_source_record
                   SELECT 4,scope_id,'procedure-inherit',source_id,source_alias_id,fun_id,source_name,
                          'fixture/caller.inherit.gss',local_path,source_hash,provider,system_id,data_source_id,
                          source_format,status,diagnostic,metadata_json,1
                   FROM gusen_source_record WHERE record_id=2"""
            )
            child = "@inherit();\n$target.run()"
            product = '#set($target=$vs.proc.find("fixture.caller"))\n$vs.proc.runServiceComp("PG-SERVICE", $args)'
            source_text_search.index_body(conn, 2, "", child, "")
            source_text_search.index_body(conn, 4, "", product, "")
            conn.commit()
        for target in (
            {"kind": "page", "pageId": "PG-SERVICE", "systemId": "SYS-SERVICE"},
            {"kind": "procedure", "procedureId": "PR-CALLER", "dataSourceId": "D1", "alias": "fixture.caller", "funId": "run"},
        ):
            with self.subTest(target=target["kind"]):
                result = self.tool("source-relations", key=workspace["workspaceKey"],
                                   payload={"target": target, "direction": "up"})
                caller = next(item for item in result["documents"] if item["node"].get("procedureId") == "PR-CALLER")
                self.assertEqual(caller["fragments"], [{"path": "", "label": "", "text": child, "product": product}])
