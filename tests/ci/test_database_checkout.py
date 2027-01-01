"""Single DATABASE checkout through synchronization, editing, and verified readback."""

from contextlib import closing, contextmanager, nullcontext
import base64
import hashlib
import json
import os
import subprocess
import sys
import threading
import time
import unittest
from pathlib import Path
from types import SimpleNamespace
from unittest.mock import MagicMock, Mock, patch

from common import config_store, database_checkout, database_workcopy_edit, gusen_hub, legacy_source, legacy_source_read
from common.database_node_sync import sync_verified_source
from common.database_source_publish import source_identity
from common.database_sync_receipts import file_stamp, file_version
from providers.source_helper import SourceHelperMcpServer
from test_provider_regressions import WorkspaceCase


@contextmanager
def windows_handle(path, share):
    # Keep a real file handle in another process, independent of the test runner.
    code = """
import ctypes, sys
from ctypes import wintypes as w
kernel = ctypes.WinDLL("kernel32", use_last_error=True)
open_file = kernel.CreateFileW
open_file.argtypes = [w.LPCWSTR, w.DWORD, w.DWORD, w.LPVOID, w.DWORD, w.DWORD, w.HANDLE]
open_file.restype = w.HANDLE
handle = open_file(sys.argv[1], 0x80000000, int(sys.argv[2]), None, 3, 0, None)
if handle == w.HANDLE(-1).value:
    raise ctypes.WinError(ctypes.get_last_error())
print("ready", flush=True)
sys.stdin.read(1)
kernel.CloseHandle(w.HANDLE(handle))
"""
    with subprocess.Popen([sys.executable, "-c", code, str(path), str(share)],
                          stdin=subprocess.PIPE, stdout=subprocess.PIPE) as child:
        try:
            if child.stdout.readline().strip() != b"ready":
                raise RuntimeError("CreateFileW did not acquire the fixture")
            yield child
        finally:
            child.stdin.close()
            child.wait(timeout=10)


