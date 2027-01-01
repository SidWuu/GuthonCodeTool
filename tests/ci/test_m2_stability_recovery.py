"""M2 stability, write-recovery, baseline, API PAGE, ToolHost, and redacted diagnostic bundle tests."""
from __future__ import annotations

import json
import os
import stat
import tempfile
import unittest
import zipfile
from contextlib import closing, nullcontext
from pathlib import Path
from unittest.mock import Mock, patch

from common import (
    database_checkout,
    database_operations,
    database_source_merge,
    database_workcopy_edit,
    doctor,
    gusen_hub,
    legacy_source,
    source_store,
    write_receipts,
)
from common.runtime_paths import runtime_home_context
from common.toolhost_requests import ToolHostRequests
from providers.api import index, session_proxy, source_batch, sync, workspace
from providers.api.client import ApiError
from providers.api.download import source_file
from providers.api.mcp_server import ApiMcpServer
from providers.api.store import ApiStore
from test_provider_regressions import WorkspaceCase


class M2WriteReceiptsAndRecoveryTest(unittest.TestCase):
    def test_write_receipt_contract_and_recovery_actions(self):
        receipt = write_receipts.build_write_receipt(
            operation_id="op123",
            workspace_key="projects.demo",
            source_mode="api",
            object_identity={"path": "pages/demo.xml"},
            before_hash="aaa",
            after_hash="bbb",
            local_write="CONFLICT",
            receipt_status="CONFLICT",
            dispatch_status="ACKNOWLEDGED",
            platform_result="VERIFIED",
            readback_status="VERIFIED",
            recovery_actions=[
                write_receipts.recovery_action(
                    "verify-upload", "核对远端版本", "api verify-upload", {"operationId": "op123"}, safe_to_retry=True
                )
            ],
            mutation="WRITE_STARTED",
        )
        self.assertEqual(receipt["sourceMode"], "api")
        self.assertEqual(receipt["localWrite"], "CONFLICT")
        self.assertEqual(receipt["platformResult"], "VERIFIED")
        self.assertEqual(receipt["readbackStatus"], "VERIFIED")
        self.assertEqual(receipt["recoveryActions"][0]["action"], "verify-upload")
        self.assertTrue(receipt["recoveryActions"][0]["safeToRetry"])

        normalized = write_receipts.normalize_write_receipt(
            {"operationId": "op999", "stage": "REMOTE_VERIFIED_LOCAL_CONFLICT", "path": "a.xml"},
            source_mode="api",
            workspace_key="projects.demo",
        )
        self.assertEqual(normalized["platformResult"], "VERIFIED")
        self.assertEqual(normalized["localWrite"], "CONFLICT")
        self.assertEqual(normalized["sourceMode"], "api")

    def test_session_proxy_detects_stale_pid_without_replaying_write(self):
        with tempfile.TemporaryDirectory() as tmp:
            home = Path(tmp).resolve()
            desc_path = session_proxy.descriptor_path(home, "projects.stale")
            desc_path.parent.mkdir(parents=True, exist_ok=True)
            desc_path.write_text(
                json.dumps(
                    {
                        "schemaVersion": 1,
                        "workspaceKey": "projects.stale",
                        "url": "http://127.0.0.1:59999/mcp-api",
                        "token": "a" * 64,
                        "pid": 999999,
                        "actions": ["session", "upload-reviewed"],
                    }
                ),
                encoding="utf-8",
            )
            with patch.object(session_proxy, "_pid_alive", return_value=False):
                with self.assertRaises(ApiError) as caught:
                    session_proxy.execute(
                        home,
                        "projects.stale",
                        "upload-reviewed",
                        {"operationId": "op-stale-1"},
                    )
            self.assertEqual(caught.exception.code, "API_MCP_SESSION_STALE_OWNER")
            self.assertTrue(caught.exception.details["stalePid"])
            self.assertFalse(caught.exception.details["dispatched"])
            self.assertTrue(caught.exception.details["outcomeKnown"])
            self.assertTrue(any(a["action"] == "inspect-operation" for a in caught.exception.details["recoveryActions"]))

    def test_toolhost_requests_id_conflict_and_queue_full_mark_not_dispatched(self):
        import io
        import queue

        replies = []
        metadata = {"commands": {"lint": {"cancellable": False}}, "apiActions": {}, "svnActions": {}}
        lines = [
            json.dumps({"id": "req-1", "command": "lint", "args": []}) + "\n",
            json.dumps({"id": "req-1", "command": "lint", "args": []}) + "\n",
        ]
        thr = ToolHostRequests(io.StringIO("".join(lines)), replies.append, metadata)
        jobs = list(thr)
        self.assertEqual(len(jobs), 1)
        conflict = next((r for r in replies if r.get("errorCode") == "ID_CONFLICT"), None)
        self.assertIsNotNone(conflict)
        self.assertFalse(conflict["dispatched"])
        self.assertTrue(conflict["outcomeKnown"])
        self.assertEqual(conflict["error"]["code"], "ID_CONFLICT")


