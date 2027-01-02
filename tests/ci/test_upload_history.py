"""Upload recovery is independent of recent operations and the lifetime of a ToolHost."""

from io import BytesIO
import json
import os
from types import SimpleNamespace
from unittest.mock import patch

from providers.api import cli
from providers.api.client import ApiError
from providers.api.store import ApiStore, digest
from test_provider_regressions import WorkspaceCase


class UploadHistoryTest(WorkspaceCase):
    def setUp(self):
        super().setUp()
        self.workspace = self.register("api")
        self.store = ApiStore(self.workspace)
        self.root = self.store.directory / "operations"

    def api(self, action, **payload):
        return cli.execute(self.workspace, action, payload)

    def receipt(self, identifier, kind="upload", stage="PARTIAL", **data):
        self.store._receipt({"operationId": identifier, "kind": kind, "stage": stage,
                             "workspaceKey": self.workspace["workspaceKey"], **data})

    def test_read_failures_remain_in_history_but_not_in_write_health(self):
        from common.team_governance import _collect_pending_operations
        for name, method, endpoint in [
            ("read", "GET", "/develop/vscode/source/download/getProcFun.htm"),
            ("info", "POST", "/develop/dev/pages/getPageBaseInfo.htm"),
            ("save", "POST", "/develop/procedure/admin/saveFunScript.htm"),
            ("other", "GET", "/unknown.htm"),
        ]:
            self.receipt(name, "platform-request", "UNKNOWN", method=method, endpoint=endpoint)
        self.assertEqual({i["operationId"] for i in _collect_pending_operations(self.workspace)["items"]},
                         {"save", "other"})
        self.assertEqual(self.store.operation("read")["stage"], "UNKNOWN")

    def test_old_page_and_absent_function_leave_inbox_but_cannot_authorize_replay(self):
        from common.team_governance import _collect_pending_operations
        from providers.api.upload_history import check_pending
        page, gone = "page.xml", "gone.gss"
        self.store.root.mkdir(parents=True, exist_ok=True)
        self.api("configure", serverUrl="https://example.invalid", systemIds=["S1"], dataSourceIds=["D1"],
                 allSystems=False, includeProjectFiles=False)
        self.store = ApiStore(self.workspace)
        self.store._verify_binding(create=True)
        self.store.path.touch()
        for name, path in [("first", page), ("second", page), ("gone", gone)]:
            row = dict(path=path, stage="UNKNOWN", submittedHash=digest("submitted"), beforeHash=digest("old"),
                       code="API_REMOTE_RESULT_UNKNOWN")
            if path == page:
                row.update(pageProtocol="native-json", nativeAcceptedVersion=name,
                           code="API_PAGE_NATIVE_READBACK_MISMATCH")
            self.receipt(name, paths=[path], results=[row])
        current = dict(baseHash=digest("new"), sourceHash=digest("new"),
                       metadata=dict(pageSource="native-editor", versionMac="current"))
        def read(store, path):
            if path == gone:
                raise ApiError("API_SOURCE_NOT_FOUND", "absent")
            return current
        with patch.object(ApiStore, "read", read):
            history = self.api("history", pendingOnly=True)
            self.assertEqual(history["pendingUploads"], [])
            self.assertEqual(len(history["historicalUploads"]), 3)
            self.assertEqual(_collect_pending_operations(self.workspace)["count"], 0)
            with self.assertRaisesRegex(ApiError, "不能重新上传"):
                check_pending(self.store, [page])
            current["sourceHash"] = digest("edit")
            (self.store.root / gone).write_text("returned")
            self.assertEqual(len(self.api("history", pendingOnly=True)["pendingUploads"]), 3)

    def test_unknown_is_visible_after_every_history_page_and_restart(self):
        self.receipt("early", results=[{"path": "a", "stage": "REMOTE_READBACK_VERIFIED"},
                                       {"path": "b", "stage": "UNKNOWN"}], paths=["a", "b"])
        for n in range(1001):
            if n:
                self.receipt(f"later{n}", "refresh", "COMPLETED")
            if n in (0, 49, 50, 51, 1000):
                with self.subTest(n=n):
                    self.assertEqual(self.api("status")["unverifiedUploadCount"], 1)
                    self.assertEqual(self.api("status", summaryOnly=True)["unverifiedUploadCount"], 1)
                    recent = self.api("history", limit=50, includePending=True)
                    self.assertEqual(len(recent["operations"]), min(n + 1, 50))
                    self.assertEqual([x["operationId"] for x in recent["pendingUploads"]], ["early"])
                    self.assertEqual(recent["pendingUploads"][0]["paths"], ["b"])
                    self.assertEqual(self.store.operation("early")["results"][1]["stage"], "UNKNOWN")
        restarted = self.tool("api", key=self.workspace["workspaceKey"], args=["history"],
                              payload={"pendingOnly": True})
        self.assertEqual([x["operationId"] for x in restarted["pendingUploads"]], ["early"])
        self.assertNotIn("operations", restarted)
        self.receipt("early", stage="REMOTE_READBACK_VERIFIED")
        self.assertEqual(self.api("status")["unverifiedUploadCount"], 0)

    def test_health_excludes_acknowledged_requests_and_unsent_preparations_only(self):
        from common.team_governance import _collect_pending_operations

        self.receipt("ack", "platform-request", "PLATFORM_ACKNOWLEDGED",
                     readbackStatus="NOT_PERFORMED", platformResult="ACKNOWLEDGED")
        self.receipt("legacy", "platform-request", "PLATFORM_ACKNOWLEDGED", receiptStatus="PENDING",
                     dispatchStatus="DISPATCHED", readbackStatus="PENDING", platformResult="UNKNOWN")
        self.receipt("waiting", "platform-request", "UNKNOWN")
        self.receipt("badAck", "platform-request", "PLATFORM_ACKNOWLEDGED", readbackStatus="UNKNOWN")
        self.receipt("empty", stage="PREPARED", paths=["idle"], results=[])
        self.receipt("preflight", stage="PREPARED", paths=["unused"],
                     results=[{"path": "unused", "stage": "REMOTE_REQUEST_PREPARED"}])
        self.receipt("upload", paths=["p", "q"], results=[{"path": "p", "stage": "UNKNOWN"}])
        self.receipt("conflict", results=[{"path": "r", "stage": "REMOTE_VERIFIED_LOCAL_CONFLICT"}])
        self.receipt("damaged", stage="PREPARED", paths=["lost"], results=[])
        (self.root / "damaged" / ("submitted-" + digest("lost") + ".txt")).write_text("still here")
        for _ in range(2):
            summary = _collect_pending_operations(self.workspace)
            self.assertEqual({item["operationId"] for item in summary["items"]},
                             {"waiting", "badAck", "upload", "conflict", "damaged"})
        self.assertEqual(self.api("operation", operationId="ack")["stage"], "PLATFORM_ACKNOWLEDGED")
        self.assertEqual(self.api("status", summaryOnly=True)["unverifiedUploadCount"], 2)

    def test_project_summary_counts_only_in_scope_changes_blocked_by_pending_uploads(self):
        self.receipt("early", paths=["a", "b"], results=[{"path": "a", "stage": "UNKNOWN"}])
        self.receipt("elsewhere", paths=["c"], results=[{"path": "c", "stage": "UNKNOWN"}])
        files = [
            {"path": path, "state": state, "inScope": True, "readonly": False}
            for path, state in (("a", "MODIFIED"), ("b", "MODIFIED"), ("c", "CLEAN"), ("d", "CONFLICT"))
        ]
        with patch.object(ApiStore, "status", return_value=files):
            status = self.api("status")
        self.assertEqual(status["unverifiedUploadCount"], 2)
        self.assertEqual(status["summary"]["pendingChangeCount"], 1)
        self.assertEqual(status["summary"]["conflictCount"], 1)
        self.assertEqual(status["summary"]["uploadableCount"], 1)
        self.assertIsNone(self.api("status", summaryOnly=True)["summary"]["pendingChangeCount"])

    def test_health_and_pending_share_terminal_checks_but_recheck_changed_receipts(self):
        from common.team_governance import _collect_pending_operations
        from providers.api.upload_history import pending_uploads

        self.receipt("original", stage="REMOTE_READBACK_VERIFIED", paths=["a"],
                     results=[{"path": "a", "stage": "REMOTE_READBACK_VERIFIED"}])
        self.receipt("conflict", results=[{"path": "b", "stage": "REMOTE_VERIFIED_LOCAL_CONFLICT"}])
        self.receipt("platform", kind="platform-request", stage="UNKNOWN")

        def health_ids():
            return {row["operationId"] for row in _collect_pending_operations(self.workspace)["items"]}

        with patch("json.loads", wraps=json.loads) as parsed:
            self.assertEqual(pending_uploads(self.store), [])
            self.assertEqual(health_ids(), {"conflict", "platform"})
        self.assertEqual(sum("original" in str(call.args[0]) for call in parsed.call_args_list), 1)
        old = (self.root / "original" / "record.json").stat()
        self.receipt("original", paths=["a"], results=[{"path": "a", "stage": "UNKNOWN"}])
        os.utime(self.root / "original" / "record.json", ns=(old.st_atime_ns, old.st_mtime_ns))
        self.assertEqual(health_ids(), {"original", "conflict", "platform"})
        self.assertEqual([row["operationId"] for row in pending_uploads(self.store)], ["original"])
        (self.root / "original" / "record.json").write_bytes(b"{")
        self.assertEqual(health_ids(), {"original", "conflict", "platform"})
        self.assertEqual(pending_uploads(self.store)[0]["stage"], "RECEIPT_UNREADABLE")

    def test_a_longer_history_does_not_evict_every_cached_receipt_or_hide_the_tail(self):
        from providers.api import upload_history

        for i in range(4):
            self.receipt("item" + str(i), "refresh", "COMPLETED")
        cache = upload_history._TerminalReceipts()
        with patch.object(upload_history, "_terminal_receipts", cache):
            self.assertEqual(upload_history.pending_uploads(self.store), [])
            cache._budget = cache._used
            for i in (4, 5):
                self.receipt("item" + str(i), "refresh", "COMPLETED")
            for _ in range(2):
                with patch("json.loads", wraps=json.loads) as parsed:
                    self.assertEqual(upload_history.pending_uploads(self.store), [])
                    self.assertEqual(parsed.call_count, 2)
                self.assertEqual(cache._used, cache._budget)
            for identifier, _, _ in list(upload_history.receipts(self.root)):
                self.receipt(identifier, results=[{"stage": "UNKNOWN", "path": identifier}])
            pending = upload_history.pending_uploads(self.store)
            self.assertCountEqual([row["operationId"] for row in pending], [f"item{i}" for i in range(6)])

    def test_inserting_a_receipt_at_the_front_does_not_reopen_the_entire_history(self):
        from providers.api import upload_history

        # Directory enumeration may interleave new operation IDs with existing ones.
        stamp = SimpleNamespace(st_dev=1, st_ino=12, st_size=38, st_mtime_ns=1, st_ctime_ns=1)
        entries = [(str(i), "record.json", stamp) for i in range(4096)]
        opened = 0

        def read_terminal(*args, **kwargs):
            nonlocal opened
            opened += 1
            return BytesIO(b'{"kind":"refresh","stage":"COMPLETED"}')

        with (patch.object(upload_history, "receipts", side_effect=lambda root: iter(entries)),
              patch.object(upload_history, "open", read_terminal, create=True)):
            self.assertEqual(upload_history.pending_uploads(self.store), [])
            self.assertEqual(opened, len(entries))
            entries.insert(0, ("new", "record.json", stamp))
            opened = 0
            self.assertEqual(upload_history.pending_uploads(self.store), [])
            self.assertEqual(opened, 1)

    def test_terminal_cache_is_scoped_and_displaced_readers_cannot_replace_newer_ones(self):
        from providers.api.upload_history import _TerminalReceipts

        cache = _TerminalReceipts()
        first = ("path1", "projects.a")
        second = ("path2", "projects.a")
        other = ("path2", "projects.b")
        former = cache.project(first)
        cache.remember(first, former, "operation", b"stamp")
        cache._budget = cache._used
        current = cache.project(second)
        self.assertEqual(current, {})
        cache.remember(second, current, "operation", b"stamp")
        self.assertEqual(former, {})
        cache.remember(first, former, "operation", b"stale")
        self.assertEqual(cache.project(second), {"operation": b"stamp"})
        cache.remember(other, cache.project(other), "too-large", b"longer")
        self.assertEqual(cache.project(second), {"operation": b"stamp"})
        self.assertEqual(cache.project(other), {})
        newer = cache.project(first)
        cache.remember(first, newer, "operation", b"fresh")
        cache.remember(first, former, "operation", b"stale")
        self.assertEqual(cache.project(first), {"operation": b"fresh"})
        self.assertLessEqual(cache._used, cache._budget)

    def test_complete_scan_reclaims_archived_receipts_without_evicting_live_ones(self):
        from providers.api import upload_history as history

        for name in ("keep", "gone"):
            self.receipt(name, "refresh", "COMPLETED")
        cache = history._TerminalReceipts()
        with patch.object(history, "_terminal_receipts", cache):
            self.assertEqual(history.pending_uploads(self.store), [])
            cache._budget = cache._used
            (self.root / "gone").rename(self.home / "archive")
            self.receipt("next", "refresh", "COMPLETED")
            with patch("json.load", wraps=json.load) as read:
                for _ in range(3):
                    self.assertEqual(history.pending_uploads(self.store), [])
                self.assertLessEqual(read.call_count, 2)
                self.assertTrue(all("next" in call.args[0].name for call in read.call_args_list))
            self.assertEqual(cache._used, cache._budget)
            self.receipt("next", paths=["p"], results=[{"path":"p","stage":"UNKNOWN"}])
            self.assertEqual(history.pending_uploads(self.store)[0]["operationId"], "next")
            self.assertLess(cache._used, cache._budget)

    def test_cache_charges_container_overhead_and_rejects_an_over_budget_replacement(self):
        from collections import OrderedDict
        from sys import getsizeof
        from providers.api.upload_history import _TerminalReceipts

        cache = _TerminalReceipts()
        scope = ("operations", "projects.test")
        entries = cache.project(scope)
        identifier, stamp = "operation", bytes(40)
        cache.remember(scope, entries, identifier, stamp)
        bucket = cache._projects[scope]
        objects = (scope, *scope, bucket, *bucket, identifier, stamp)
        retained = getsizeof(cache._projects) - getsizeof(OrderedDict()) + sum(map(getsizeof, objects))
        self.assertGreaterEqual(cache._used, retained)
        cache._budget = cache._used
        cache.remember(scope, entries, identifier, stamp + b"x")
        self.assertNotEqual(entries.get(identifier), stamp + b"x")
        self.assertLessEqual(cache._used, cache._budget)

    def test_pending_order_breaks_mtime_ties_and_guard_rechecks_even_an_identical_stamp(self):
        from providers.api import upload_history as history

        original = self.root / "one" / "record.json"
        self.receipt("one", stage="REMOTE_READBACK_VERIFIED")
        stamp = original.stat()
        self.assertEqual(history.pending_uploads(self.store), [])
        for name in ("one", "two"):
            self.receipt(name, stage="UNKNOWN", paths=[name])
        entries = [(name, str(self.root / name / "record.json"), stamp) for name in ("one", "two")]
        with patch.object(history, "receipts", return_value=entries):
            with self.assertRaisesRegex(ApiError, "不能重新上传"):
                history.check_pending(self.store, ["one"])
            forward = history.pending_uploads(self.store)
            entries.reverse()
            self.assertEqual(forward, history.pending_uploads(self.store))
            self.assertEqual(len(forward), 2)

    def test_wide_file_identity_bypasses_cache_and_rechecks_each_time(self):
        from providers.api import upload_history

        stamp = SimpleNamespace(st_dev=1, st_ino=2**100, st_size=38, st_mtime_ns=1, st_ctime_ns=1)
        record = {"kind": "refresh", "stage": "COMPLETED"}
        with (patch.object(upload_history, "receipts", return_value=[("id", "record.json", stamp)]),
              patch.object(upload_history, "open", side_effect=lambda *a, **kw: BytesIO(json.dumps(record).encode()),
                           create=True)):
            self.assertEqual(upload_history.pending_uploads(self.store), [])
            record.update(kind="upload", stage="UNKNOWN", operationId="id")
            self.assertEqual(upload_history.pending_uploads(self.store)[0]["operationId"], "id")

    def test_unreadable_receipt_metadata_does_not_hide_other_pending_results(self):
        from providers.api.upload_history import check_pending

        self.receipt("lost", stage="REMOTE_READBACK_VERIFIED")
        self.receipt("early", paths=["a"], results=[{"path": "a", "stage": "UNKNOWN"}])
        self.assertEqual(self.api("status")["unverifiedUploadCount"], 1)
        original = os.stat

        def inaccessible(path, *args, **kwargs):
            if str(path) == str(self.root / "lost" / "record.json"):
                raise PermissionError("fixture locked receipt")
            return original(path, *args, **kwargs)

        with patch("os.stat", side_effect=inaccessible):
            self.assertEqual(self.api("status", summaryOnly=True)["unverifiedUploadCount"], 2)
            records = self.api("history", includePending=True)
            for key in ("operations", "pendingUploads"):
                self.assertEqual({row["operationId"]: row["stage"] for row in records[key]},
                                 {"early": "PARTIAL", "lost": "RECEIPT_UNREADABLE"})
            with self.assertRaisesRegex(ApiError, "不能重新上传"):
                check_pending(self.store, ["other"])
        self.assertEqual(self.api("status")["unverifiedUploadCount"], 1)

    def test_same_count_different_pending_targets_invalidates_the_project_summary(self):
        self.receipt("save", paths=["a", "b"], results=[{"path": "a", "stage": "UNKNOWN"}])
        scan = self.api("status")
        self.assertEqual(scan["unverifiedUploadRevision"],
                         self.api("status", summaryOnly=True)["unverifiedUploadRevision"])
        self.receipt("save", paths=["a", "b"], results=[{"path": "a", "stage": "REMOTE_READBACK_VERIFIED"},
                                                       {"path": "b", "stage": "UNKNOWN"}])
        summary = self.api("status", summaryOnly=True)
        self.assertEqual(summary["unverifiedUploadCount"], scan["unverifiedUploadCount"])
        self.assertNotEqual(summary["unverifiedUploadRevision"], scan["unverifiedUploadRevision"])
        self.assertNotIn("pendingUploads", summary)

    def test_mixed_legacy_records_replacement_and_unreadable_tail(self):
        self.root.mkdir(parents=True, exist_ok=True)
        legacy = self.root / "legacy" / "record.json"
        legacy.parent.mkdir()
        legacy.write_text(json.dumps({"operationId": "legacy", "kind": "upload", "stage": "REMOTE_ACKNOWLEDGED",
                                      "paths": ["a"]}), encoding="utf-8")
        self.receipt("parameter", "module-upload", "PREPARED", results=[{"path": "param", "stage": "PREPARED"}])
        self.receipt("partial", results=[{"path": "x", "stage": "REMOTE_VERIFIED_LOCAL_PENDING"}])
        self.receipt("notsent", "upload", "PREPARED", results=[{"stage": "REMOTE_REQUEST_PREPARED"}])
        self.receipt("finished", "module-upload", "PARTIAL", results=[{"stage": "FAILED"}])
        self.assertEqual(self.api("status")["unverifiedUploadCount"], 3)
        self.tool("workspace-create", payload={"id": "another", "name": "另一个", "sourceMode": "api"})
        self.assertEqual(self.tool("api", key="another", args=["history"],
                                   payload={"pendingOnly": True})["pendingUploads"], [])
        self.assertEqual(self.api("status")["unverifiedUploadCount"], 3)
        stamp = legacy.stat()
        self.receipt("legacy", stage="REMOTE_READBACK_VERIFIED")
        os.utime(legacy, ns=(stamp.st_atime_ns, stamp.st_mtime_ns))
        self.assertEqual(self.api("status")["unverifiedUploadCount"], 2)
        legacy.write_bytes(b'{"operationId":"legacy","kind":"upload",')
        recent = self.api("history", includePending=True)
        records = {item["operationId"]: item for item in recent["pendingUploads"]}
        self.assertEqual(set(records), {"legacy", "parameter", "partial"})
        self.assertEqual(records["legacy"]["stage"], "RECEIPT_UNREADABLE")
        self.assertEqual(self.api("status")["unverifiedUploadCount"], 3)
        self.assertTrue(any(row["stage"] == "RECEIPT_UNREADABLE" for row in recent["operations"]))

    def test_unknown_without_subitems_cannot_be_cleared_by_empty_verification(self):
        self.receipt("interrupted", "upload", "UNKNOWN", paths=["a"], results=[])
        with patch("providers.api.cli.client_for") as connect:
            with self.assertRaisesRegex(ApiError, "明细"):
                self.api("verify-upload", operationId="interrupted")
            connect.return_value.request.assert_not_called()
        self.assertEqual(self.store.operation("interrupted")["stage"], "UNKNOWN")

    def test_lost_last_result_cannot_clear_a_dispatched_save(self):
        from common.team_governance import _collect_pending_operations
        from providers.api.upload_history import check_pending

        done = {"path": "a", "stage": "REMOTE_READBACK_VERIFIED"}
        for field in ("receiptStatus", "platformResult", "dispatchStatus", "readbackStatus", "localWrite"):
            with self.subTest(field=field):
                self.receipt("batch", paths=["a", "b"], results=[done], **{field: "UNKNOWN"})
                before = (self.root / "batch" / "record.json").read_bytes()
                listed = self.api("history", includePending=True)
                for key in ("operations", "pendingUploads"):
                    self.assertEqual(listed[key][0]["stage"], "RECEIPT_UNREADABLE")
                self.assertEqual(self.api("status")["unverifiedUploadCount"], 1)
                self.assertEqual(self.api("status", summaryOnly=True)["unverifiedUploadCount"], 1)
                self.assertEqual(_collect_pending_operations(self.workspace)["count"], 1)
                with self.assertRaisesRegex(ApiError, "不能重新上传"):
                    check_pending(self.store, ["b"])
                with patch("providers.api.cli.client_for") as client:
                    for action in ("operation", "verify-upload"):
                        with self.assertRaisesRegex(ApiError, "明细"):
                            self.api(action, operationId="batch")
                    client.return_value.request.assert_not_called()
                self.assertEqual((self.root / "batch" / "record.json").read_bytes(), before)

    def test_short_batch_checks_only_the_missing_targets_submission_evidence(self):
        from providers.api.upload_history import check_pending

        for name in ("submitted-{}.txt", "submitted-native-{}.json", "accepted-{}.txt"):
            with self.subTest(name=name):
                self.receipt("short", paths=["a", "b"], results=[{"path":"a","stage":"REMOTE_READBACK_VERIFIED"}])
                folder = self.root / "short"
                (folder / name.format(digest("a"))).write_bytes(b"known")
                # A previous readback can resolve the last attempted item without attempting b.
                self.assertEqual(self.api("history", pendingOnly=True)["pendingUploads"], [])
                evidence = folder / name.format(digest("b"))
                evidence.write_bytes(b"lost")
                with self.assertRaisesRegex(ApiError, "不能重新上传"):
                    check_pending(self.store, ["b"])
                listing = self.api("history", includePending=True)
                for key in ("operations", "pendingUploads"):
                    self.assertEqual(listing[key][0]["stage"], "RECEIPT_UNREADABLE")
                with patch("providers.api.cli.client_for"), self.assertRaisesRegex(ApiError, "明细"):
                    self.api("verify-upload", operationId="short")
                evidence.unlink()
                check_pending(self.store, ["b"])
        self.receipt("short", paths=["a","b"], results=[{"path":"a","stage":"FAILED"}],
                     dispatchStatus="PREPARED", receiptStatus="PENDING", platformResult="NOT_PERFORMED")
        self.assertEqual(self.api("status")["unverifiedUploadCount"], 0)
        self.receipt("short", paths=["a","b"], results=[{"path":"a","stage":"UNKNOWN"}])
        check_pending(self.store, ["b"])
        self.assertEqual(self.api("history", pendingOnly=True)["pendingUploads"][0]["paths"], ["a"])

    def test_short_module_summary_does_not_claim_every_selected_item_was_verified(self):
        self.receipt("module", kind="module-upload", paths=["a", "b"],
                     results=[{"path":"a", "stage":"REMOTE_VERIFIED_LOCAL_PENDING"}])
        self.assertNotEqual(self.api("operation", operationId="module")["platformResult"], "VERIFIED")
        self.assertEqual(self.api("history", pendingOnly=True)["pendingUploads"][0]["paths"], ["a"])

    def test_interrupted_batch_never_calls_dispatched_items_unattempted(self):
        for index, (kind, phase, platform) in enumerate((
            ("upload", "REMOTE_REQUEST_STARTED", "UNKNOWN"),
            ("upload", "REMOTE_ACKNOWLEDGED", "ACKNOWLEDGED"),
            ("upload", "REMOTE_READBACK_VERIFIED", "VERIFIED"),
            ("module-upload", "CHECKOUT_REQUEST_STARTED", "UNKNOWN"),
            ("module-upload", "SAVE_REQUEST_STARTED", "UNKNOWN"),
            ("module-upload", "REMOTE_ACKNOWLEDGED", "ACKNOWLEDGED"),
            ("module-upload", "REMOTE_VERIFIED_LOCAL_PENDING", "VERIFIED"),
        )):
            with self.subTest(phase=phase):
                identifier = f"interrupted{index}"
                file = self.root / identifier / "record.json"
                file.parent.mkdir(parents=True)
                file.write_text(json.dumps({"operationId": identifier, "kind": kind, "stage": "PREPARED",
                                           "paths": ["a"], "platformResult": "NOT_PERFORMED", "mutation": "PREPARED",
                                           "readbackStatus": "NOT_PERFORMED", "results": [{"path": "a", "stage": phase}]}))
                before = file.read_bytes()
                direct = self.api("operation", operationId=identifier)
                listed = self.api("history", includePending=True)
                recent = next(row for row in listed["operations"] if row["operationId"] == identifier)
                for receipt in (direct, recent):
                    self.assertEqual(receipt["stage"], "PREPARED")
                    self.assertEqual(receipt["results"][0]["stage"], phase)
                    self.assertEqual(receipt["mutation"], "WRITE_STARTED")
                    self.assertEqual(receipt["platformResult"], platform)
                    self.assertNotEqual(receipt["readbackStatus"], "NOT_PERFORMED")
                self.assertIn(identifier, {item["operationId"] for item in listed["pendingUploads"]})
                self.assertEqual(before, file.read_bytes())

    def test_interrupted_batch_does_not_report_all_items_saved_after_a_single_success(self):
        self.receipt("batch", stage="PREPARED", paths=["a", "b"],
                     results=[{"path": "a", "stage": "REMOTE_READBACK_VERIFIED"},
                              {"path": "b", "stage": "REMOTE_REQUEST_PREPARED"}])
        state = self.api("operation", operationId="batch")
        self.assertFalse(state["complete"])
        self.assertEqual(state["platformResult"], "PARTIAL")
        self.assertEqual(state["mutation"], "WRITE_STARTED")
        self.assertEqual(self.api("status")["unverifiedUploadCount"], 1)

    def test_dispatched_summary_cannot_be_cleared_by_a_damaged_item(self):
        from common.team_governance import _collect_pending_operations
        from providers.api.upload_history import check_pending

        path = self.root / "sent" / "record.json"
        path.parent.mkdir(parents=True)
        failed = {"path": "b", "stage": "FAILED", "submittedHash": digest("candidate")}
        verified = {"path": "a", "stage": "REMOTE_READBACK_VERIFIED"}
        summary = {
            "operationId": "sent", "workspaceKey": self.workspace["workspaceKey"], "kind": "upload",
            "stage": "PREPARED", "paths": ["b"], "results": [failed], "mutation": "WRITE_STARTED",
            "dispatchStatus": "ACKNOWLEDGED", "platformResult": "ACKNOWLEDGED",
            "readbackStatus": "PENDING", "localWrite": "PENDING", "receiptStatus": "PENDING",
        }
        for label, record in (
            ("changed result", summary),
            ("lost lists", {k: v for k, v in summary.items() if k not in {"paths", "results"}}),
            ("earlier completed", {**summary, "paths": ["a", "b"], "results": [verified, failed]}),
            ("damaged kind", {**summary, "kind": "unknown-upload-type"}),
            ("failed", {**summary, "stage": "FAILED"}),
            ("rejected", {**summary, "stage": "REJECTED_BEFORE_WRITE"}),
            ("item still unknown", {"operationId": "sent", "kind": "upload", "stage": "PARTIAL",
                                    "paths": ["b"], "results": [{**failed, "readbackStatus": "UNKNOWN"}]}),
        ):
            with self.subTest(label=label):
                data = json.dumps(record).encode()
                path.write_bytes(data)
                listing = self.api("history", includePending=True)
                for key in ("operations", "pendingUploads"):
                    self.assertEqual([r["stage"] for r in listing[key]], ["RECEIPT_UNREADABLE"])
                for summary_only in (False, True):
                    self.assertEqual(self.api("status", summaryOnly=summary_only)["unverifiedUploadCount"], 1)
                self.assertEqual(_collect_pending_operations(self.workspace)["count"], 1)
                with self.assertRaisesRegex(ApiError, "不能重新上传"):
                    check_pending(self.store, ["b"])
                with patch("providers.api.cli.client_for") as client:
                    for action in ("operation", "verify-upload"):
                        with self.assertRaises(ApiError):
                            self.api(action, operationId="sent")
                    client.return_value.request.assert_not_called()
                self.assertEqual(path.read_bytes(), data)

    def test_preflight_rejection_and_unrelated_operations_do_not_block_upload(self):
        from providers.api.upload_history import check_pending

        self.receipt("unused", stage="PREPARED", paths=["a"], results=[],
                     receiptStatus="PENDING", dispatchStatus="PREPARED", readbackStatus="NOT_PERFORMED")
        self.receipt("refused", stage="REJECTED_BEFORE_WRITE", paths=["a"], results=[])
        self.receipt("other", kind="platform-request", stage="REMOTE_REQUEST_STARTED",
                     dispatchStatus="DISPATCHED", platformResult="UNKNOWN")
        check_pending(self.store, ["a"])
        self.assertEqual(self.api("history", pendingOnly=True)["pendingUploads"], [])
        with patch("providers.api.cli.client_for") as client:
            self.assertEqual(self.api("verify-upload", operationId="refused")["stage"], "REJECTED_BEFORE_WRITE")
            client.return_value.request.assert_not_called()

    def test_contradictory_terminal_states_remain_unreadable(self):
        self.receipt("success", stage="REMOTE_READBACK_VERIFIED", paths=["a"], results=[{"path": "a", "stage": "FAILED"}])
        self.receipt("rejected", stage="REJECTED_BEFORE_WRITE", paths=["a"], results=[{"path": "a", "stage": "UNKNOWN"}])
        listed = self.api("history", includePending=True)
        for key in ("operations", "pendingUploads"):
            self.assertCountEqual([row["operationId"] for row in listed[key]], ["success", "rejected"])
            self.assertTrue(all(row["stage"] == "RECEIPT_UNREADABLE" for row in listed[key]))
        for identifier in ("success", "rejected"):
            with self.assertRaises(ApiError):
                self.api("operation", operationId=identifier)

    def test_missing_stage_partial_details_and_foreign_terminal_record_cannot_authorize_retry(self):
        from providers.api.upload_history import check_pending

        self.receipt("partial", results=[{"path": "a"}], paths=["a"])
        self.receipt("absent", paths=["b"])
        self.receipt("malformed", results=[{"stage": "UNKNOWN", "path": ["c"]}])
        self.store._receipt({"operationId": "foreign", "kind": "upload", "stage": "REMOTE_READBACK_VERIFIED",
                             "workspaceKey": "projects.different"})
        self.store._receipt({"operationId": "missing", "kind": "upload", "paths": ["c"]})
        self.receipt("legacy", "module-parameter-upload", "UNKNOWN", paths=["legacy"])
        rows = self.api("history", pendingOnly=True)["pendingUploads"]
        self.assertEqual({row["operationId"] for row in rows}, {"partial","absent","malformed","foreign","missing","legacy"})
        self.assertEqual(self.api("status", summaryOnly=True)["unverifiedUploadCount"], len(rows))
        with self.assertRaisesRegex(ApiError, "核对"):
            check_pending(self.store, ["a"])
        for identifier in ("absent","partial","malformed","missing"):
            before = self.store.operation(identifier)
            with patch("providers.api.cli.client_for"), self.assertRaises(ApiError):
                self.api("verify-upload", operationId=identifier)
            self.assertEqual(self.store.operation(identifier), before)

    def test_verified_and_pending_files_in_one_batch_keep_separate_availability(self):
        from providers.api.upload_history import check_pending

        self.receipt("batch", results=[{"stage":"REMOTE_READBACK_VERIFIED","path":"a"},
                                        {"stage":"UNKNOWN","path":"b"}], paths=["a","b"])
        check_pending(self.store, ["a"])
        with self.assertRaisesRegex(ApiError, "batch"):
            check_pending(self.store, ["b"])

    def test_malformed_results_are_visible_as_invalid_in_recent_and_direct_lookup(self):
        for name, data in (("notList", {}), ("lost", []), ("noStage", [{"path":"x"}]),
                           ("wrongType", ["malformed"]), ("duplicate", [{"path":"x","stage":"UNKNOWN"}]*2)):
            self.receipt(name, paths=["x"], results=data)
        listing = self.api("history", includePending=True)
        self.assertEqual(len(listing["pendingUploads"]), 5)
        for record in listing["operations"]:
            with self.subTest(name=record["operationId"]):
                self.assertEqual(record["stage"], "RECEIPT_UNREADABLE")
                with self.assertRaisesRegex(ApiError, "回执"):
                    self.api("operation", operationId=record["operationId"])

    def test_lost_record_only_blocks_when_submission_artifacts_survive(self):
        from providers.api.upload_history import check_pending

        for name, artifact in [("local", "before-a.txt"), ("source", "submitted-a.txt"), ("reply", "accepted-a.txt"),
                               ("native", "submitted-native-a.json"), ("parameter", "submitted-b.json")]:
            folder = self.root / name
            folder.mkdir(parents=True)
            (folder / artifact).write_text("fixture")
        pending = self.api("history", pendingOnly=True)["pendingUploads"]
        self.assertEqual({item["operationId"] for item in pending}, {"source", "native", "parameter", "reply"})
        self.assertTrue(all(item["stage"] == "RECEIPT_UNREADABLE" for item in pending))
        self.assertEqual(self.api("status")["unverifiedUploadCount"], 4)
        with self.assertRaisesRegex(ApiError, "不能重新上传"):
            check_pending(self.store, ["other"])
        for item in pending:
            with self.assertRaisesRegex(ApiError, "回执"):
                self.api("operation", operationId=item["operationId"])

    def test_module_latches_without_receipts_stay_visible_and_do_not_duplicate_pending_saves(self):
        from common.team_governance import _collect_pending_operations
        from providers.api.module_parameter_upload import pending_file
        from providers.api.upload_history import check_pending

        self.receipt("save", "module-upload", results=[{"path":"first", "stage":"UNKNOWN"}], paths=["first"])
        for name, identifier in (("first","save"), ("second","missing"), ("third","missing")):
            latch = pending_file(self.workspace, name)
            latch.parent.mkdir(parents=True, exist_ok=True)
            latch.write_text(json.dumps({"operationId":identifier, "workspaceKey":self.workspace["workspaceKey"]}))
        broken = pending_file(self.workspace, "bad")
        broken.write_bytes(b"{")
        folder = self.root / "lost"
        folder.mkdir()
        (folder / "submitted-example.txt").write_text("fixture")
        expected = {"save","missing","lost",broken.stem}
        pending = self.api("history", pendingOnly=True)["pendingUploads"]
        self.assertCountEqual([row["operationId"] for row in pending], expected)
        self.assertEqual(self.api("status", summaryOnly=True)["unverifiedUploadCount"], len(expected))
        summary = _collect_pending_operations(self.workspace)
        self.assertCountEqual([row["operationId"] for row in summary["items"]], expected)
        with self.assertRaisesRegex(ApiError, "不能重新上传"):
            check_pending(self.store, ["second"])
        self.assertTrue(broken.exists())

    def test_unrecognized_stages_and_inconsistent_details_do_not_enable_retry(self):
        from providers.api.upload_history import check_pending

        self.receipt("future", stage="WRITE_DISPATCHED", paths=["a"])
        self.receipt("unknownRow", paths=["b"], results=[{"path":"b", "stage":"WRITE_DISPATCHED"}])
        self.receipt("wrongPath", paths=["c"], results=[{"path":"d", "stage":"REMOTE_READBACK_VERIFIED"}])
        self.receipt("duplicate", paths=["e"], results=[{"path":"e", "stage":"FAILED"}] * 2)
        self.receipt("legacy", stage="UNKNOWN", paths=["early"])
        old = self.api("operation", operationId="legacy")
        self.assertEqual(old["stage"], "UNKNOWN")
        self.assertFalse(old["complete"])
        self.assertFalse(old["mutationRetried"])
        items = self.api("history", pendingOnly=True)["pendingUploads"]
        self.assertEqual({item["operationId"] for item in items},
                         {"future", "unknownRow", "wrongPath", "duplicate", "legacy"})
        with self.assertRaisesRegex(ApiError, "不能重新上传"):
            check_pending(self.store, ["unrelated"])
        for identifier in ("future", "unknownRow", "wrongPath", "duplicate"):
            with patch("providers.api.cli.client_for"), self.assertRaisesRegex(ApiError, "明细"):
                self.api("verify-upload", operationId=identifier)