class DatabaseCheckoutTest(WorkspaceCase):
    def setUp(self):
        super().setUp()
        self.workspace = self.register("database")
        self.key = self.workspace["workspaceKey"]
        self.config = gusen_hub.load_config()
        self.config["datasource"]["datasource"]["fixture"] = {}
        self.layer_config = {"datasource": "fixture", "include": {"all": True}}
        self.scope = {"system_ids": ["SYS"], "data_source_ids": ["DS"]}
        self.procedure = {
            "source_table": "procedure", "source_id": "PROC", "source_alias_id": "fixture.proc",
            "fun_id": "sample", "source_name": "Fixture function", "data_source_id": "DS",
        }
        self.page = {
            "source_table": "page", "source_id": "PG", "source_alias_id": "fixture.page", "fun_id": "",
            "source_name": "Fixture page", "system_id": "SYS",
        }
        self.conn = self.enterContext(closing(legacy_source.connect_index_for_workspace(self.workspace)))

    def sync(self, pages=(), procedures=(), inventory=None):
        cursor = Mock()
        cursor.fetchall.side_effect = [list(pages), list(procedures), list(pages),
                                       list(procedures) if inventory is None else inventory]
        remote = Mock()
        remote.cursor.return_value = nullcontext(cursor)
        with (patch.object(legacy_source, "db_connect", return_value=nullcontext(remote)),
              patch.object(legacy_source, "resolve_system_scope", return_value=self.scope),
              patch.object(legacy_source, "load_model_paths", return_value={})):
            return legacy_source._sync_layer(
                self.conn, self.config, self.layer_config, self.workspace["layer"], self.workspace["scopeId"],
                self.workspace["projectId"], "2026-11-01 00:00:00", {"changed": 0, "candidates": 0}, self.workspace,
            )

    def identity(self, category):
        record, = self.tool("legacy-source", key=self.key, args=["catalog", "--type", category])["items"]
        return {field: record[field] for field in ("recordId", "sourceId", "sourcePath")}

    def local(self, action, identity, **payload):
        return self.tool("legacy-source", key=self.key, args=[action], payload={**identity, **payload})

    def changes(self):
        return self.tool("legacy-source", key=self.key, args=["review-workcopies"])["items"]

    def page_version(self, version, **fields):
        model = {"pageId": "PG", "pageType": 1, "title": version, "compScript": "return 1;", **fields}
        return dict(self.page, source_content=json.dumps(model), version_mac=version)

    def prepare_page(self, **fields):
        self.sync(pages=[self.page_version("v1", **fields)])
        return self.workspace["checkoutPath"] / self.identity("page")["sourcePath"]

    def save_procedure_for_recovery(self, content="after"):
        self.sync(procedures=[dict(self.procedure, source_content="before", version_mac="v1")])
        identity = self.identity("procedure")
        original = self.local("edit-read", identity)
        saved = self.local("edit-save", identity, sourceHash=original["sourceHash"], content=content)
        return identity, self.workspace["workcopyDir"] / identity["sourcePath"], original, saved

    def test_undo_rechecks_content_inside_both_locks(self):
        identity, target, _, _ = self.save_procedure_for_recovery()
        held = []
        lock = legacy_source.file_lock

        @contextmanager
        def concurrent_change(path, *args, **kwargs):
            with lock(path, *args, **kwargs):
                held.append(path.name)
                if path.name == ".workcopy.lock":
                    target.write_bytes(b"newer")
                yield

        with patch.object(legacy_source, "file_lock", concurrent_change):
            with self.assertRaisesRegex(ValueError, "再次修改"):
                database_workcopy_edit.undo_last_workcopy_edit(self.workspace, identity["sourcePath"])
        self.assertEqual(target.read_bytes(), b"newer")
        self.assertEqual(held[:2], [".source-write.lock", ".workcopy.lock"])

    def test_undo_checks_snapshot_against_operation_and_checkout_target(self):
        identity, target, _, saved = self.save_procedure_for_recovery()
        folder = database_workcopy_edit._workcopy_operations_dir(self.workspace)
        snapshot, = folder.glob("undo-*.json")
        original = json.loads(snapshot.read_bytes())
        other = self.workspace["root"] / "notes.txt"
        after = target.read_bytes()
        other.write_bytes(after)
        for change in ({"workspaceKey": "another"}, {"sourcePath": "notes.txt"}, {"sourceId": "other"},
                       {"operationId": "9" * 32}, {"path": str(other)}, {"beforeBase64": "YWJj",
                        "beforeHash": hashlib.sha256(b"abc").hexdigest()}):
            with self.subTest(change=change):
                snapshot.write_text(json.dumps({**original, **change}), encoding="utf-8")
                with self.assertRaises((ValueError, FileNotFoundError)):
                    database_workcopy_edit.undo_last_workcopy_edit(self.workspace, identity["sourcePath"])
                self.assertEqual(target.read_bytes(), after)
                self.assertEqual(other.read_bytes(), after)
        with self.assertRaises(ValueError):
            database_workcopy_edit.get_workcopy_operation(self.workspace, snapshot.stem)
        self.assertEqual(original["operationId"], saved["operationId"])

    def test_receipt_failure_reports_saved_bytes_without_advertising_an_unavailable_undo(self):
        atomic = database_workcopy_edit.atomic_text

        def no_snapshot(path, text):
            if path.name.startswith("undo-"):
                raise PermissionError("private driver detail")
            return atomic(path, text)

        with patch.object(database_workcopy_edit, "atomic_text", side_effect=no_snapshot):
            identity, target, _, saved = self.save_procedure_for_recovery()
        self.assertEqual(saved["sourceHash"], hashlib.sha256(target.read_bytes()).hexdigest())
        self.assertEqual((saved["localWrite"], saved["receiptStatus"]), ("VERIFIED", "PARTIAL"))
        self.assertIn("撤销快照", saved["receiptWarning"])
        self.assertNotIn("private driver detail", json.dumps(saved))
        journal = database_workcopy_edit.get_workcopy_operation(self.workspace, saved["operationId"])
        self.assertEqual(journal["receiptStatus"], "PARTIAL")
        self.assertEqual([step["action"] for step in saved["recoveryActions"]], ["inspect-workcopy-operation"])
        with patch.object(database_workcopy_edit, "atomic_text", side_effect=OSError("disk full")):
            last = self.local("edit-save", identity, sourceHash=saved["sourceHash"], content="last")
        self.assertEqual(target.read_bytes(), b"last")
        self.assertEqual((last["localWrite"], last["receiptStatus"]), ("VERIFIED", "PARTIAL"))
        self.assertIn("操作回执", last["receiptWarning"])
        self.assertEqual(last["recoveryActions"], [])
        self.assertNotIn("disk full", str(last))

    def test_recovery_commands_verify_original_operation_and_only_preview_undo(self):
        identity, target, original, saved = self.save_procedure_for_recovery()
        before_preview = target.read_bytes()
        inspect, preview = saved["recoveryActions"]
        self.assertEqual(inspect["command"], "legacy-source workcopy-operation")
        self.assertEqual(preview["command"], "legacy-source workcopy-undo-preview")
        self.assertEqual(preview["args"]["operationId"], saved["operationId"])
        record = self.local("workcopy-operation", inspect["args"])
        self.assertTrue(record["matchesAfter"])
        self.assertNotIn("beforeBase64", record)
        self.assertEqual(record["operationId"], saved["operationId"])
        with self.assertRaises(ValueError):
            self.local("workcopy-operation", {**inspect["args"], "workspaceKey": "another"})
        undo = self.local("workcopy-undo-preview", preview["args"])
        self.assertEqual(target.read_bytes(), before_preview)
        self.assertEqual(undo["candidateSourceHash"], original["sourceHash"])
        self.assertEqual(undo["candidate"]["content"], original["content"])
        self.assertEqual(undo["candidate"]["sourceHash"], saved["sourceHash"])
        # The restoration goes through the normal provider preview and checked save.
        verified = self.local("edit-preview", undo["candidate"])
        self.assertEqual(verified["candidateSourceHash"], original["sourceHash"])
        self.local("edit-save", undo["candidate"], candidateSourceHash=verified["candidateSourceHash"])
        self.assertEqual(self.local("edit-read", identity)["sourceHash"], original["sourceHash"])
        self.assertFalse(self.local("workcopy-operation", inspect["args"])["matchesAfter"])
        with self.assertRaises(ValueError):
            self.local("workcopy-undo-preview", preview["args"])

    def test_public_undo_binds_latest_operation_even_if_content_returns_to_same_hash(self):
        identity, target, original, first = self.save_procedure_for_recovery()
        undo = self.local("workcopy-undo-preview", first["recoveryActions"][1]["args"])
        approved = self.local("edit-preview", undo["candidate"])
        later = self.local("edit-save", identity, content="intermediate", sourceHash=first["sourceHash"])
        newest = self.local("edit-save", identity, content="after", sourceHash=later["sourceHash"])
        self.assertEqual(newest["sourceHash"], first["sourceHash"])
        self.assertNotEqual(newest["operationId"], first["operationId"])
        with self.assertRaisesRegex(ValueError, "最近一次操作"):
            self.local("edit-save", undo["candidate"], candidateSourceHash=approved["candidateSourceHash"])
        with self.assertRaisesRegex(ValueError, "最近一次操作"):
            self.local("edit-preview", undo["candidate"])
        self.assertEqual(target.read_bytes(), b"after")
        self.assertEqual(undo["candidate"]["undoOperationId"], first["operationId"])
        latest = self.local("workcopy-undo-preview", newest["recoveryActions"][1]["args"])
        self.assertEqual(latest["candidate"]["content"], "intermediate")
        result = self.local("edit-save", latest["candidate"], candidateSourceHash=latest["candidateSourceHash"])
        self.assertEqual(result["undoneOperationId"], newest["operationId"])
        self.assertEqual(target.read_bytes(), b"intermediate")
        self.assertNotEqual(result["sourceHash"], original["sourceHash"])

    def test_recovery_preview_and_save_reject_wrong_project_even_with_identical_source(self):
        identity, target, _, saved = self.save_procedure_for_recovery()
        undo = self.local("workcopy-undo-preview", saved["recoveryActions"][1]["args"])
        self.tool("workspace-create", payload={"sourceMode": "database", "name": "Other", "id": "other"})
        self.workspace = gusen_hub.resolve_workspace(gusen_hub.load_config(), "other")
        self.conn = self.enterContext(closing(legacy_source.connect_index_for_workspace(self.workspace)))
        self.key = "other"
        other_identity, other_target, _, matching = self.save_procedure_for_recovery()
        self.assertEqual(identity, other_identity)
        self.assertEqual(saved["sourceHash"], matching["sourceHash"])
        self.assertNotEqual(target, other_target)
        for command in ["edit-preview", "edit-save"]:
            for candidate in (undo["candidate"], {**identity, "workspaceKey": "fixture-database",
                              "sourceHash": saved["sourceHash"], "content": "before"}):
                with self.subTest(command=command, fields=sorted(candidate)):
                    with self.assertRaisesRegex(ValueError, "工作区"):
                        self.local(command, candidate, candidateSourceHash=undo["candidateSourceHash"])
                    self.assertEqual(other_target.read_bytes(), b"after")
                    self.assertEqual(target.read_bytes(), b"after")

    def test_partial_receipts_cannot_reactivate_an_old_undo_after_same_content_is_saved_again(self):
        identity, target, _, saved = self.save_procedure_for_recovery()
        args = saved["recoveryActions"][1]["args"]
        undo = self.local("workcopy-undo-preview", args)
        atomic = database_workcopy_edit.atomic_text

        def missing_slot(path, text):
            if path.name.startswith("undo-"):
                raise PermissionError("cannot replace undo")
            return atomic(path, text)

        with patch.object(database_workcopy_edit, "atomic_text", side_effect=missing_slot):
            changed = self.local("edit-save", identity, content="middle", sourceHash=saved["sourceHash"])
            latest = self.local("edit-save", identity, content="after", sourceHash=changed["sourceHash"])
        for result in (changed, latest):
            self.assertEqual(result["receiptStatus"], "PARTIAL")
            self.assertEqual([item["action"] for item in result["recoveryActions"]], ["inspect-workcopy-operation"])
        self.assertEqual(latest["sourceHash"], saved["sourceHash"])
        # The original operation still describes the same bytes but no longer owns the undo slot.
        self.assertTrue(self.local("workcopy-operation", saved["recoveryActions"][0]["args"])["matchesAfter"])
        for command, body in (("workcopy-undo-preview", args), ("edit-preview", undo["candidate"]),
                              ("edit-save", {**undo["candidate"], "candidateSourceHash": undo["candidateSourceHash"]})):
            with self.subTest(command=command), self.assertRaisesRegex(ValueError, "再次修改|文件版本"):
                self.local(command, body)
            self.assertEqual(target.read_bytes(), b"after")
        with self.assertRaisesRegex(ValueError, "再次修改|文件版本"):
            database_workcopy_edit.undo_last_workcopy_edit(self.workspace, identity["sourcePath"])
        self.assertEqual(target.read_bytes(), b"after")

    def test_replacing_file_with_identical_content_invalidates_undo_even_if_mtime_is_preserved(self):
        identity, target, _, saved = self.save_procedure_for_recovery()
        stat = target.stat()
        other = target.with_name("replacement")
        other.write_bytes(target.read_bytes())
        os.utime(other, ns=(stat.st_atime_ns, stat.st_mtime_ns))
        os.replace(other, target)
        self.assertNotEqual(file_stamp(stat), file_stamp(target.stat()))
        with self.assertRaisesRegex(ValueError, "再次修改|文件版本"):
            self.local("workcopy-undo-preview", saved["recoveryActions"][1]["args"])
        self.assertEqual(self.local("edit-read", identity)["content"], "after")

    def test_undo_rejects_substituted_text_or_missing_evidence_before_any_write(self):
        _, target, _, saved = self.save_procedure_for_recovery()
        undo = self.local("workcopy-undo-preview", saved["recoveryActions"][1]["args"])
        for payload in ({**undo["candidate"], "content": "replacement",
                         "candidateSourceHash": hashlib.sha256(b"replacement").hexdigest()},
                        undo["candidate"], {**undo["candidate"], "undoOperationId": None,
                                            "candidateSourceHash": undo["candidateSourceHash"]},
                        {**undo["candidate"], "candidateSourceHash": undo["candidateSourceHash"],
                         "workspaceKey": ""}):
            with self.subTest(fields=sorted(payload)):
                with self.assertRaises(ValueError):
                    self.local("edit-save", payload)
                self.assertEqual(target.read_bytes(), b"after")
        self.assertEqual(self.local("workcopy-undo-preview", saved["recoveryActions"][1]["args"]), undo)

    def test_public_undo_of_expansion_reactivates_only_the_reviewed_marker(self):
        row = {**self.procedure, "source_content": "return @inherit();\n", "version_mac": "v1",
               "product_source_content": "#return('product');"}
        self.sync(procedures=[row])
        identity = self.identity("procedure")
        baseline = lambda: database_checkout.require(self.workspace, row)
        target = self.workspace["checkoutPath"] / identity["sourcePath"]
        changed = "local();\nreturn @inherit();\n"
        self.local("edit-save", identity, sourceHash=self.local("edit-read", identity)["sourceHash"], content=changed)
        expansion = self.local("edit-read", identity, materializeInheritedProcedure=True)
        saved = self.local("edit-save", identity, sourceHash=expansion["sourceHash"], content="edited_body();",
                           materializeInheritedProcedure=True, controlFlowConfirmed=True,
                           expectedProductHash=expansion["productHash"])
        args = saved["recoveryActions"][1]["args"]
        with self.assertRaisesRegex(ValueError, "控制流"):
            self.local("workcopy-undo-preview", args)
        undo = self.local("workcopy-undo-preview", args, controlFlowConfirmed=True)
        self.assertEqual(undo["candidate"]["content"], changed)
        with self.assertRaisesRegex(ValueError, "继承标记"):
            self.local("edit-preview", identity, sourceHash=saved["sourceHash"], content=changed)
        with self.assertRaises(ValueError):
            self.local("edit-preview", undo["candidate"], content="return @inherit();")
        verified = self.local("edit-preview", undo["candidate"])
        restored = self.local("edit-save", undo["candidate"], candidateSourceHash=verified["candidateSourceHash"])
        self.assertEqual(target.read_bytes(), changed.encode())
        self.assertIsNone(baseline().materialized_from)
        self.assertEqual("preserve", self.local("publish-preview", identity, compareMirror=True)["procedureInheritance"]["mode"])
        redo = self.local("workcopy-undo-preview", restored["recoveryActions"][1]["args"], controlFlowConfirmed=True)
        repeated = self.local("edit-save", redo["candidate"], candidateSourceHash=redo["candidateSourceHash"])
        self.assertEqual(target.read_bytes(), b"edited_body();")
        self.assertEqual("materialize", self.local("publish-preview", identity, compareMirror=True)["procedureInheritance"]["mode"])
        stale = self.local("workcopy-undo-preview", repeated["recoveryActions"][1]["args"], controlFlowConfirmed=True)
        self.sync(procedures=[{**row, "product_source_content": "#return('changed');"}])
        with self.assertRaisesRegex(ValueError, "继承依据|产品源码"):
            self.local("edit-save", stale["candidate"], candidateSourceHash=stale["candidateSourceHash"])
        self.assertEqual(target.read_bytes(), b"edited_body();")

    def test_public_undo_of_revert_rechecks_both_layers_when_restoring_expanded_procedure(self):
        row = {**self.procedure, "source_content": "@inherit();", "version_mac": "v1",
               "product_source_content": "product_body();"}
        self.sync(procedures=[row])
        identity = self.identity("procedure")
        expansion = self.local("edit-read", identity, materializeInheritedProcedure=True)
        self.local("edit-save", identity, sourceHash=expansion["sourceHash"], content="edited_body();",
                   materializeInheritedProcedure=True, expectedProductHash=expansion["productHash"])
        preview = self.local("revert-preview", identity)
        result = self.local("revert-confirm", identity, reviewId=preview["reviewId"])
        undo = self.local("workcopy-undo-preview", result["recoveryActions"][1]["args"])
        verified = self.local("edit-preview", undo["candidate"])
        self.local("edit-save", undo["candidate"], candidateSourceHash=verified["candidateSourceHash"])
        self.assertEqual(self.local("edit-read", identity)["content"], "edited_body();")
        self.assertEqual(self.local("publish-preview", identity, compareMirror=True)["procedureInheritance"],
                         {"mode": "materialize", "productHash": expansion["productHash"]})

    def test_inheritance_transition_cannot_change_only_the_file_or_only_the_basis_on_write_error(self):
        row = {**self.procedure, "source_content": "@inherit();", "version_mac": "v1",
               "product_source_content": "product_body();"}
        self.sync(procedures=[row])
        identity = self.identity("procedure")
        expansion = self.local("edit-read", identity, materializeInheritedProcedure=True)
        target = self.workspace["checkoutPath"] / identity["sourcePath"]
        payload = {**identity, "materializeInheritedProcedure": True, "expectedProductHash": expansion["productHash"],
                   "sourceHash": expansion["sourceHash"], "content": "edited_body();"}

        def check_io_failure(candidate):
            before = target.read_bytes()
            basis = database_checkout.require(self.workspace, row)
            replace = os.replace

            def fail_replacement(source, dest):
                if dest == target:
                    raise OSError("disk failure")
                return replace(source, dest)

            for name, fault in (("basis", patch.object(database_checkout, "write", side_effect=OSError("disk failure"))),
                                ("source", patch("os.replace", side_effect=fail_replacement))):
                with self.subTest(failure=name), fault:
                    with self.assertRaisesRegex(OSError, "disk failure"):
                        self.local("edit-save", candidate)
                self.assertEqual(target.read_bytes(), before)
                self.assertEqual(database_checkout.require(self.workspace, row), basis)

        check_io_failure(payload)
        result = self.local("edit-save", payload)
        undo = self.local("workcopy-undo-preview", result["recoveryActions"][1]["args"])
        candidate = {**undo["candidate"], "candidateSourceHash": undo["candidateSourceHash"]}
        check_io_failure(candidate)
        self.local("edit-save", candidate)
        self.assertEqual(target.read_bytes(), row["source_content"].encode())

    def prepare_expanded_revert(self):
        row = {**self.procedure, "source_content": "@inherit();", "version_mac": "v1",
               "product_source_content": "product_body();"}
        self.sync(procedures=[row])
        identity = self.identity("procedure")
        expansion = self.local("edit-read", identity, materializeInheritedProcedure=True)
        saved = self.local("edit-save", identity, sourceHash=expansion["sourceHash"], content="edited_body();",
                           materializeInheritedProcedure=True, expectedProductHash=expansion["productHash"])
        revert = self.local("revert-preview", identity)
        return row, identity, Path(saved["path"]), revert["reviewId"], saved["recoveryActions"][1]["args"]

    def test_revert_requires_successful_basis_change_and_preserves_previous_undo_on_error(self):
        row, identity, target, review_id, args = self.prepare_expanded_revert()
        baseline = database_checkout.require(self.workspace, row)
        self.assertIsNotNone(baseline.materialized_from)
        for operation in ("basis", "index"):
            with self.subTest(operation=operation):
                fail = (patch.object(database_checkout, "write", side_effect=OSError("basis"))
                        if operation == "basis" else patch.object(legacy_source, "_index_database_details",
                                                                side_effect=OSError("index")))
                with fail, self.assertRaisesRegex(OSError, operation):
                    self.local("revert-confirm", identity, reviewId=review_id)
                self.assertEqual(target.read_bytes(), b"edited_body();")
                self.assertEqual(database_checkout.require(self.workspace, row), baseline)
                self.assertEqual(self.local("publish-preview", identity, compareMirror=True)["procedureInheritance"]["mode"],
                                 "materialize")
                if operation == "basis":
                    self.assertEqual(self.local("workcopy-undo-preview", args)["candidate"]["content"], "@inherit();")
        saved = self.local("revert-confirm", identity, reviewId=review_id)
        self.assertEqual(target.read_bytes(), b"@inherit();")
        self.assertIsNone(database_checkout.require(self.workspace, row).materialized_from)
        self.assertEqual(self.local("workcopy-undo-preview", saved["recoveryActions"][1]["args"])["candidate"]["content"],
                         "edited_body();")

    def test_inheritance_rollback_interruption_preserves_backup_blocks_next_edit_and_can_recover(self):
        from common import source_store

        row, identity, target, review_id, args = self.prepare_expanded_revert()
        before = database_checkout.require(self.workspace, row)
        replace = os.replace

        def blocked(source, dest):
            if dest == target:
                raise PermissionError("source busy")
            if Path(source).name.startswith("backup-") and dest == database_checkout._path(self.workspace, row):
                raise PermissionError("baseline busy")
            return replace(source, dest)

        with patch("os.replace", side_effect=blocked), self.assertRaisesRegex(OSError, "尚未恢复") as error:
            self.local("revert-confirm", identity, reviewId=review_id)
        self.assertEqual(target.read_bytes(), b"edited_body();")
        self.assertTrue(database_checkout._path(self.workspace, row).is_file())
        causes = []
        failure = error.exception
        while failure is not None:
            causes.append(str(failure))
            failure = failure.__context__
        self.assertIn("source busy", causes)
        self.assertIn("baseline busy", causes)
        with self.assertRaisesRegex(ValueError, "尚未恢复"):
            self.local("edit-save", identity, sourceHash=hashlib.sha256(target.read_bytes()).hexdigest(), content="new")
        with self.assertRaisesRegex(ValueError, "尚未恢复"):
            self.local("workcopy-undo-preview", args)
        self.assertEqual(target.read_bytes(), b"edited_body();")
        with legacy_source.file_lock(self.workspace["contextDir"] / ".source-write.lock"):
            source_store.recover(self.conn, self.workspace)
        self.assertEqual(database_checkout.require(self.workspace, row), before)
        self.assertEqual(target.read_bytes(), b"edited_body();")
        self.assertEqual(self.local("workcopy-undo-preview", args)["candidate"]["content"], "@inherit();")
        self.assertFalse(list((self.workspace["indexPath"].parent / "source-transactions").iterdir()))

    def test_checkout_files_save_failure_at_index_rolls_back_canonical_source_and_preserves_index(self):
        identity, target, _, saved = self.save_procedure_for_recovery()
        def versions():
            return [tuple(row) for row in self.conn.execute(
                "SELECT source_record_id, source_hash FROM source_body_content ORDER BY source_record_id, source_hash"
            )]
        before = versions()
        self.assertIn((identity["recordId"], saved["sourceHash"]), before)
        with patch.object(legacy_source, "_index_database_details", side_effect=OSError("index unavailable")):
            with self.assertRaisesRegex(OSError, "index unavailable"):
                self.local("edit-save", identity, sourceHash=saved["sourceHash"], content="pending")
        self.assertEqual(target.read_bytes(), b"after")
        self.assertEqual(versions(), before)
        self.assertEqual(self.conn.execute("PRAGMA integrity_check").fetchone()[0], "ok")
        self.assertFalse(list((self.workspace["indexPath"].parent / "source-transactions").iterdir()))
        result = self.local("edit-save", identity, sourceHash=saved["sourceHash"], content="retry")
        self.assertIn((identity["recordId"], result["sourceHash"]), versions())

    def test_checkout_files_save_rechecks_external_edit_while_windows_replace_waits(self):
        identity, target, _, saved = self.save_procedure_for_recovery()
        replace = os.replace

        def later_edit(source, dest):
            if dest == target:
                target.write_bytes(b"unrelated later work")
                error = PermissionError("in use")
                error.winerror = 32
                raise error
            return replace(source, dest)

        with patch("os.replace", side_effect=later_edit), patch("common.persistence.time.sleep") as wait:
            with self.assertRaisesRegex(ValueError, "本地源码已变化"):
                self.local("edit-save", identity, sourceHash=saved["sourceHash"], content="pending")
        wait.assert_called_once()
        self.assertEqual(target.read_bytes(), b"unrelated later work")
        self.assertFalse(list((self.workspace["indexPath"].parent / "source-transactions").iterdir()))

    def test_damaged_history_aborts_sync_preserving_local_edit_baselines_and_index(self):
        row = {**self.procedure, "source_content": "remote();", "version_mac": "v1"}
        self.sync(pages=[self.page_version("v1")], procedures=[row])
        identity = self.identity("procedure")
        target = self.workspace["checkoutPath"] / identity["sourcePath"]
        self.local("edit-save", identity, sourceHash=self.local("edit-read", identity)["sourceHash"], content="local();")
        baseline = database_checkout._path(self.workspace, row)
        baseline.write_bytes(baseline.read_bytes() + b"broken history")

        def state():
            files = {str(f): f.read_bytes() for root in (self.workspace["checkoutPath"],
                     database_checkout.baseline_root(self.workspace)) for f in root.rglob("*") if f.is_file()}
            records = [tuple(r) for r in self.conn.execute("SELECT * FROM gusen_source_record ORDER BY record_id")]
            sync = [tuple(r) for r in self.conn.execute("SELECT * FROM gusen_sync_state ORDER BY state_key")]
            return files, records, sync

        before = state()
        with self.assertRaisesRegex(ValueError, "历史损坏"):
            self.sync(pages=[self.page_version("v2")], procedures=[{**row, "source_content": "changed();", "version_mac": "v2"}])
        self.assertEqual(state(), before)
        self.assertEqual(target.read_bytes(), b"local();")
        self.assertEqual(self.conn.execute("PRAGMA integrity_check").fetchone()[0], "ok")

    def test_checkout_files_unchanged_projection_and_unmanaged_files_survive(self):
        raw = self.prepare_page(sql="select 1")
        script = raw.parent / "scripts" / "compScript.vm"
        obsolete = raw.parent / "scripts" / "sql.sql"
        other = raw.parent / "scripts" / "mine.js"
        other.write_bytes(b"unmanaged")
        self.assertTrue(obsolete.is_file())
        before = file_stamp(script.stat())
        folder_id = raw.parent.stat().st_ino
        self.sync(pages=[self.page_version("v2")])
        self.assertEqual(folder_id, raw.parent.stat().st_ino)
        self.assertEqual(before, file_stamp(script.stat()))
        self.assertEqual(b"unmanaged", other.read_bytes())
        self.assertFalse(obsolete.exists())
        self.assertEqual("v2", json.loads(raw.read_bytes())["title"])

    def test_checkout_files_retires_only_verified_scripts_missing_from_local_model(self):
        raw = self.prepare_page(sql="select 1")
        script = raw.parent / "scripts" / "sql.sql"
        note = script.with_name("notes.sql")
        note.write_text("keep", encoding="utf-8")
        draft = json.loads(raw.read_bytes())
        del draft["sql"]
        raw.write_text(json.dumps(draft), encoding="utf-8")
        self.sync(pages=[self.page_version("v2")])
        self.assertFalse(script.exists())
        self.assertEqual("keep", note.read_text(encoding="utf-8"))

    def test_checkout_files_case_only_projection_change_keeps_output(self):
        raw = self.prepare_page(tabs=[{"id": "Foo", "sql": "select 1"}])
        self.sync(pages=[self.page_version("v2", tabs=[{"id": "foo", "sql": "select 2"}])])
        script = raw.parent / "scripts" / "foo.sql.sql"
        self.assertEqual("select 2", script.read_text(encoding="utf-8"))
        self.assertEqual(1, len(list(script.parent.glob("*.sql"))))

    def test_checkout_files_later_save_does_not_get_sync_receipt(self):
        from common.database_sync_receipts import verify_versions
        raw = self.prepare_page()
        draft = self.page_version("later save")["source_content"].encode()
        update = legacy_source.update_checkout_file

        def save_after_update(path, content, **kwargs):
            result = update(path, content, **kwargs)
            if path == raw:
                raw.write_bytes(draft)
            return result

        with patch.object(legacy_source, "update_checkout_file", side_effect=save_after_update):
            self.sync(pages=[self.page_version("v2")])
        self.assertEqual(draft, raw.read_bytes())
        proof = {"path": str(raw), "sourceHash": hashlib.sha256(draft).hexdigest()}
        self.assertEqual([], verify_versions(self.workspace, [proof], {}))
        self.assertEqual(1, len(self.changes()))

    def test_checkout_files_index_read_denied_rolls_back_instead_of_publishing_empty_index(self):
        raw = self.prepare_page()
        before = raw.read_bytes()
        index = legacy_source._database_index_payload

        def locked_index(*args):
            denied = PermissionError("busy")
            denied.winerror = 32
            with patch.object(Path, "read_bytes", side_effect=denied), patch("common.persistence.time.sleep"):
                return index(*args)

        with patch.object(legacy_source, "_database_index_payload", side_effect=locked_index):
            with self.assertRaisesRegex(PermissionError, "读取本地源码"):
                self.sync(pages=[self.page_version("v2")])
        self.assertEqual(before, raw.read_bytes())
        self.assertEqual("v1", database_checkout.read(self.workspace, self.page).version)

    def test_checkout_files_recovery_conflict_does_not_block_independent_rollback(self):
        from common import source_store
        raw = self.prepare_page()
        script = raw.parent / "scripts" / "compScript.vm"
        before = raw.read_bytes()
        with self.assertRaisesRegex(ValueError, "新的本地修改"):
            with source_store.source_transaction(self.conn, self.workspace):
                source_store.update_checkout_file(raw, b"pending")
                source_store.update_checkout_file(script, b"generated")
                script.write_bytes(b"later edit")
                raise RuntimeError("index failed")
        self.assertEqual(before, raw.read_bytes())
        self.assertEqual(b"later edit", script.read_bytes())
        with self.assertRaisesRegex(ValueError, "尚未恢复"):
            legacy_source_read.local_changes(self.workspace)
        script.write_bytes(b"generated")
        source_store.recover(self.conn, self.workspace)
        self.assertEqual(b"return 1;", script.read_bytes())
        self.assertEqual([], self.changes())

    def test_checkout_files_rollback_handles_removed_changed_and_added_projections(self):
        raw = self.prepare_page(sql="select 1")
        before = {p: p.read_bytes() for p in raw.parent.rglob("*") if p.is_file()}
        with patch.object(legacy_source, "_database_index_payload", side_effect=RuntimeError("index failed")):
            with self.assertRaisesRegex(RuntimeError, "index failed"):
                self.sync(pages=[self.page_version("v2", compScript="return 2;", pageEvents={"onClickScript": "go()"})])
        self.assertEqual(before, {p: p.read_bytes() for p in raw.parent.rglob("*") if p.is_file()})
        self.assertEqual("v1", database_checkout.read(self.workspace, self.page).version)
        self.assertEqual([], self.changes())

    def test_checkout_files_concurrent_write_while_waiting_is_preserved(self):
        raw = self.prepare_page()
        original = os.replace

        def busy(source, dest):
            if dest == raw:
                raw.write_bytes(b"new local edit")
                error = PermissionError("busy")
                error.winerror = 32
                raise error
            return original(source, dest)

        with patch("common.source_store.os.replace", side_effect=busy):
            with self.assertRaisesRegex(ValueError, "本地源码已变化"):
                self.sync(pages=[self.page_version("v2")])
        self.assertEqual(b"new local edit", raw.read_bytes())
        self.assertEqual("v1", database_checkout.read(self.workspace, self.page).version)

    def test_checkout_files_recovery_resumes_after_interrupted_rollback(self):
        from common import source_store
        raw = self.prepare_page()
        before = raw.read_bytes()
        with patch.object(source_store, "_restore", side_effect=RuntimeError("interrupted")):
            with self.assertRaisesRegex(RuntimeError, "interrupted"):
                with source_store.source_transaction(self.conn, self.workspace):
                    source_store.update_checkout_file(raw, b"pending")
                    raise RuntimeError("cancel")
        self.assertEqual(b"pending", raw.read_bytes())
        source_store.recover(self.conn, self.workspace)
        self.assertEqual(before, raw.read_bytes())
        self.assertFalse(list((self.workspace["indexPath"].parent / "source-transactions").iterdir()))

    def test_checkout_files_local_edit_and_changed_remote_metadata(self):
        raw = self.prepare_page()
        draft = json.loads(raw.read_bytes())
        draft["title"] = "unpublished"
        raw.write_bytes(json.dumps(draft).encode())
        before = file_stamp(raw.stat())
        self.sync(pages=[self.page_version("v2", title="v1")])
        self.assertEqual(before, file_stamp(raw.stat()))
        self.assertEqual(draft, json.loads(raw.read_bytes()))
        self.assertEqual(1, len(self.changes()))
        self.assertEqual("v2", database_checkout.read(self.workspace, self.page).version)

    def test_checkout_files_locked_projection_requires_unchanged_receipt(self):
        raw = self.prepare_page()
        script = raw.parent / "scripts" / "compScript.vm"
        read = Path.read_bytes

        def deny(path):
            if path == script:
                error = PermissionError("exclusive")
                error.winerror = 32
                raise error
            return read(path)

        with patch.object(Path, "read_bytes", deny), patch("common.persistence.time.sleep"):
            self.sync(pages=[self.page_version("v2")])
            script.write_bytes(b"edited")
            with self.assertRaisesRegex(PermissionError, "compScript.vm"):
                self.sync(pages=[self.page_version("v3")])
        self.assertEqual(b"edited", script.read_bytes())
        self.assertEqual("v2", database_checkout.read(self.workspace, self.page).version)

    def test_baseline_deletion_receipt_requires_original_version_and_absent_file(self):
        from common.database_sync_receipts import verify_versions

        self.prepare_page()
        baseline = database_checkout._path(self.workspace, self.page)
        previous = file_stamp(baseline.lstat())
        self.sync(pages=[self.page_version("v2")])
        stamp = file_stamp(baseline.lstat())
        content = baseline.read_bytes()
        self.assertNotEqual(previous, stamp)
        self.sync()
        self.assertFalse(baseline.exists())
        entry = {"path": str(baseline), "sourceHash": None, "before": stamp}
        self.assertEqual([str(baseline)], verify_versions(self.workspace, [entry], {}))
        for invalid in (previous, None):
            self.assertEqual([], verify_versions(self.workspace, [{**entry, "before": invalid}], {}))
        baseline.write_bytes(content)
        self.assertEqual([], verify_versions(self.workspace, [entry], {}))

    def test_checkout_files_scope_removal_keeps_unregistered_files(self):
        raw = self.prepare_page()
        other = raw.parent / "scripts" / "notes.js"
        other.write_bytes(b"keep")
        self.sync()
        self.assertFalse(raw.exists())
        self.assertEqual(b"keep", other.read_bytes())
        self.assertEqual([], self.changes())

    def test_checkout_files_scope_removal_preserves_edit_during_projection_cleanup(self):
        raw = self.prepare_page()
        script = raw.parent / "scripts" / "compScript.vm"
        draft = self.page_version("late edit")["source_content"].encode()
        update = legacy_source.update_checkout_file

        def save_after_projection(path, content, **kwargs):
            result = update(path, content, **kwargs)
            if path == script and content is None:
                raw.write_bytes(draft)
            return result

        with patch.object(legacy_source, "update_checkout_file", side_effect=save_after_projection):
            with self.assertRaisesRegex(ValueError, "本地源码已变化"):
                self.sync()
        self.assertEqual(draft, raw.read_bytes())
        self.assertEqual(b"return 1;", script.read_bytes())
        self.assertEqual("v1", database_checkout.read(self.workspace, self.page).version)
        self.assertEqual(1, len(self.changes()))

    def test_checkout_files_move_preserves_edit_at_old_path(self):
        raw = self.prepare_page()
        draft = self.page_version("late edit")["source_content"].encode()
        write = legacy_source.write_source

        def save_after_move(*args, **kwargs):
            result = write(*args, **kwargs)
            raw.write_bytes(draft)
            return result

        moved = dict(self.page_version("v2"), source_name="Moved page")
        with patch.object(legacy_source, "write_source", side_effect=save_after_move):
            with self.assertRaisesRegex(ValueError, "本地源码已变化"):
                self.sync(pages=[moved])
        self.assertEqual(draft, raw.read_bytes())
        self.assertEqual([raw], list(self.workspace["checkoutPath"].rglob("raw.json")))
        self.assertEqual("v1", database_checkout.read(self.workspace, self.page).version)

    def test_checkout_files_recovery_keeps_later_edits_and_backup(self):
        from common import source_store
        raw = self.prepare_page()
        old = raw.read_bytes()
        with self.assertRaisesRegex(ValueError, "新的本地修改"):
            with source_store.source_transaction(self.conn, self.workspace):
                source_store.update_checkout_file(raw, b"pending")
                raw.write_bytes(b"edited")
                raise RuntimeError("cancel")
        self.assertEqual(b"edited", raw.read_bytes())
        backup, = (self.workspace["indexPath"].parent / "source-transactions").glob("*/backup-*")
        self.assertEqual(old, backup.read_bytes())

    @unittest.skipUnless(os.name == "nt", "requires real Win32 sharing semantics")
    def test_windows_lock_exclusive_unchanged_script_with_receipt(self):
        raw = self.prepare_page()
        script = raw.parent / "scripts" / "compScript.vm"
        with windows_handle(script, share=0):
            self.sync(pages=[self.page_version("v2")])
        self.assertEqual(b"return 1;", script.read_bytes())
        self.assertEqual("v2", json.loads(raw.read_bytes())["title"])

    @unittest.skipUnless(os.name == "nt", "requires real Win32 sharing semantics")
    def test_windows_lock_unrelated_handle_denies_directory_move_but_sync_succeeds(self):
        raw = self.prepare_page()
        script = raw.parent / "scripts" / "compScript.vm"
        before = file_stamp(script.stat())
        with windows_handle(script, share=3):
            with self.assertRaises(PermissionError) as denied:
                os.replace(raw.parent, raw.parent.with_name("old-backup"))
            self.assertIn(denied.exception.winerror, (5, 32))
            self.sync(pages=[self.page_version("v2")])
        self.assertEqual(before, file_stamp(script.stat()))
        self.assertEqual("v2", json.loads(raw.read_bytes())["title"])

    @unittest.skipUnless(os.name == "nt", "requires real Win32 sharing semantics")
    def test_windows_lock_temporary_raw_releases_after_old_retry_budget(self):
        raw = self.prepare_page()
        with windows_handle(raw, share=3) as child:
            start = time.monotonic()
            timer = threading.Timer(1.1, child.stdin.close)
            timer.start()
            try:
                self.sync(pages=[self.page_version("v2")])
            finally:
                timer.cancel()
                timer.join()
            self.assertGreaterEqual(time.monotonic() - start, 1.0)
        self.assertEqual("v2", json.loads(raw.read_bytes())["title"])

    @unittest.skipUnless(os.name == "nt", "requires real Win32 sharing semantics")
    def test_windows_lock_persistent_raw_keeps_old_content(self):
        raw = self.prepare_page()
        old = raw.read_bytes()
        with windows_handle(raw, share=3) as child:
            with self.assertRaisesRegex(PermissionError, "更新本地源码文件失败") as failure:
                self.sync(pages=[self.page_version("v2")])
            self.assertIn(str(raw), str(failure.exception))
            self.assertIn("已重试 6 次", str(failure.exception))
            self.assertIn(f"PID {child.pid}", str(failure.exception))
            self.assertEqual(old, raw.read_bytes())
        self.assertEqual("v1", database_checkout.read(self.workspace, self.page).version)
        self.sync(pages=[self.page_version("v2")])
        self.assertEqual("v2", json.loads(raw.read_bytes())["title"])

    @unittest.skipUnless(os.name == "nt", "requires real Win32 sharing semantics")
    def test_windows_lock_exclusive_read_preserves_draft(self):
        raw = self.prepare_page()
        draft = b'{"pageId":"PG","pageType":1,"title":"local"}'
        raw.write_bytes(draft)
        with windows_handle(raw, share=0):
            with self.assertRaisesRegex(PermissionError, "读取本地源码失败"):
                self.sync(pages=[self.page_version("v2")])
        self.assertEqual(draft, raw.read_bytes())
        self.assertEqual(1, len(self.changes()))

    @unittest.skipUnless(os.name == "nt", "requires real Win32 sharing semantics")
    def test_windows_lock_later_script_rolls_back_raw_and_index(self):
        raw = self.prepare_page()
        old = raw.read_bytes()
        script = raw.parent / "scripts" / "compScript.vm"
        with windows_handle(script, share=3):
            with self.assertRaisesRegex(PermissionError, "compScript.vm"):
                self.sync(pages=[self.page_version("v2", compScript="return 2;")])
        self.assertEqual(old, raw.read_bytes())
        self.assertEqual(b"return 1;", script.read_bytes())
        self.assertEqual("v1", database_checkout.read(self.workspace, self.page).version)
        self.assertEqual("v1", self.conn.execute("SELECT version_mac FROM gusen_source_record").fetchone()[0])

    def test_checkout_files_discard_rechecks_draft_after_confirmation(self):
        raw = self.prepare_page()
        identity = self.identity("page")
        raw.write_text(self.page_version("draft")["source_content"], encoding="utf-8")
        self.sync()
        change, = self.changes()
        request = {**identity, "sourceHash": change["sourceHash"]}
        cleanup = legacy_source.remove_source_path
        later = self.page_version("saved after confirmation")["source_content"].encode()

        def save_before_cleanup(*args, **kwargs):
            raw.write_bytes(later)
            return cleanup(*args, **kwargs)

        with patch.object(legacy_source, "remove_source_path", side_effect=save_before_cleanup):
            with self.assertRaisesRegex(ValueError, "本地源码已变化"):
                database_workcopy_edit.run(self.workspace, self.config, "excluded-discard", request)
        self.assertEqual(later, raw.read_bytes())
        self.assertEqual("v1", database_checkout.read(self.workspace, self.page).version)
        self.assertTrue(self.changes()[0]["outOfScope"])

    def test_excluded_page_review_export_and_transactional_discard(self):
        original = '{"pageId":"PG","pageType":1}'
        self.sync(pages=[{**self.page, "source_content": original, "version_mac": "v1"}])
        identity = self.identity("page")
        path = self.workspace["checkoutPath"] / identity["sourcePath"]
        local = b'{"pageId":"PG","pageType":1,"name":"draft"}'
        path.write_bytes(local)
        self.sync()
        change, = self.changes()
        self.assertTrue(change["outOfScope"])
        self.assertFalse(change["needsReview"] or change["needsMerge"])
        request = {**identity, "sourceHash": change["sourceHash"]}
        self.assertEqual(original, self.local("excluded-read", request)["baseContent"])
        exported = self.local("excluded-read", request, export=True)
        self.assertEqual(local, base64.b64decode(exported["bytes"]))
        with self.assertRaisesRegex(ValueError, "已移出"):
            database_workcopy_edit.run(self.workspace, self.config, "publish-preview", request)
        with self.assertRaisesRegex(ValueError, "已变化"):
            database_workcopy_edit.run(self.workspace, self.config, "excluded-discard", {**request, "sourceHash": "old"})
        with patch.object(legacy_source, "_delete_call_index", side_effect=RuntimeError("rollback")):
            with self.assertRaisesRegex(RuntimeError, "rollback"):
                database_workcopy_edit.run(self.workspace, self.config, "excluded-discard", request)
        self.assertEqual(original, self.local("excluded-read", request)["baseContent"])
        self.assertEqual(local, path.read_bytes())
        baseline, = database_checkout.baseline_root(self.workspace).glob("*.zlib")
        baseline.unlink()
        self.assertIsNone(self.local("excluded-read", request)["baseContent"])
        self.assertEqual("DISCARDED", self.local("excluded-discard", request)["state"])
        self.assertFalse(path.exists())
        self.assertEqual([], self.changes())
        self.assertEqual([], self.tool("legacy-source", key=self.key, args=["catalog", "--type", "page"])["items"])

    def test_incremental_procedure_deletion_keeps_unchanged_sibling_and_local_edits(self):
        row = dict(self.procedure, source_content="original();", version_mac="v1")
        sibling = dict(row, fun_id="sibling")
        self.sync(procedures=[row, sibling])
        paths = {r["funId"]: self.workspace["checkoutPath"] / r["sourcePath"]
                 for r in self.tool("legacy-source", key=self.key, args=["catalog", "--type", "procedure"])["items"]}
        with patch.object(legacy_source, "_delete_call_index", side_effect=RuntimeError("rollback")):
            with self.assertRaisesRegex(RuntimeError, "rollback"):
                self.sync(inventory=[sibling])
        self.assertTrue(paths["sample"].is_file())
        self.assertIsNotNone(database_checkout.read(self.workspace, row))
        self.assertEqual(1, self.sync(inventory=[sibling])["deleted"])
        self.assertIsNone(database_checkout.read(self.workspace, row))
        self.assertFalse(paths["sample"].exists())
        self.assertTrue(paths["sibling"].is_file())
        self.identity("procedure")
        paths["sibling"].write_bytes(b"local();")
        self.assertEqual(0, self.sync()["deleted"])
        self.assertEqual(b"local();", paths["sibling"].read_bytes())
        self.assertTrue(self.changes()[0]["outOfScope"])

    def test_restored_procedure_scope_prevents_stale_cleanup(self):
        row = {**self.procedure, "source_content": "original();", "version_mac": "v1"}
        self.sync(procedures=[row])
        identity = self.identity("procedure")
        path = self.workspace["checkoutPath"] / identity["sourcePath"]
        path.write_bytes(b"local();")
        self.scope["data_source_ids"] = ["OTHER"]
        self.sync()
        change, = self.changes()
        self.assertTrue(change["outOfScope"])
        request = {**identity, "sourceHash": change["sourceHash"]}
        self.assertEqual("original();", self.local("excluded-read", request)["baseContent"])
        self.scope["data_source_ids"] = ["DS"]
        self.sync(procedures=[row])
        self.assertFalse(self.changes()[0].get("outOfScope"))
        with self.assertRaisesRegex(ValueError, "移出范围"):
            database_workcopy_edit.run(self.workspace, self.config, "excluded-discard", request)
        self.assertEqual(b"local();", path.read_bytes())

    def test_source_tree_catalog_reads_only_direct_children_of_the_requested_branch(self):
        pages = [
            {**self.page, "source_id": key, "source_name": key, "page_type": page_type,
             "mk_name": module, "source_content": json.dumps({"pageId": key, "pageType": page_type}),
             "version_mac": "v1"}
            for key, module, page_type in (("PG1", "A", 1), ("PG2", "A", 0), ("PG3", "B", 1))
        ]
        self.sync(pages=pages)
        complete = self.tool("legacy-source", key=self.key, args=["catalog", "--type", "page"])["items"]
        root = self.tool("legacy-source", key=self.key, args=["catalog"])
        self.assertTrue(root["branchCatalog"])

        def branch(groups, cursor=0):
            return self.tool("legacy-source", key=self.key, args=[
                "catalog", "--type", "page", "--folders", json.dumps(groups), "--limit", "1", "--after", str(cursor),
            ])

        parent = next(row["groups"] for row in complete if row["sourceId"] == "PG1")
        with patch.object(legacy_source_read, "_source_metadata", wraps=legacy_source_read._source_metadata) as metadata:
            self.assertEqual([{"group": parent[0], "scopeCode": "SYS"}], branch([])["folders"])
            self.assertIn(parent[1], [folder["group"] for folder in branch(parent[:1])["folders"]])
            metadata.assert_not_called()
        first = branch(parent)
        second = branch(parent, first["next"])
        self.assertEqual([], first["folders"])
        self.assertIsNone(second["next"])
        records = first["items"] + second["items"]
        self.assertEqual({"PG1": "1", "PG2": "0"}, {row["sourceId"]: row["pageType"] for row in records})
        self.assertEqual([row["sourcePath"] for row in complete if row["groups"] == parent],
                         [row["sourcePath"] for row in records])

    def test_mcp_initializes_empty_inherited_page_events_and_reads_back_saved_source(self):
        prefix = "/pageSetup/pageEvents/"
        events = {name: "inherit();" for name in ("onOpenScript", "onShowScript", "onCreateScript")}
        parent = {"onShowScript": "", "onCreateScript": None}
        model = {"pageId": "PG", "pageSetup": {"pageEvents": events, "superPageEvents": parent}}
        self.sync(pages=[{**self.page, "source_content": json.dumps(model), "version_mac": "v1"}])
        identity = {"workspaceKey": self.key, **self.identity("page")}
        path = self.workspace["checkoutPath"] / identity["sourcePath"]
        server = SourceHelperMcpServer(self.home, "fixture")
        server.handle({"jsonrpc": "2.0", "id": 1, "method": "initialize",
                       "params": {"protocolVersion": "2025-06-18"}})
        server.handle({"jsonrpc": "2.0", "method": "notifications/initialized"})

        def call(action, **arguments):
            return server.handle({"jsonrpc": "2.0", "id": 2, "method": "tools/call",
                                  "params": {"name": "database_" + action,
                                             "arguments": {**identity, **arguments}}})["result"]["structuredContent"]

        initial = path.read_bytes()
        unknown = {"pointer": prefix + "onCreateScript", "materializeInheritedEvent": True}
        self.assertFalse(call("read_workcopy", **unknown)["ok"])
        rejected = call("preview_workcopy", **unknown, sourceHash=hashlib.sha256(initial).hexdigest(),
                        expectedProductHash=hashlib.sha256(b"").hexdigest(), content="projectEvent();")
        self.assertFalse(rejected["ok"])
        self.assertIn("不能安全展开", rejected["error"]["message"])
        self.assertEqual(initial, path.read_bytes())

        for event in ("onOpenScript", "onShowScript"):
            with self.subTest(event=event):
                locator = {"pointer": prefix + event}
                args = {**locator, "materializeInheritedEvent": True}
                original = path.read_bytes()
                opened = call("read_workcopy", **args)["data"]
                self.assertEqual(("inherit();", "", ""),
                                 (opened["projectContent"], opened["productContent"], opened["content"]))
                candidate = {**args, "sourceHash": opened["sourceHash"],
                             "expectedProductHash": opened["productHash"], "content": "projectEvent();"}
                stale = call("preview_workcopy", **{**candidate, "expectedProductHash": "0" * 64})
                self.assertFalse(stale["ok"])
                self.assertIn("产品来源校验失败", stale["error"]["message"])
                preview = call("preview_workcopy", **candidate)["data"]
                self.assertEqual(original, path.read_bytes())
                saved = call("save_workcopy", **candidate, candidateSourceHash=preview["candidateSourceHash"])["data"]
                reread = call("read_workcopy", **locator)["data"]
                self.assertTrue(saved["matchesAfter"])
                self.assertEqual(preview["candidateSourceHash"], saved["sourceHash"])
                self.assertEqual(("projectEvent();", saved["sourceHash"]), (reread["content"], reread["sourceHash"]))
        setup = json.loads(path.read_bytes())["pageSetup"]
        self.assertEqual(parent, setup["superPageEvents"])
        self.assertEqual("inherit();", setup["pageEvents"]["onCreateScript"])

    def configure_source_sync(self):
        document = config_store.read(self.home)
        document["datasource"]["datasource"]["fixture"] = {"type": "mysql"}
        document["workspaces"][self.key].update(self.layer_config, systems={"include": {"mappings": {"fixture": "SYS"}}})
        document["sync"]["lookback_minutes"] = 10
        config_store.write(self.home, document)

    def record_page_readback(self, submitted, actual, paths):
        row, = self.conn.execute("SELECT * FROM gusen_source_record WHERE source_table='page'").fetchall()
        operation_id = "a" * 64
        key = hashlib.sha256(f"{self.key}\n{operation_id}".encode()).hexdigest()
        journal = self.workspace["spaceRoot"] / "nexus" / "bridge" / "database-publication"
        journal.mkdir(parents=True, exist_ok=True)
        version = row["version_mac"]
        record = {
            "workspaceKey": self.key, "operationId": operation_id,
            "databaseIdentity": {**source_identity(self.workspace, row), "workspaceBinding": self.workspace["workspaceBinding"]},
            "state": "SAVED_WITH_DIFFERENCES", "platformVersion": version, "submittedContent": submitted,
            "pageDifferences": {"total": len(paths), "changes": [{"pointer": path, "kind": "modified"} for path in paths]},
        }
        for suffix, evidence in (
            ("verified", record),
            ("evidence", {"version": version, "content": actual, "contentHash": hashlib.sha256(actual.encode()).hexdigest()}),
            ("accepted", {"version": version}),
        ):
            (journal / f"{key}.json.{suffix}").write_text(json.dumps(evidence), encoding="utf-8")
        return operation_id

    def test_checkout_does_not_duplicate_repeated_procedure_statements(self):
        self.sync(procedures=[dict(self.procedure, source_content="a();\na();\na();\n\n", version_mac="1")])
        path = self.workspace["checkoutPath"] / self.identity("procedure")["sourcePath"]
        path.write_bytes(b"local();\na();\na();\n\n")
        self.sync(procedures=[dict(self.procedure, source_content="a();\nremote();\na();\n\n", version_mac="2")])
        self.assertFalse(self.changes()[0]["needsMerge"])
        self.assertEqual(path.read_text(encoding="utf-8").rstrip("\n"), "local();\nremote();\na();")

    def test_checkout_keeps_conflict_for_overlapping_insertions_next_to_repeated_lines(self):
        self.sync(procedures=[dict(self.procedure, source_content="a();\nend();\n", version_mac="1")])
        path = self.workspace["checkoutPath"] / self.identity("procedure")["sourcePath"]
        local = b"a();\nb();\nend();\n"
        path.write_bytes(local)
        self.sync(procedures=[dict(self.procedure, source_content="a();\na();\nb();\nend();\n", version_mac="2")])
        self.assertTrue(self.changes()[0]["needsMerge"])
        self.assertEqual(path.read_bytes(), local)

    def test_first_sync_ignores_legacy_layout_then_merges_or_retains_overlapping_edits(self):
        root = self.workspace["root"]
        old = root / "source/workcopy" / "draft.vm"
        old.parent.mkdir(parents=True)
        old.write_text("archive", encoding="utf-8")
        (self.workspace["contextDir"] / "index.db").write_bytes(b"old layout")
        row = {**self.procedure, "source_content": "one();\ntwo();\nthree();\n", "version_mac": "v1"}
        self.assertEqual("1970-01-01 00:00:00", self.sync(procedures=[row])["sync_from"])
        identity = self.identity("procedure")
        path = root / "checkout" / identity["sourcePath"]
        self.assertTrue(path.is_file())
        self.assertEqual("archive", old.read_text(encoding="utf-8"))
        self.assertEqual([], self.changes())

        path.write_text("local();\ntwo();\nthree();\n", encoding="utf-8")
        before = self.tool("source-direct-edit", key=self.key, args=["snapshot"], payload={})["changes"][str(path)]
        self.sync(procedures=[{**row, "source_content": "one();\ntwo();\nremote();\n", "version_mac": "v2"}])
        self.assertEqual("local();\ntwo();\nremote();\n", path.read_text(encoding="utf-8"))
        self.assertFalse(self.changes()[0]["needsMerge"])
        receipt = {"path": str(path), "sourceHash": hashlib.sha256(path.read_bytes()).hexdigest(), "before": before}
        for inspected, expected in ((receipt, [str(path)]), ({**receipt, "before": None}, [])):
            verified = self.tool("source-direct-edit", key=self.key, args=["verify-database-sync"],
                                 payload={"files": [inspected], "controlled": {}})
            self.assertEqual(expected, verified["verified"])

        self.sync(procedures=[{**row, "source_content": "conflict();\ntwo();\nremote();\n", "version_mac": "v3"}])
        self.assertTrue(self.changes()[0]["needsMerge"])
        preview = self.local("merge-preview", identity, resolution="auto")
        self.assertEqual("CONFLICT", preview["state"])
        revert = self.local("revert-preview", identity)
        self.local("revert-confirm", identity, reviewId=revert["reviewId"])
        self.assertEqual("conflict();\ntwo();\nremote();\n", path.read_text(encoding="utf-8"))
        self.assertEqual([], self.changes())

    def test_sync_preserves_the_local_page_when_component_ids_collide(self):
        base = {"pageId": "PG", "pageType": 1, "views": {"rows": []}}
        row = {**self.page, "source_content": json.dumps(base), "version_mac": "v1"}
        self.sync(pages=[row])
        identity = self.identity("page")
        path = self.workspace["checkoutPath"] / identity["sourcePath"]

        def source(guid):
            return json.dumps({**base, "views": {"rows": [
                {"guid": f"row-{guid}", "component": {"id": "detail", "guid": guid, "type": "table-item"}},
            ]}})

        local, upstream = source("local"), source("upstream")
        path.write_text(local, encoding="utf-8")
        self.sync(pages=[{**row, "source_content": upstream, "version_mac": "v2"}])
        self.assertEqual(local, path.read_text(encoding="utf-8"))
        self.assertTrue(self.changes()[0]["needsMerge"])
        result = self.local("merge-preview", identity, resolution="auto")
        self.assertEqual("CONFLICT", result["state"])
        self.assertEqual([{"kind": "component_id", "componentId": "detail",
                           "path": "/views/rows/0/component/id", "otherPath": "/views/rows/1/component/id"}],
                         result["conflicts"])

    def test_publish_rechecks_component_ids_even_with_an_existing_review(self):
        base = {"pageId": "PG", "pageType": 1, "views": {"rows": []}}
        self.sync(pages=[{**self.page, "source_content": json.dumps(base), "version_mac": "v1"}])
        identity = self.identity("page")
        path = self.workspace["checkoutPath"] / identity["sourcePath"]
        draft = json.dumps({**base, "views": {"rows": [
            {"guid": f"row-{guid}", "component": {"id": "detail", "guid": guid}}
            for guid in ("local", "upstream")
        ]}})
        path.write_text(draft, encoding="utf-8")
        location = r'控件 ID 重复.*"detail".*/views/rows/0/component/id.*/views/rows/1/component/id'
        with self.assertRaisesRegex(ValueError, location):
            self.local("publish-preview", identity, compareMirror=True)
        with patch.object(database_workcopy_edit, "component_id_conflicts", return_value=[]):
            old_review = self.local("publish-preview", identity, compareMirror=True)
        with self.assertRaisesRegex(ValueError, location):
            self.local("publish-confirm", identity, compareMirror=True, sourceHash=old_review["sourceHash"],
                       reviewId=old_review["reviewId"])
        self.assertEqual(draft, path.read_text(encoding="utf-8"))

    def test_sync_closes_source_before_indexing_and_keeps_the_read_started_watermark(self):
        self.configure_source_sync()
        page = {**self.page, "source_content": json.dumps({"pageId": "PG", "pageType": 1}), "version_mac": "v1"}
        procedure = {**self.procedure, "source_content": "#return(1)", "version_mac": "v1"}
        session = MagicMock()
        cursor = session.__enter__.return_value.cursor.return_value.__enter__.return_value
        cursor.fetchall.side_effect = [[page], [procedure], [page], [procedure]]
        started = "2026-12-05T01:00:00+00:00"
        watermark_sql = "SELECT state_value FROM gusen_sync_state WHERE state_key='last_success_time'"
        upsert_source = legacy_source.upsert_source

        def write_and_index(*args, **kwargs):
            session.__exit__.assert_called_once_with(None, None, None)
            self.assertEqual(4, cursor.execute.call_count)
            clock.return_value = "2026-12-05T01:30:00+00:00"
            return upsert_source(*args, **kwargs)

        with (patch.object(legacy_source, "db_connect", return_value=session),
              patch.object(legacy_source, "resolve_system_scope", return_value=self.scope),
              patch.object(legacy_source, "load_model_paths", return_value={}),
              patch.object(legacy_source, "_now", return_value=started) as clock,
              patch.object(legacy_source, "upsert_source", side_effect=write_and_index) as upsert):
            self.tool("sync-source", key=self.key, json_output=False)
            self.assertEqual(2, upsert.call_count)
            self.assertEqual(started, self.conn.execute(watermark_sql).fetchone()[0])
            page_path = self.workspace["checkoutPath"] / self.identity("page")["sourcePath"]
            original = page_path.read_bytes()

            cursor.reset_mock()
            upsert.reset_mock()
            cursor.fetchall.side_effect = [[{**page, "version_mac": "v2"}], [], [page], ConnectionError("inventory connection lost")]
            with self.assertRaisesRegex(ConnectionError, "inventory connection lost"):
                self.tool("sync-source", key=self.key, json_output=False)
            self.assertEqual(("2026-12-05 00:50:00", "2026-12-05 00:50:00"), cursor.execute.call_args_list[0].args[1][:2])
            upsert.assert_not_called()
            self.assertEqual(original, page_path.read_bytes())
            self.assertEqual("v1", self.conn.execute("SELECT version_mac FROM gusen_source_record WHERE source_id='PG'").fetchone()[0])
            self.assertEqual(started, self.conn.execute(watermark_sql).fetchone()[0])

    def test_node_refresh_closes_source_before_writing_and_indexing(self):
        self.configure_source_sync()
        procedure = {**self.procedure, "source_content": "#return(1)", "version_mac": "v1"}
        self.sync(procedures=[procedure])
        identity = self.identity("procedure")
        session = MagicMock()
        cursor = session.__enter__.return_value.cursor.return_value.__enter__.return_value
        cursor.fetchall.return_value = [{**procedure, "source_content": "#return(2)", "version_mac": "v2"}]
        upsert_source = legacy_source.upsert_source

        def write_and_index(*args, **kwargs):
            session.__exit__.assert_called_once_with(None, None, None)
            return upsert_source(*args, **kwargs)

        with (patch.object(legacy_source, "db_connect", return_value=session),
              patch.object(legacy_source, "resolve_system_scope", return_value=self.scope),
              patch.object(legacy_source, "upsert_source", side_effect=write_and_index)):
            result = self.tool("legacy-source", key=self.key, args=["sync-node"],
                               payload={"sourceType": "procedure", "recordId": identity["recordId"]})
        self.assertEqual((1, 1), (result["matched"], result["changed"]))
        self.assertEqual("#return(2)", (self.workspace["checkoutPath"] / identity["sourcePath"]).read_text(encoding="utf-8"))

    def test_mcp_database_identity_and_local_save_guide(self):
        self.sync(pages=[{**self.page, "version_mac": "v1", "source_content": json.dumps({
            "pageId": "PG", "pageType": 1, "compScript": "#return('before')",
        })}], procedures=[{**self.procedure, "version_mac": "v1",
                            "source_content": "#return('fixture-marker')"}])
        server = SourceHelperMcpServer(self.home, "fixture", enable_platform_tools=True)
        server.handle({"jsonrpc": "2.0", "id": 1, "method": "initialize", "params": {"protocolVersion": "2025-06-18"}})
        server.handle({"jsonrpc": "2.0", "method": "notifications/initialized"})

        def call(name, **args):
            result = server.handle({"jsonrpc": "2.0", "id": 2, "method": "tools/call",
                                    "params": {"name": name, "arguments": {"workspaceKey": self.key, **args}}})
            return result["result"]["structuredContent"]

        capabilities = call("get_workspace_source_capabilities")["data"]
        self.assertEqual("database", capabilities["sourceMode"])
        self.assertIn("procedureReview", capabilities["procedureGuide"])
        self.assertFalse(capabilities["platformTools"])
        self.assertIn("当前项目 → 上传源码", capabilities["platformUploadGuidance"])
        rejected = call("source_search", action="list_sources")
        self.assertEqual("SOURCE_MODE_MISMATCH", rejected["error"]["code"])
        self.assertIn("当前项目 → 上传源码", rejected["error"]["message"])
        fact, = call("database_find_sources", keyword="fixture-marker")["data"]["items"]
        procedure_identity = self.identity("procedure")
        self.assertEqual("fact", fact["kind"])
        self.assertEqual(procedure_identity, {key: fact["identity"][key] for key in procedure_identity})
        for category, source_id in (("page", "PG"), ("procedure", "PROC")):
            with self.subTest(category=category):
                identity = self.identity(category)
                hit, = call("database_find_sources", keyword=source_id)["data"]["items"]
                context = call("source_read", action="get_source_context", args={"sourceId": source_id})["data"]["source"]
                raw = call("source_read", action="read_source", args={"recordId": identity["recordId"]})["data"]
                original = call("database_read_workcopy", recordId=identity["recordId"], sourceId=source_id)["data"]
                if category == "procedure":
                    exact = {"dataSourceId": "DS", "procedure": "PROC", "funId": "sample"}
                    for package in ("PROC", "fixture.proc"):
                        result = call("source_read", action="read_procedure", args={**exact, "procedure": package})
                        self.assertEqual(original, result["data"])
                    for invalid in ({"dataSourceId": "other"}, {"procedure": "PG"}, {"funId": "missing"},
                                    {"recordId": identity["recordId"]}, {"sourcePath": identity["sourcePath"]}):
                        self.assertFalse(call("source_read", action="read_procedure", args={**exact, **invalid})["ok"])
                    self.assertEqual(original["procedureReview"], {
                        "dataSourceId": "DS", "funId": "sample", "matchesBaseline": True,
                        "conflict": False, "inheritance": "INACTIVE",
                        "indexedCalls": {"incoming": False, "outgoing": False, "dynamic": False},
                    })
                    sliced = call("database_read_workcopy", **identity, offset=1, maxChars=3)["data"]
                    self.assertNotIn("procedureReview", sliced)
                    self.assertFalse(sliced["complete"])
                else:
                    self.assertNotIn("procedureReview", original)
                for result in (hit["identity"], context, raw, original):
                    self.assertEqual(identity, {key: result[key] for key in identity})
                self.assertEqual(self.workspace["checkoutPath"] / identity["sourcePath"],
                                 Path(original["workcopyPath"]))
                wrong = {**identity, "sourcePath": identity["sourcePath"].replace("/", "\\")}
                self.assertFalse(call("database_read_workcopy", **wrong)["ok"])
                self.assertFalse(call("database_read_workcopy", recordId=identity["recordId"], sourceId="other")["ok"])
                candidate = {**identity, "sourceHash": original["sourceHash"],
                             "content": (json.dumps({**json.loads(original["content"]), "label": "edited"})
                                         if category == "page" else "#return('edited')")}
                preview = call("database_preview_workcopy", **candidate)["data"]
                self.assertNotIn("procedureReview", preview)
                self.assertFalse(call("database_save_workcopy", **{**candidate, **wrong},
                                      candidateSourceHash=preview["candidateSourceHash"])["ok"])
                saved = call("database_save_workcopy", **candidate, candidateSourceHash=preview["candidateSourceHash"])["data"]
                self.assertTrue(saved["matchesAfter"])
                self.assertTrue(saved["changed"])
                self.assertIn("当前项目 → 上传源码", saved["nextStep"])
                self.assertNotIn("procedureReview", saved)
                readback = call("database_read_workcopy", **identity)["data"]
                self.assertEqual(saved["sourceHash"], readback["sourceHash"])
                if category == "procedure":
                    self.assertFalse(readback["procedureReview"]["matchesBaseline"])
                    self.assertEqual(original["procedureReview"]["indexedCalls"], readback["procedureReview"]["indexedCalls"])

    def test_checkout_review_reports_local_edges_and_never_treats_unknown_as_empty(self):
        content = "$vs.proc.invoke('fixture.proc','sample');\n$vs.proc.invoke($target,'run');"
        self.sync(procedures=[{**self.procedure, "source_content": content, "version_mac": "v1"}])
        identity = self.identity("procedure")
        path = self.workspace["checkoutPath"] / identity["sourcePath"]

        def review():
            return database_workcopy_edit.run(self.workspace, self.config, "edit-read", identity,
                                              include_procedure_review=True)["procedureReview"]

        self.assertNotIn("procedureReview", self.local("edit-read", identity))
        context = legacy_source.query_source_context(self.conn, self.workspace["scopeId"], "PROC", "sample")
        self.assertTrue(all(context[key] for key in ("outgoing", "incoming", "dynamic")))
        self.assertEqual(review()["indexedCalls"], {"incoming": True, "outgoing": True, "dynamic": True})
        path.write_text("#return('unsynchronized')", encoding="utf-8")
        stale = review()
        self.assertFalse(stale["matchesBaseline"])
        self.assertIsNone(stale["indexedCalls"])
        path.write_text(content, encoding="utf-8")
        self.conn.execute("DELETE FROM source_body_content WHERE source_record_id=?", (identity["recordId"],))
        self.conn.commit()
        self.assertIsNone(review()["indexedCalls"])

    def test_first_page_upload_requires_a_synchronized_body_separate_from_the_local_edit(self):
        model = {"pageId": "PG", "pageType": 1, "label": "original"}
        self.sync(pages=[{**self.page, "source_content": json.dumps(model), "version_mac": None}])
        identity = self.identity("page")
        original = self.local("edit-read", identity)
        saved = self.local("edit-save", identity, sourceHash=original["sourceHash"],
                           content=json.dumps({**model, "label": "local"}))
        request = {**identity, "compareMirror": True}
        reviewed = self.local("publish-preview", identity, compareMirror=True)
        self.assertEqual("", reviewed["databaseBaseVersion"])
        self.assertEqual(saved["sourceHash"], reviewed["sourceHash"])
        self.assertEqual(model, json.loads(reviewed["baseContent"]))

        row, = self.conn.execute("SELECT * FROM gusen_source_record WHERE source_table='page'").fetchall()
        baseline = database_checkout._path(self.workspace, row)
        baseline.unlink()
        with self.assertRaisesRegex(ValueError, "缺少与索引版本一致的 DATABASE 基线"):
            database_workcopy_edit.run(self.workspace, self.config, "publish-preview", request)
        target = self.workspace["checkoutPath"] / identity["sourcePath"]
        self.assertEqual(saved["sourceHash"], hashlib.sha256(target.read_bytes()).hexdigest())
        target.rename(target.with_name("draft.json"))
        with self.assertRaisesRegex(ValueError, "checkout 文件缺失"):
            database_workcopy_edit.run(self.workspace, self.config, "publish-preview", request)

    def test_changed_page_readback_accepts_actual_source_and_keeps_edits_since_review(self):
        base = json.dumps({"pageId": "PG", "pageType": 1, "first": 0, "second": 0, "third": 0})
        row = {**self.page, "source_content": base, "version_mac": "v1"}
        self.sync(pages=[row])
        identity = self.identity("page")
        original = self.local("edit-read", identity)
        submitted = json.dumps({**json.loads(base), "first": 1, "second": 2})
        self.local("edit-save", identity, sourceHash=original["sourceHash"], content=submitted)
        candidate = self.local("publish-preview", identity, compareMirror=True)
        self.local("edit-save", identity, sourceHash=candidate["sourceHash"],
                   content=json.dumps({**json.loads(submitted), "third": 3}))
        actual = json.dumps({**json.loads(base), "first": 1})
        upstream = {**row, "source_content": actual, "version_mac": "v2"}
        cursor = Mock()
        cursor.fetchall.return_value = [upstream]
        remote = Mock()
        remote.cursor.return_value = nullcontext(cursor)
        with (patch.object(legacy_source, "db_connect", return_value=nullcontext(remote)),
              patch.object(legacy_source, "resolve_system_scope", return_value=self.scope),
              patch.object(legacy_source, "load_model_paths", return_value={})):
            for _ in range(2):
                result = sync_verified_source(
                    self.workspace, self.config, candidate["databaseIdentity"], base_version="v1",
                    database_version="v2", content=actual, readback_datasource=("fixture", {}),
                    reviewed_content=candidate["content"], submitted_content=submitted, operation_id="original-operation",
                )
                self.assertEqual({"verified": True, "workcopyState": "EDITED"}, result)
        self.sync(pages=[upstream])
        current = self.local("edit-comparison", identity, publicationDiff=True, pageSnapshots=True)
        self.assertEqual(json.loads(actual), json.loads(current["baseContent"]))
        self.assertEqual({**json.loads(actual), "third": 3}, json.loads(current["content"]))
        self.assertFalse(self.changes()[0]["needsMerge"])

        native_readback = json.dumps({"isProduct": 0, "pageAliasId": "fixture.page", **json.loads(actual)})
        # Historical receipt summaries may omit a valid path beyond their row limit.
        operation = self.record_page_readback(submitted, native_readback, ["/first"])
        with self.assertRaisesRegex(ValueError, "所选路径不属于该次已核验的上传差异"):
            database_workcopy_edit.run(self.workspace, self.config, "reapply-preview",
                                       {**identity, "operationId": operation, "paths": ["/first"]})
        selected = {"operationId": operation, "paths": ["/second"]}
        review = self.local("reapply-preview", identity, **selected)
        self.assertEqual("READY", review["state"])
        self.assertEqual({**json.loads(submitted), "third": 3}, json.loads(review["content"]))
        self.assertEqual("APPLIED", self.local("reapply-confirm", identity, **selected, reviewId=review["reviewId"])["state"])
        changed = self.local("edit-comparison", identity, publicationDiff=True, pageSnapshots=True)
        self.assertEqual(json.loads(actual), json.loads(changed["baseContent"]))
        self.assertEqual({**json.loads(submitted), "third": 3}, json.loads(changed["content"]))
        upload = self.local("publish-preview", identity, compareMirror=True)
        self.assertEqual(json.loads(changed["content"]), json.loads(upload["content"]))
        self.assertEqual("CLEAN", self.local("reapply-preview", identity, **selected)["state"])

    def test_adopt_page_mirror_accepts_hydrated_project_flag_only(self):
        base = {"pageId": "PG", "pageType": 1, "title": "Before"}
        self.sync(pages=[{**self.page, "source_content": json.dumps(base), "version_mac": "v1"}])
        identity = self.identity("page")
        path = self.workspace["checkoutPath"] / identity["sourcePath"]
        draft = {**base, "title": "Local", "isProduct": 0}
        path.write_text(json.dumps(draft), encoding="utf-8")
        latest = {**base, "title": "Latest"}
        self.sync(pages=[{**self.page, "source_content": json.dumps(latest), "version_mac": "v2"}])
        path.write_text(json.dumps({**draft, "isProduct": 1}), encoding="utf-8")
        with self.assertRaisesRegex(ValueError, "平台身份不一致"):
            database_workcopy_edit.run(self.workspace, self.config, "merge-preview", {**identity, "resolution": "mirror"})
        path.write_text(json.dumps(draft), encoding="utf-8")
        reviewed = self.local("merge-preview", identity, resolution="mirror")
        self.assertEqual("READY", reviewed["state"])
        result = self.local("merge-confirm", identity, resolution="mirror", reviewId=reviewed["reviewId"])
        self.assertEqual("MERGED", result["state"])
        self.assertEqual(latest, json.loads(path.read_text(encoding="utf-8")))
        self.assertEqual([], self.changes())

    def test_direct_edit_replaces_old_search_hits_and_static_calls(self):
        before = "$vs.proc.invoke('old.call','run');"
        self.sync(procedures=[{**self.procedure, "source_content": before, "version_mac": "v1"}])
        workspace = self.workspace
        identity = self.identity("procedure")
        target = workspace["checkoutPath"] / identity["sourcePath"]
        inspect_files = {"files": [{"path": str(target)}]}
        initial, = self.tool("source-direct-edit", key=self.key, args=["inspect"], payload=inspect_files)["files"]
        self.assertEqual(initial["sourceHash"], initial["indexedHash"])
        content = "// new body\n$vs.proc.invoke('new.call','run');"
        target.write_text(content, encoding="utf-8")
        digest = hashlib.sha256(target.read_bytes()).hexdigest()
        edited, = self.tool("source-direct-edit", key=self.key, args=["inspect"], payload=inspect_files)["files"]
        self.assertEqual(digest, edited["sourceHash"])
        self.assertEqual(initial["sourceHash"], edited["indexedHash"])
        files = {"files": [{"path": str(target), "sourceHash": digest}]}
        result, = self.tool("source-direct-edit", key=self.key, args=["refresh"], payload=files)["files"]
        self.assertEqual(digest, result["indexedHash"])
        indexed_bytes = workspace["indexPath"].read_bytes()
        repeated, = self.tool("source-direct-edit", key=self.key, args=["refresh"], payload=files)["files"]
        self.assertEqual(digest, repeated["indexedHash"])
        self.assertEqual(indexed_bytes, workspace["indexPath"].read_bytes())
        self.assertEqual([], legacy_source_read.search(workspace, "old.call")["items"])
        self.assertEqual([], legacy_source_read.callers(workspace, "old.call", "run", locations=True)["callers"])
        hit, = legacy_source_read.search(workspace, "new.call")["items"]
        caller, = legacy_source_read.callers(workspace, "new.call", "run", locations=True)["callers"]
        self.assertEqual((identity["recordId"], 2), (hit["recordId"], hit["line"]))
        self.assertEqual((identity["recordId"], 2), (caller["recordId"], caller["line"]))
        self.assertEqual(before, self.local("edit-comparison", identity)["baseContent"])

    def test_inherited_procedure_requires_explicit_materialization_and_current_product(self):
        row = {**self.procedure, "source_content": "return @inherit();\n", "version_mac": "v1",
               "product_source_content": "#return('product');"}
        self.sync(procedures=[row])
        identity = self.identity("procedure")
        target = self.workspace["checkoutPath"] / identity["sourcePath"]
        source = self.local("edit-read", identity)
        self.assertEqual(row["source_content"], source["content"])
        self.assertTrue(source["editable"])
        candidate = {**identity, "sourceHash": source["sourceHash"], "content": "edited_body();"}
        with self.assertRaisesRegex(ValueError, "请保留继承标记"):
            database_workcopy_edit.run(self.workspace, self.config, "edit-save", candidate)
        expanded = self.local("edit-read", identity, materializeInheritedProcedure=True)
        project = database_workcopy_edit.run(self.workspace, self.config, "edit-read", identity,
                                             include_procedure_review=True)
        self.assertEqual(project["procedureReview"]["inheritance"], "ACTIVE")
        product = database_workcopy_edit.run(self.workspace, self.config, "edit-read",
                                             {**identity, "procedureSourceView": "product"},
                                             include_procedure_review=True)
        self.assertNotIn("procedureReview", product)
        self.assertEqual(row["product_source_content"] + "\n", expanded["content"])
        self.assertTrue(expanded["controlFlowReviewRequired"])
        candidate.update(materializeInheritedProcedure=True, expectedProductHash=expanded["productHash"])
        with self.assertRaisesRegex(ValueError, "核对项目控制流"):
            database_workcopy_edit.run(self.workspace, self.config, "edit-preview", candidate)
        candidate["controlFlowConfirmed"] = True
        database_workcopy_edit.run(self.workspace, self.config, "edit-save", candidate)
        approval = {**identity, "compareMirror": True}
        review = database_workcopy_edit.run(self.workspace, self.config, "publish-preview", approval)
        self.assertEqual({"mode": "materialize", "productHash": expanded["productHash"]},
                         review["procedureInheritance"])
        self.sync(procedures=[{**row, "product_source_content": "#return('new product');"}])
        with self.assertRaisesRegex(ValueError, "继承标记或基线已变化"):
            database_workcopy_edit.run(self.workspace, self.config, "publish-preview", approval)
        self.assertEqual("edited_body();", target.read_text(encoding="utf-8"))
        revert = self.local("revert-preview", identity)
        self.local("revert-confirm", identity, reviewId=revert["reviewId"])
        self.assertEqual(source["content"], target.read_text(encoding="utf-8"))

    def test_revert_undo_retains_only_verified_materialization_evidence(self):
        row = {**self.procedure, "source_content": "return @inherit();\n", "version_mac": "v1",
               "product_source_content": "#return('product');"}
        self.sync(procedures=[row])
        identity = self.identity("procedure")
        expanded = self.local("edit-read", identity, materializeInheritedProcedure=True)
        body = "edited_body();"
        self.local("edit-save", identity, sourceHash=expanded["sourceHash"], content=body,
                   materializeInheritedProcedure=True, expectedProductHash=expanded["productHash"],
                   controlFlowConfirmed=True)
        review = self.local("publish-preview", identity, compareMirror=True)
        revert = self.local("revert-preview", identity)
        result = self.local("revert-confirm", identity, reviewId=revert["reviewId"])
        args = result["recoveryActions"][1]["args"]
        with self.assertRaisesRegex(ValueError, "核对项目控制流"):
            self.local("workcopy-undo-preview", args)
        preview = self.local("workcopy-undo-preview", args, controlFlowConfirmed=True)
        self.assertEqual(preview["candidate"]["content"], body)
        self.assertEqual(preview["candidate"]["expectedProductHash"], expanded["productHash"])
        self.assertEqual(self.local("edit-read", identity)["content"], row["source_content"])
        database_workcopy_edit.undo_last_workcopy_edit(self.workspace, identity["sourcePath"])
        self.assertEqual(self.local("edit-read", identity)["content"], body)
        self.assertEqual(self.local("publish-preview", identity, compareMirror=True)["procedureInheritance"],
                         review["procedureInheritance"])
        revert = self.local("revert-preview", identity)
        result = self.local("revert-confirm", identity, reviewId=revert["reviewId"])
        self.sync(procedures=[{**row, "product_source_content": "#return('changed');"}])
        with self.assertRaisesRegex(ValueError, "继承依据"):
            self.local("workcopy-undo-preview", result["recoveryActions"][1]["args"], controlFlowConfirmed=True)
        with self.assertRaisesRegex(ValueError, "继承依据"):
            database_workcopy_edit.undo_last_workcopy_edit(self.workspace, identity["sourcePath"])
        self.assertEqual(self.local("edit-read", identity)["content"], row["source_content"])

    def test_workcopy_undo_preview_for_page_rechecks_layout_and_preserves_file(self):
        target = self.prepare_page()
        identity = self.identity("page")
        original = self.local("edit-read", identity)
        draft = json.loads(original["content"])
        draft["title"] = "after"
        changed = self.local("edit-save", identity, sourceHash=original["sourceHash"], content=json.dumps(draft))
        after = target.read_bytes()
        preview = self.local("workcopy-undo-preview", changed["recoveryActions"][1]["args"])
        self.assertEqual(after, target.read_bytes())
        self.assertEqual(preview["candidateSourceHash"], original["sourceHash"])
        self.assertEqual(preview["candidate"]["content"], original["content"])
        self.local("edit-save", preview["candidate"], candidateSourceHash=preview["candidateSourceHash"])
        self.assertEqual(self.local("edit-read", identity)["sourceHash"], original["sourceHash"])

    def test_upgrading_expanded_procedure_baseline_preserves_old_draft_as_conflict(self):
        row = {**self.procedure, "source_content": "@inherit();", "version_mac": "v1",
               "product_source_content": "product_body();"}
        self.sync(procedures=[row])
        identity = self.identity("procedure")
        indexed = self.conn.execute("SELECT * FROM gusen_source_record WHERE record_id=?", (identity["recordId"],)).fetchone()
        target = self.workspace["checkoutPath"] / identity["sourcePath"]
        database_checkout.write(self.workspace, indexed, database_checkout.Baseline("v1", b"product_body();"))
        meta_path = target.parent / "meta.json"
        metadata = json.loads(meta_path.read_text(encoding="utf-8"))
        metadata.pop("procedure_product_hash")
        metadata.update(source_inheritance="MISSING_PRODUCT",
                        source_content_hash=hashlib.sha256(b"product_body();").hexdigest())
        meta_path.write_text(json.dumps(metadata), encoding="utf-8")
        target.write_text("old_local_edit();", encoding="utf-8")
        self.sync(procedures=[row])
        self.assertEqual("old_local_edit();", target.read_text(encoding="utf-8"))
        self.assertTrue(self.changes()[0]["needsMerge"])
        self.assertEqual(b"@inherit();", database_checkout.require(self.workspace, indexed).content)
        state = database_workcopy_edit.run(self.workspace, self.config, "edit-read", identity,
                                           include_procedure_review=True)
        self.assertTrue(state["procedureReview"]["conflict"])
        self.assertFalse(state["procedureReview"]["matchesBaseline"])
        with self.assertRaisesRegex(ValueError, "解决继承过程函数的本地源码冲突"):
            self.local("publish-preview", identity, compareMirror=True)

    def test_reapply_matches_reordered_page_members_and_protects_their_ids(self):
        a, b = {"id": "A", "name": "A saved"}, {"id": "B", "name": "B saved"}
        actual = {"pageId": "PG", "pageType": 1, "buttons": [b, a], "anonymous": [{"name": "old"}]}
        submitted = {**actual, "buttons": [{**a, "name": "A submitted"}, {**b, "name": "B submitted"}],
                     "anonymous": [{"name": "new"}]}
        self.sync(pages=[{**self.page, "source_content": json.dumps(actual), "version_mac": "v1"}])
        identity = self.identity("page")
        target = self.workspace["checkoutPath"] / identity["sourcePath"]
        current = {**actual, "buttons": [{**a, "locked": True}, b]}
        target.write_text(json.dumps(current), encoding="utf-8")
        operation_id = self.record_page_readback(json.dumps(submitted), json.dumps(actual),
                                               ["/buttons/0/name", "/buttons/0/id", "/anonymous/0/name"])
        selected = {"operationId": operation_id, "paths": ["/buttons/0/name"]}
        review = self.local("reapply-preview", identity, **selected)
        expected = [{**a, "locked": True}, {**b, "name": "B submitted"}]
        self.assertEqual(expected, json.loads(review["content"])["buttons"])
        self.local("reapply-confirm", identity, **selected, reviewId=review["reviewId"])
        with self.assertRaisesRegex(ValueError, "身份差异"):
            database_workcopy_edit.run(self.workspace, self.config, "reapply-preview",
                                       {**identity, "operationId": operation_id, "paths": ["/buttons/0/id"]})
        self.assertEqual("CONFLICT", self.local("reapply-preview", identity, operationId=operation_id,
                                                paths=["/anonymous/0/name"])["state"])
        self.assertEqual(expected, json.loads(target.read_text(encoding="utf-8"))["buttons"])

    def test_sync_failure_restores_checkout_and_baseline_together(self):
        row = {**self.procedure, "source_content": "old();", "version_mac": "v1"}
        self.sync(procedures=[row])
        identity = self.identity("procedure")
        path = self.workspace["checkoutPath"] / identity["sourcePath"]
        with patch.object(legacy_source, "_database_index_payload", side_effect=RuntimeError("index failure")):
            with self.assertRaisesRegex(RuntimeError, "index failure"):
                self.sync(procedures=[{**row, "source_content": "updated();", "version_mac": "v2"}])
        indexed, = self.conn.execute("SELECT * FROM gusen_source_record").fetchall()
        self.assertEqual("v1", indexed["version_mac"])
        self.assertEqual(b"old();", path.read_bytes())
        self.assertEqual(b"old();", database_checkout.require(self.workspace, indexed).content)

    def test_sync_receipt_compares_path_and_handle_time_within_each_source(self):
        path = self.home / "sync-source.vm"
        content = b"return 1;"
        path.write_bytes(content)
        observed = path.lstat()
        handle = SimpleNamespace(st_ino=observed.st_ino, st_size=observed.st_size,
                                 st_mtime_ns=observed.st_mtime_ns, st_ctime_ns=observed.st_ctime_ns + 1)
        with patch("common.database_sync_receipts.os.fstat", return_value=handle):
            self.assertEqual(file_version(path), (file_stamp(observed), hashlib.sha256(content).hexdigest(), None))
        changed = SimpleNamespace(**{**vars(handle), "st_ctime_ns": handle.st_ctime_ns + 1})
        with patch("common.database_sync_receipts.os.fstat", side_effect=[handle, changed]):
            with self.assertRaisesRegex(ValueError, "生成同步回执期间发生变化"):
                file_version(path)

    def test_checkout_files_first_sync_recovery_preserves_new_draft_and_unmanaged_file(self):
        from common import source_store

        with (patch.object(legacy_source, "_database_index_payload", side_effect=RuntimeError("index failed")),
              patch.object(source_store, "_restore", side_effect=RuntimeError("interrupted"))):
            with self.assertRaisesRegex(RuntimeError, "interrupted"):
                self.sync(pages=[self.page_version("v1")])
        raw, = self.workspace["checkoutPath"].rglob("raw.json")
        generated = raw.read_bytes()
        draft = self.page_version("later edit")["source_content"].encode()
        raw.write_bytes(draft)
        note = raw.parent / "scripts" / "notes.js"
        note.write_bytes(b"keep")
        with self.assertRaisesRegex(ValueError, "新的本地修改"):
            source_store.recover(self.conn, self.workspace)
        self.assertEqual(draft, raw.read_bytes())
        self.assertEqual(b"keep", note.read_bytes())
        self.assertFalse((raw.parent / "meta.json").exists())
        self.assertFalse((note.parent / "compScript.vm").exists())
        self.assertIsNone(database_checkout.read(self.workspace, self.page))
        self.assertEqual(0, self.conn.execute("SELECT count(*) FROM gusen_source_record").fetchone()[0])
        raw.write_bytes(generated)
        source_store.recover(self.conn, self.workspace)
        self.assertFalse(raw.exists())
        self.assertEqual(b"keep", note.read_bytes())
        self.sync(pages=[self.page_version("v2")])
        self.assertEqual("v2", json.loads(raw.read_bytes())["title"])
        self.assertEqual(b"keep", note.read_bytes())

    def _interrupt_first_page_write(self, name):
        update = legacy_source.update_checkout_file
        captured = []

        def occupy(path, content, **kwargs):
            if path.name == name:
                path.parent.mkdir(parents=True, exist_ok=True)
                path.write_bytes(b"local draft")
                captured.append(path)
            return update(path, content, **kwargs)

        with patch.object(legacy_source, "update_checkout_file", side_effect=occupy):
            with self.assertRaisesRegex(ValueError, "本地源码已变化"):
                self.sync(pages=[self.page_version("v1")])
        target, = captured
        self.assertEqual(b"local draft", target.read_bytes())
        return target

    def test_checkout_files_first_page_retry_preserves_occupied_script(self):
        script = self._interrupt_first_page_write("compScript.vm")
        note = script.with_name("notes.js")
        note.write_bytes(b"keep")
        with self.assertRaisesRegex(ValueError, "本地源码已变化"):
            self.sync(pages=[self.page_version("v1")])
        self.assertEqual(b"local draft", script.read_bytes())
        self.assertFalse((script.parent.parent / "raw.json").exists())
        self.assertIsNone(database_checkout.read(self.workspace, self.page))
        self.assertEqual(0, self.conn.execute("SELECT count(*) FROM gusen_source_record").fetchone()[0])
        script.rename(self.home / "saved.vm")
        self.sync(pages=[self.page_version("v2")])
        self.assertEqual(b"local draft", (self.home / "saved.vm").read_bytes())
        self.assertEqual(b"return 1;", script.read_bytes())
        self.assertEqual(b"keep", note.read_bytes())
        self.assertEqual("v2", database_checkout.read(self.workspace, self.page).version)

    def test_checkout_files_first_page_retry_preserves_occupied_metadata(self):
        meta = self._interrupt_first_page_write("meta.json")
        with self.assertRaisesRegex(ValueError, "本地源码已变化"):
            self.sync(pages=[self.page_version("v1")])
        self.assertEqual(b"local draft", meta.read_bytes())
        self.assertFalse((meta.parent / "scripts" / "compScript.vm").exists())
        self.assertFalse((meta.parent / "raw.json").exists())
        self.assertIsNone(database_checkout.read(self.workspace, self.page))

    def test_checkout_files_first_page_retry_does_not_retire_an_unregistered_script(self):
        script = self._interrupt_first_page_write("compScript.vm")
        page = dict(self.page, version_mac="v2", source_content='{"pageId":"PG","pageType":1}')
        self.sync(pages=[page])
        self.assertEqual(b"local draft", script.read_bytes())
        self.assertEqual("v2", database_checkout.read(self.workspace, self.page).version)

    def test_checkout_files_returning_script_preserves_unregistered_draft(self):
        script = self._interrupt_first_page_write("compScript.vm")
        page = dict(self.page, version_mac="v2", source_content='{"pageId":"PG","pageType":1,"title":"v2"}')
        self.sync(pages=[page])
        raw = script.parent.parent / "raw.json"
        before = database_checkout.read(self.workspace, self.page)
        returning = self.page_version("v3", compScript="return 3;")
        with self.assertRaisesRegex(ValueError, "本地源码已变化"):
            self.sync(pages=[returning])
        self.assertEqual(b"local draft", script.read_bytes())
        self.assertEqual(page["source_content"].encode(), raw.read_bytes())
        self.assertEqual(before, database_checkout.read(self.workspace, self.page))
        self.assertEqual("v2", self.conn.execute("SELECT version_mac FROM gusen_source_record").fetchone()[0])
        script.rename(self.home / "saved.vm")
        self.sync(pages=[returning])
        self.assertEqual(b"local draft", (self.home / "saved.vm").read_bytes())
        self.assertEqual(b"return 3;", script.read_bytes())
        self.assertEqual("v3", database_checkout.read(self.workspace, self.page).version)

    def test_checkout_files_new_script_rechecks_absence_before_writing(self):
        self.sync(pages=[dict(self.page, version_mac="v1", source_content='{"pageId":"PG","pageType":1}')])
        raw, = self.workspace["checkoutPath"].rglob("raw.json")
        script = raw.parent / "scripts" / "compScript.vm"
        update = legacy_source.update_checkout_file

        def occupy(path, content, **kwargs):
            if path == script:
                path.parent.mkdir(exist_ok=True)
                path.write_bytes(b"late draft")
            return update(path, content, **kwargs)

        with patch.object(legacy_source, "update_checkout_file", side_effect=occupy):
            with self.assertRaisesRegex(ValueError, "本地源码已变化"):
                self.sync(pages=[self.page_version("v2")])
        self.assertEqual(b"late draft", script.read_bytes())
        self.assertEqual("v1", database_checkout.read(self.workspace, self.page).version)

    def test_checkout_files_legacy_scripts_and_new_outputs_without_receipts(self):
        with patch("common.database_sync_receipts.record_versions"):
            raw = self.prepare_page(tabs=[{"id": "Foo", "sql": "select 1"}])
            scripts = raw.parent / "scripts"
            self.sync(pages=[self.page_version("v2", compScript="return 2;", sql="select 2",
                                               tabs=[{"id": "foo", "sql": "select 3"}])])
            self.assertEqual(b"return 2;", (scripts / "compScript.vm").read_bytes())
            self.assertEqual(b"select 2", (scripts / "sql.sql").read_bytes())
            self.assertEqual(b"select 3", (scripts / "foo.sql.sql").read_bytes())
            self.sync(pages=[self.page_version("v3", tabs=[{"id": "Foo", "sql": "select 4"}])])
            self.assertEqual(b"select 4", (scripts / "Foo.sql.sql").read_bytes())
            self.assertEqual(1, len(list(scripts.glob("*.sql"))))

    def test_checkout_files_new_target_requires_current_projection_receipt(self):
        from common.database_sync_receipts import record_versions

        raw = self.prepare_page()
        script = raw.parent / "scripts" / "sql.sql"
        script.write_bytes(b"select 1")
        record_versions(self.workspace, {script: file_version(script)})
        self.sync(pages=[self.page_version("v2", sql="select 2")])
        self.assertEqual(b"select 2", script.read_bytes())

    def test_checkout_files_legacy_first_sync_stops_before_replacing_unverified_scripts(self):
        from common import source_store

        raw = self.prepare_page()
        script = raw.parent / "scripts" / "compScript.vm"
        script.write_bytes(b"later local script")
        # A pre-0.5.0 interrupted creation recorded only the directory. There
        # is no per-file hash to prove what is safe to discard on retry.
        journal = self.workspace["indexPath"].parent / "source-transactions" / "earlier"
        journal.mkdir(parents=True)
        (journal / "journal.json").write_text(json.dumps({
            "workspaceKey": self.key, "id": journal.name,
            "paths": [{"target": str(raw.parent), "backup": "backup-0", "existed": False}],
        }), encoding="utf-8")
        with self.assertRaisesRegex(ValueError, "人工核对"):
            self.sync(pages=[self.page_version("v2")])
        self.assertTrue(journal.is_dir())
        self.assertEqual(b"later local script", script.read_bytes())
        self.assertEqual("v1", database_checkout.read(self.workspace, self.page).version)
        saved = self.home / "saved-page"
        raw.parent.rename(saved)
        source_store.recover(self.conn, self.workspace)
        self.assertFalse(journal.exists())
        self.assertEqual(b"later local script", (saved / "scripts" / script.name).read_bytes())

    def test_checkout_files_new_directory_is_recoverable_by_a_file_only_reader(self):
        from common import source_store

        with (patch.object(legacy_source, "_database_index_payload", side_effect=RuntimeError("index failed")),
              patch.object(source_store, "_restore", side_effect=RuntimeError("interrupted"))):
            with self.assertRaisesRegex(RuntimeError, "interrupted"):
                self.sync(procedures=[dict(self.procedure, source_content="first();", version_mac="v1")])
        raw, = self.workspace["checkoutPath"].rglob("source.vm")
        entries, = (self.workspace["indexPath"].parent / "source-transactions").glob("*/paths.jsonl")
        records = [json.loads(line) for line in entries.read_bytes().splitlines()]
        # Older releases recursively remove directory targets. Write only
        # individually verifiable checkout files, even on the first update.
        targets = [r for r in records if not r.get("regularFile")]
        self.assertEqual({raw, raw.parent / "meta.json"}, {Path(r["target"]) for r in targets})
        self.assertTrue(all(r.get("checkoutFile") and not r["existed"] for r in targets))
        note = raw.parent / "notes.txt"
        note.write_bytes(b"keep")
        source_store.recover(self.conn, self.workspace)
        self.assertFalse(raw.exists())
        self.assertEqual(b"keep", note.read_bytes())
        self.assertIsNone(database_checkout.read(self.workspace, self.procedure))