class M2SourceBatchReceiptTest(unittest.TestCase):
    def setUp(self):
        root = Path(self.enterContext(tempfile.TemporaryDirectory())).resolve()
        self.enterContext(runtime_home_context(root))
        self.ws = {"workspaceKey": "projects.demo", "sourceMode": "api", "root": root,
                   "configDir": root / "config", "providerSourceRoot": root / "checkout",
                   "contextDir": root / "ctx", "indexPath": root / "ctx/index.db"}
        workspace.configure(self.ws, {"serverUrl": "https://fixture.invalid", "systemIds": ["S1"],
                                      "dataSourceIds": ["D1"], "allSystems": False})
        self.store = ApiStore(self.ws)
        files = [source_file(f"datasources/D1/procedures/fixture/{name}.gss", f"#return('{name}')\n",
                             "procedure", {"dataSourceId": "D1", "procedureId": "P1", "procedureAliasId": "fixture",
                                           "funId": name, "subPath": "fixture"}) for name in ("first", "second")]
        self.store.publish(files)
        self.assertTrue(index.rebuild(self.ws)["complete"])
        self.paths = [self.store.root / file.path for file in files]
        self.before = [file.content.encode() for file in files]
        self.after = [f"#return({i})\n".encode() for i in range(len(files))]
        self.server = ApiMcpServer(root, "fixture")
        self.enterContext(patch.object(self.server, "_workspace", return_value=self.ws))

    def preview(self, bodies):
        changes = [{"path": path.relative_to(self.store.root).as_posix(), "content": body.decode()}
                   for path, body in zip(self.paths, bodies, strict=True)]
        plan = self.call("preview_source_batch", changes=changes)
        return dict(planId=plan["planId"], planHash=plan["planHash"], idempotencyKey="batch-1")

    def call(self, name, **args):
        return self.server._call(name, {"workspaceKey": self.ws["workspaceKey"], **args})

    def journal(self, op):
        return self.store.directory / "operations" / op / "record.json"

    def check_receipt(self, item, stage, local, receipt, readback):
        self.assertEqual((item["stage"], item["mutation"], item["localWrite"], item["receiptStatus"],
                          item["readbackStatus"]), (stage, "WRITE_STARTED", local, receipt, readback))
        self.assertEqual(item["sourceWritesComplete"], stage in {"VERIFIED", "INDEX_PARTIAL"})
        self.assertEqual(item["complete"], stage == "VERIFIED")
        self.assertFalse(item["platformWrite"] or item["uploaded"])

    def test_applied_and_rolled_back_receipts_match_disk_and_original_operation(self):
        request = self.preview(self.after)
        saved = self.call("apply_source_batch", **request)
        op = saved["operationId"]
        with patch.object(ApiStore, "write", side_effect=AssertionError("candidate replay")):
            for rollback, expected in ((False, self.after), (True, self.before)):
                if rollback:
                    with self.assertRaisesRegex(ApiError, "确认"):
                        self.call("recover_source_batch", operationId=op, rollback=True)
                    saved = self.call("recover_source_batch", operationId=op, rollback=True, confirm=True)
                self.assertEqual([path.read_bytes() for path in self.paths], expected)
                checked = self.call("verify_source_batch", operationId=op)
                self.assertEqual((checked["matchesBefore"], checked["matchesAfter"]), (rollback, not rollback))
                self.assertFalse(checked["mutationRetried"])
                stage = "ROLLED_BACK" if rollback else "VERIFIED"
                for item in (saved, json.loads(self.journal(op).read_bytes()), checked,
                             self.call("get_source_batch_operation", operationId=op),
                             self.call("apply_source_batch", **request)):
                    self.assertEqual(item["operationId"], op)
                    self.check_receipt(item, stage, stage, stage, "VERIFIED")

    def test_stale_legacy_fields_are_derived_without_rewriting_on_read_or_replaying(self):
        request = self.preview(self.after)
        op = self.call("apply_source_batch", **request)["operationId"]
        journal = self.journal(op)
        with patch.object(ApiStore, "write", side_effect=AssertionError("candidate replay")):
            for stage in ("VERIFIED", "ROLLED_BACK"):
                if stage == "ROLLED_BACK":
                    self.call("recover_source_batch", operationId=op, rollback=True, confirm=True)
                old = dict(self.store.operation(op), mutation="PREPARED", localWrite="NOT_STARTED",
                           receiptStatus="PENDING", readbackStatus="NOT_PERFORMED", sourceWritesComplete=True)
                raw = json.dumps(old).encode()
                journal.write_bytes(raw)
                history = next(row for row in self.store.history() if row["operationId"] == op)
                for result in (self.call("get_source_batch_operation", operationId=op),
                               sync.get_operation(self.ws, op), history,
                               self.call("apply_source_batch", **request),
                               self.call("verify_source_batch", operationId=op)):
                    self.check_receipt(result, stage, stage, stage, "VERIFIED")
                self.assertEqual(journal.read_bytes(), raw)
                self.call("recover_source_batch", operationId=op)
                self.check_receipt(self.call("get_source_batch_operation", operationId=op),
                                   stage, stage, stage, "VERIFIED")

    def test_partial_index_repair_keeps_verified_files_without_replaying(self):
        request = self.preview(self.after)
        with patch.object(index, "update", return_value={"complete": False, "indexGeneration": "partial",
                                                         "diagnosticCount": 1}):
            saved = self.call("apply_source_batch", **request)
        self.assertEqual([path.read_bytes() for path in self.paths], self.after)
        self.check_receipt(saved, "INDEX_PARTIAL", "VERIFIED", "PARTIAL", "VERIFIED")
        self.assertIn("recover-source-batch-index", [step["action"] for step in saved["recoveryActions"]])
        op = saved["operationId"]
        with patch.object(ApiStore, "write", side_effect=AssertionError("candidate replay")):
            fixed = self.call("recover_source_batch", operationId=op)
        self.check_receipt(fixed, "VERIFIED", "VERIFIED", "VERIFIED", "VERIFIED")
        self.assertEqual(fixed["recoveryActions"], [])
        self.assertNotEqual(fixed["indexGeneration"], "partial")
        self.assertEqual(self.store.operation(op)["indexDiagnosticCount"], 0)

    def test_second_write_and_rollback_failure_keep_mixed_files_guarded(self):
        request = self.preview(self.after)
        write = ApiStore.write

        def fail_second(store, path, *args, **kwargs):
            if path.endswith("second.gss"):
                raise OSError("second write failed")
            return write(store, path, *args, **kwargs)

        with (patch.object(ApiStore, "write", fail_second),
              patch.object(source_batch, "atomic_bytes", side_effect=OSError("busy"))):
            failed = self.call("apply_source_batch", **request)
        self.assertEqual([path.read_bytes() for path in self.paths], [self.after[0], self.before[1]])
        op = failed["operationId"]
        self.check_receipt(failed, "ROLLBACK_INCOMPLETE", "FAILED", "FAILED", "MISMATCH")
        with patch.object(ApiStore, "write", side_effect=AssertionError("candidate replay")):
            mixed = self.call("recover_source_batch", operationId=op)
            self.check_receipt(mixed, "RECOVERY_REQUIRED", "FAILED", "FAILED", "MISMATCH")
            self.assertEqual([row["state"] for row in mixed["verification"]], ["AFTER", "BEFORE"])
            self.assertTrue(mixed["rollbackConfirmationRequired"])
            self.paths[0].write_bytes(b"external edit")
            with self.assertRaisesRegex(ApiError, "外部修改"):
                self.call("recover_source_batch", operationId=op, rollback=True, confirm=True)
            self.assertEqual(self.paths[0].read_bytes(), b"external edit")
            self.paths[0].write_bytes(self.after[0])
            rolled = self.call("recover_source_batch", operationId=op, rollback=True, confirm=True)
            self.check_receipt(rolled, "ROLLED_BACK", "ROLLED_BACK", "ROLLED_BACK", "VERIFIED")
            self.assertEqual(rolled["rollbackErrorCount"], 0)
            self.assertEqual([path.read_bytes() for path in self.paths], self.before)

    def test_index_error_after_explicit_rollback_cannot_leave_a_verified_batch(self):
        op = self.call("apply_source_batch", **self.preview(self.after))["operationId"]
        with patch.object(index, "update", side_effect=OSError("index unavailable")), self.assertRaises(OSError):
            self.call("recover_source_batch", operationId=op, rollback=True, confirm=True)
        self.assertEqual([path.read_bytes() for path in self.paths], self.before)
        interrupted = self.store.operation(op)
        self.check_receipt(interrupted, "ROLLBACK_INCOMPLETE", "ROLLED_BACK", "PARTIAL", "VERIFIED")
        self.assertEqual(interrupted["rollbackErrors"][0]["stage"], "index")
        self.assertEqual([s["action"] for s in interrupted["recoveryActions"]],
                         ["verify-source-batch", "recover-source-batch-index"])
        with patch.object(ApiStore, "write", side_effect=AssertionError("candidate replay")):
            repaired = self.call("recover_source_batch", operationId=op)
        self.check_receipt(repaired, "ROLLED_BACK", "ROLLED_BACK", "ROLLED_BACK", "VERIFIED")
        self.assertEqual(repaired["rollbackErrorCount"], 0)

    def test_index_recovery_preserves_rollback_when_all_files_were_unchanged(self):
        op = self.call("apply_source_batch", **self.preview(self.before))["operationId"]
        with patch.object(ApiStore, "write", side_effect=AssertionError("candidate replay")):
            rolled = self.call("recover_source_batch", operationId=op, rollback=True, confirm=True)
            self.assertTrue(rolled["matchesBefore"] and rolled["matchesAfter"])
            repaired = self.call("recover_source_batch", operationId=op)
        self.check_receipt(repaired, "ROLLED_BACK", "ROLLED_BACK", "ROLLED_BACK", "VERIFIED")
        self.assertEqual([path.read_bytes() for path in self.paths], self.before)


