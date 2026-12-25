"""M3 backend refactoring, search pagination, MCP capabilities/slim toolset, relations, and stats tests."""
from __future__ import annotations

import json
import unittest
from contextlib import closing

from common import (
    export_hub_markdown,
    gusen_hub,
    legacy_exports,
    legacy_source,
    legacy_source_read,
    legacy_sql,
    source_relation_index,
)
from providers.source_helper import SourceHelperMcpServer
from test_provider_regressions import WorkspaceCase


class M3BackendEnhancementsTest(WorkspaceCase):
    def test_p1_01_legacy_sql_and_exports_extracted_with_facade_compat(self):
        self.assertIs(legacy_source.page_sql, legacy_sql.page_sql)
        self.assertIs(legacy_source.proc_sql, legacy_sql.proc_sql)
        self.assertIs(legacy_source.single_source_sql, legacy_sql.single_source_sql)
        self.assertIs(legacy_source._write_table, legacy_exports._write_table)

    def test_p1_11_and_p2_01_mcp_capabilities_and_slim_toolset_with_legacy_compat(self):
        ws = self.register("api")
        slim = SourceHelperMcpServer(self.home, "0.5.0", enable_writes=True, tool_profile="slim")
        full = SourceHelperMcpServer(self.home, "0.5.0", enable_writes=True, tool_profile="full")

        # Initialize both servers.
        for srv in (slim, full):
            srv.handle({"jsonrpc": "2.0", "id": 1, "method": "initialize", "params": {"protocolVersion": "2025-11-25"}})
            srv.handle({"jsonrpc": "2.0", "method": "notifications/initialized", "params": {}})

        slim_list = slim.handle({"jsonrpc": "2.0", "id": 2, "method": "tools/list", "params": {}})["result"]["tools"]
        full_list = full.handle({"jsonrpc": "2.0", "id": 2, "method": "tools/list", "params": {}})["result"]["tools"]
        self.assertLess(len(slim_list), 20)
        self.assertGreater(len(full_list), 80)
        self.assertTrue(any(t["name"] == "source_search" for t in slim_list))

        caps_resp = slim.handle({
            "jsonrpc": "2.0",
            "id": 3,
            "method": "tools/call",
            "params": {"name": "get_workspace_source_capabilities", "arguments": {"workspaceKey": ws["workspaceKey"]}},
        })
        caps = caps_resp["result"]["structuredContent"]["data"]
        self.assertEqual(caps["toolProfile"], "slim")
        self.assertTrue(caps["capabilities"]["canRead"])
        self.assertTrue(caps["capabilities"]["canWriteLocal"])
        self.assertFalse(caps["capabilities"]["canUploadPlatform"])
        self.assertTrue(isinstance(caps["accessReasons"], list))
        self.assertTrue("source_list" in caps["slimTools"])

        # Legacy prefixed tool call still works even in slim profile!
        legacy_resp = slim.handle({
            "jsonrpc": "2.0",
            "id": 4,
            "method": "tools/call",
            "params": {"name": "api_get_api_status", "arguments": {"workspaceKey": ws["workspaceKey"]}},
        })
        self.assertIn("result", legacy_resp)

    def test_p1_05_p2_03_p2_07_database_search_pagination_relations_and_stats(self):
        ws = self.register("database")
        with closing(legacy_source.connect_index_for_workspace(ws)) as conn:
            for idx in range(5):
                pdir = ws["checkoutPath"] / "SYS1" / "procedure" / f"pkg.demo{idx}" / f"fn_{idx}"
                pdir.mkdir(parents=True, exist_ok=True)
                (pdir / "source.vm").write_text(f"#function fn_{idx}()\n  return {idx};\n#end\n", encoding="utf-8")
                rel_path = pdir.resolve().relative_to(gusen_hub.ROOT.resolve()).as_posix()
                conn.execute(
                    """INSERT INTO gusen_source_record
                       (source_layer, scope_id, project_id, provider, source_table, source_id, source_alias_id,
                        fun_id, source_name, system_id, data_source_id, version_mac, change_key, local_path, status, indexed_time)
                       VALUES ('project', ?, ?, 'database', 'procedure', ?, ?, ?, ?, 'SYS1', 'DS1', 'v1', 'ck', ?, 'OK', '2026-12-25')""",
                    (ws["scopeId"], ws["projectId"], f"PR-{idx}", f"pkg.demo{idx}", f"fn_{idx}", f"DemoProc {idx}", rel_path),
                )
            conn.execute(
                """INSERT INTO gusen_invoke_call
                   (source_record_id, source_fragment_id, script_type, json_path, line_no, target_alias_id, target_fun_id, invoke_type)
                   VALUES (1, NULL, 'procedure_script', '', 12, 'pkg.demo1', 'fn_1', 'proc_call')"""
            )
            conn.commit()

        page1 = legacy_source_read.search(ws, "DemoProc", limit=2, offset=0)
        self.assertEqual(len(page1["items"]), 2)
        self.assertTrue(page1["truncated"])
        self.assertEqual(page1["nextOffset"], 2)
        self.assertIn("indexGeneration", page1)

        page2 = legacy_source_read.search(ws, "DemoProc", limit=2, offset=2)
        self.assertEqual(len(page2["items"]), 2)
        self.assertEqual(page2["offset"], 2)
        self.assertNotEqual(page1["items"][0]["sourceId"], page2["items"][0]["sourceId"])

        rel = source_relation_index.query(
            ws,
            {
                "direction": "up",
                "target": {"kind": "procedure", "procedureId": "PR-1", "dataSourceId": "DS1", "alias": "pkg.demo1", "funId": "fn_1"},
            },
        )
        self.assertTrue(rel["ok"])
        self.assertEqual(rel["evidenceSource"], "call-index+body-scan")
        self.assertEqual(len(rel["indexedRelations"]), 1)
        self.assertEqual(rel["coverage"]["indexedMatches"], 1)

        stats = export_hub_markdown.collect_workspace_source_stats(ws, source_types=["procedure"], system_ids=["SYS1"])
        self.assertTrue(stats["ok"])
        self.assertEqual(stats["counts"]["sources"], 5)
        self.assertEqual(stats["counts"]["calls"], 1)
        self.assertEqual(stats["bySourceType"]["procedure"], 5)


if __name__ == "__main__":
    unittest.main()