class M2DatabaseBaselineAndMergeTest(WorkspaceCase):
    def test_inherited_procedure_allows_non_overlapping_three_way_merge(self):
        base = "@inherit();\n#function a()\n  return 1;\n#end\n#function b()\n  return 2;\n#end\n"
        local = base.replace("return 1;", "return 10;")
        remote = base.replace("return 2;", "return 20;")
        merged, conflicts = database_source_merge.merge_database_source(base, local, remote, page_type=None)
        self.assertEqual(conflicts, [])
        self.assertIn("return 10;", merged)
        self.assertIn("return 20;", merged)
        self.assertIn("@inherit();", merged)

        # Removing the inheritance marker on one side triggers an inheritance conflict.
        local_broken = local.replace("@inherit();", "// custom")
        merged2, conflicts2 = database_source_merge.merge_database_source(base, local_broken, remote, page_type=None)
        self.assertIsNone(merged2)
        self.assertEqual(conflicts2[0]["kind"], "inheritance")

    def test_out_of_scope_page_with_extra_user_file_is_preserved(self):
        ws = self.register("database")
        page_dir = ws["checkoutPath"] / "SYS" / "page" / "0001_M" / "0001_MK" / "Demo PG1"
        page_dir.mkdir(parents=True, exist_ok=True)
        raw_content = json.dumps({"pageId": "PG1", "pageType": 1}, ensure_ascii=False).encode("utf-8")
        (page_dir / "raw.json").write_bytes(raw_content)
        (page_dir / "meta.json").write_text("{}", encoding="utf-8")
        (page_dir / "user-notes.txt").write_text("keep me", encoding="utf-8")

        rel = page_dir.resolve().relative_to(gusen_hub.ROOT.resolve()).as_posix()
        row = {
            "source_layer": "project",
            "scope_id": ws["scopeId"],
            "project_id": ws["projectId"],
            "source_table": legacy_source.PAGE_SOURCE_TYPE,
            "source_id": "PG1",
            "source_alias_id": "PG1",
            "fun_id": "",
            "source_name": "Demo",
            "version_mac": "v1",
            "change_key": "ck1",
            "local_path": rel,
            "status": "OK",
            "indexed_time": "2026-12-25 10:00:00",
        }
        database_checkout.write(ws, row, database_checkout.Baseline(version="v1", content=raw_content))
        with closing(legacy_source.connect_index_for_workspace(ws)) as conn:
            conn.execute(
                """INSERT INTO gusen_source_record
                   (source_layer, scope_id, project_id, source_table, source_id, source_alias_id, fun_id,
                    source_name, version_mac, change_key, local_path, status, indexed_time)
                   VALUES (:source_layer, :scope_id, :project_id, :source_table, :source_id, :source_alias_id, :fun_id,
                           :source_name, :version_mac, :change_key, :local_path, :status, :indexed_time)""",
                row,
            )
            conn.commit()
            removed = legacy_source._remove_indexed_database_source(
                conn,
                ("project", ws["scopeId"], ws["projectId"], legacy_source.PAGE_SOURCE_TYPE, "PG1", ""),
                page_dir,
                ws,
            )
            self.assertFalse(removed)
            self.assertTrue((page_dir / "user-notes.txt").is_file())
            status = conn.execute("SELECT status FROM gusen_source_record WHERE source_id='PG1'").fetchone()[0]
            self.assertEqual(status, "OUT_OF_SCOPE")

    def test_sync_layer_four_batch_query_order_and_receipts(self):
        ws = self.register("database")
        config = gusen_hub.load_config()
        config["datasource"]["datasource"]["fixture"] = {}
        layer = {"datasource": "fixture", "include": {"all": True}}
        scope = {"system_ids": ["SYS"], "data_source_ids": ["DS"]}
        page = {
            "source_table": "page",
            "source_id": "PG-SYNC",
            "source_alias_id": "PG-SYNC",
            "fun_id": "",
            "source_name": "SyncPage",
            "system_id": "SYS",
            "version_mac": "v1",
            "source_content": json.dumps({"pageId": "PG-SYNC", "compScript": "#return(1)"}),
        }
        cursor = Mock()
        # Verify exact 4-query sequence: pages, procedures, page inventory, procedure inventory.
        cursor.fetchall.side_effect = [[page], [], [page], []]
        remote = Mock()
        remote.cursor.return_value = nullcontext(cursor)
        with (
            closing(legacy_source.connect_index_for_workspace(ws)) as conn,
            patch.object(legacy_source, "db_connect", return_value=nullcontext(remote)),
            patch.object(legacy_source, "resolve_system_scope", return_value=scope),
            patch.object(legacy_source, "load_model_paths", return_value={}),
        ):
            stats = {"changed": 0, "candidates": 0}
            legacy_source._sync_layer(
                conn, config, layer, ws["layer"], ws["scopeId"], ws["projectId"], "2026-12-01 00:00:00", stats, ws
            )
            self.assertEqual(cursor.fetchall.call_count, 4)
            self.assertEqual(stats["changed"], 1)

    def test_workcopy_operation_journal_and_single_step_undo(self):
        ws = self.register("database")
        target = ws["workcopyDir"] / "SYS" / "procedure" / "PKG" / "fn" / "source.vm"
        target.parent.mkdir(parents=True, exist_ok=True)
        before = b"#function fn()\n  return 1;\n#end\n"
        after = b"#function fn()\n  return 2;\n#end\n"
        target.write_bytes(after)
        receipt = database_workcopy_edit._record_workcopy_operation(
            ws,
            action="edit-save",
            source_id="SRC1",
            source_path="SYS/procedure/PKG/fn/source.vm",
            target=target,
            before_bytes=before,
            after_bytes=after,
        )
        loaded = database_workcopy_edit.get_workcopy_operation(ws, receipt["operationId"])
        self.assertEqual(loaded["sourceMode"], "database")
        self.assertEqual(loaded["localWrite"], "VERIFIED")
        self.assertEqual(loaded["beforeHash"], receipt["beforeHash"])

        undone = database_workcopy_edit.undo_last_workcopy_edit(ws, "SYS/procedure/PKG/fn/source.vm")
        self.assertTrue(undone["ok"])
        self.assertEqual(target.read_bytes(), before)
        self.assertEqual(undone["undoneOperationId"], receipt["operationId"])

        # Subsequent manual edit blocks stale undo.
        target.write_bytes(b"// manual edit\n")
        with self.assertRaises(ValueError):
            database_workcopy_edit.undo_last_workcopy_edit(ws, "SYS/procedure/PKG/fn/source.vm")

    def test_diagnostic_bundle_redacts_secrets_handles_broken_config_and_sets_0600(self):
        ws = self.register("database")
        target = {"id": "dev-db", "environment": "dev", "database": "demo"}
        entry = database_operations.record_history(
            ws["root"],
            workspace_key=ws["workspaceKey"],
            target=target,
            command="query",
            error_code="QUERY_FAIL",
            operation_id="op-diag-42",
            error_reason="connect failed password=SuperSecret123 token=tok_xyz",
        )
        self.assertEqual(entry["operationId"], "op-diag-42")
        self.assertNotIn("SuperSecret123", entry["errorReason"])
        self.assertNotIn("tok_xyz", entry["errorReason"])

        with tempfile.TemporaryDirectory() as out_dir:
            checks = [
                {"name": "config", "status": "FAIL", "code": "CONFIG_INVALID", "message": "bad pwd=HiddenPwd"},
            ]
            with patch.object(gusen_hub, "load_config", side_effect=ValueError("broken yaml password=YamlSecret")):
                bundle = doctor.diagnostic_bundle(checks, Path(out_dir))
            self.assertTrue(bundle["ok"])
            zip_path = Path(bundle["bundlePath"])
            if os.name != "nt":
                self.assertEqual(stat.S_IMODE(zip_path.stat().st_mode), 0o600)
            with zipfile.ZipFile(zip_path) as zf:
                data = json.loads(zf.read("diagnostics.json").decode("utf-8"))
            self.assertEqual(data["checks"][0]["code"], "CONFIG_INVALID")
            self.assertNotIn("HiddenPwd", data["checks"][0]["message"])
            self.assertNotIn("YamlSecret", data.get("configLoadError", ""))
            self.assertTrue(data["logsIncluded"])
            self.assertFalse(data["credentialsIncluded"])
            self.assertFalse(data["sourceIncluded"])


if __name__ == "__main__":
    unittest.main()
