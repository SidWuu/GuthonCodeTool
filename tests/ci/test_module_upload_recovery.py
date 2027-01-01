"""Only the original operation may close an interrupted parameter save."""

import base64
from contextlib import closing
import json
import sqlite3
from unittest.mock import patch
from urllib.parse import unquote

from common import gusen_hub
from providers.api import module_parameter_upload as publication
from providers.api.client import ApiError
from providers.api.module_parameters import snapshot_file
from providers.api.store import ApiStore, digest
from test_provider_regressions import WorkspaceCase


class ModuleUploadRecoveryTest(WorkspaceCase):
    session = {"userId": "fixture"}
    root_url = "https://fixture.invalid/guthon"

    def request(self, path, *, form):
        if path.endswith("/getCheckOutList.htm"):
            return [{**self.identity, "checkOutUserId": self.session["userId"]}]
        if path.endswith("/getConfig.htm"):
            self.assertEqual(form, self.identity)
            if self.offline:
                raise ApiError("API_CONNECTION_FAILED", "disconnected")
            return self.detail
        if path.endswith("/saveConfigContext.htm"):
            self.saved += 1
            self.detail["data"] = json.loads(base64.b64decode(unquote(form["json"])))
            if self.interrupt:
                self.offline = True
                raise ApiError("API_CONNECTION_FAILED", "no response")
            return {}
        self.fail("Unexpected platform request " + path)

    def setUp(self):
        super().setUp()
        self.workspace = self.register("api")
        self.tool("api", key=self.workspace["workspaceKey"], args=["configure"], payload={
            "serverUrl": self.root_url, "systemIds": ["S1"], "dataSourceIds": ["D1"],
            "allSystems": False, "includeProjectFiles": False,
        })
        self.workspace = gusen_hub.resolve_workspace(gusen_hub.load_config(), self.workspace["workspaceKey"])
        self.saved = 0
        self.offline = self.interrupt = False
        self.identity = {"systemId": "S1", "configId": "A"}
        self.detail = {"bean": self.identity, "data": {"a": 1}, "template": {"version": 1}}
        self.store = ApiStore(self.workspace)
        item = snapshot_file(self.detail, "S1", "A", "D1")
        self.store.publish([item])
        self.path = item.path
        (self.store.root / item.path).write_text(item.content.replace('"a": 1', '"a": 2'), encoding="utf-8")
        plan = publication.prepare(self.workspace, self, {"paths": [self.path]})
        self.identifier = plan["planId"]
        self.payload = {"confirm": True, "planId": self.identifier, "planHash": plan["planHash"]}

    def upload(self):
        return publication.upload(self.workspace, self, self.payload)

    def verify(self):
        return publication.verify(self.workspace, self, {"operationId": self.identifier})

    def pending(self):
        from providers.api.upload_history import pending_uploads
        return [item["operationId"] for item in pending_uploads(self.store)]

    def replace_data(self, value):
        target = self.store.root / self.path
        target.write_bytes(target.read_bytes().replace(b'"a": 2', b'"a": ' + json.dumps(value).encode()))
        plan = publication.prepare(self.workspace, self, {"paths": [self.path]})
        self.identifier = plan["planId"]
        self.payload = {"confirm": True, "planId": self.identifier, "planHash": plan["planHash"]}
        return plan

    def test_wrong_platform_cannot_accept_an_existing_plan(self):
        self.root_url = "https://other.invalid/guthon"
        with patch.object(self, "request", side_effect=AssertionError("wrong remote")):
            with self.assertRaises(ApiError) as caught:
                self.upload()
        self.assertEqual(caught.exception.code, "API_IDENTITY_MISMATCH")
        self.assertEqual(self.saved, 0)

    def test_readonly_change_during_final_check_prevents_saving(self):
        call = self.request
        reads = 0

        def restrict(path, **kwargs):
            nonlocal reads
            if path.endswith("/getConfig.htm"):
                reads += 1
                if reads == 2:
                    with closing(sqlite3.connect(self.store.path)) as conn, conn:
                        conn.execute("UPDATE source SET readonly=1 WHERE path=?", (self.path,))
            return call(path, **kwargs)

        with patch.object(self, "request", side_effect=restrict):
            result = self.upload()
        self.assertFalse(result["complete"])
        self.assertEqual(result["results"][0]["code"], "API_SOURCE_STALE")
        self.assertEqual(self.saved, 0)
        self.assertEqual(json.loads(self.store.read(self.path)["content"])["data"], {"a": 2})

    def test_numeric_equivalence_keeps_type_and_exact_precision_in_nested_objects(self):
        from providers.api.module_parameter_editor import parse_json, same_data_value

        def same(left, right):
            return same_data_value(parse_json('{"nested":[' + left + ']}'), parse_json('{"nested":[' + right + ']}'))

        self.assertTrue(same("1", "1.00"))
        self.assertTrue(same("9007199254740993", "9007199254740993.00"))
        self.assertFalse(same("9007199254740993.01", "9007199254740993.02"))
        self.assertFalse(same("0", "false"))
        self.assertFalse(same("true", "1.00"))

    def test_interrupt_before_first_snapshot_leaves_verifiable_unsent_receipt(self):
        with patch.object(publication, "atomic_text", side_effect=OSError("snapshot disk full")):
            with self.assertRaisesRegex(OSError, "disk full"):
                self.upload()
        self.assertEqual(self.pending(), [self.identifier])
        with patch.object(self, "request", side_effect=AssertionError("unexpected remote call")):
            recovered = self.verify()
        self.assertEqual(recovered["results"][0]["stage"], "NOT_PERFORMED")
        self.assertFalse(recovered["mutationRetried"])
        self.assertFalse(recovered["complete"])
        self.assertEqual(self.pending(), [])
        self.assertEqual(self.saved, 0)

    def test_prepared_does_not_override_a_conflicting_dispatch_flag(self):
        self.interrupt = True
        operation = self.upload()
        operation["results"][0]["stage"] = "PREPARED"
        self.store._receipt(operation)
        with self.assertRaisesRegex(ApiError, "核对"):
            self.verify()
        self.assertEqual(self.pending(), [self.identifier])
        self.assertTrue(publication.pending_file(self.workspace, self.path).exists())
        self.assertEqual(self.saved, 1)

    def test_local_failure_after_save_keeps_proof_and_rechecks_only_original_submission(self):
        with patch.object(ApiStore, "publish", side_effect=OSError("fixture full disk")):
            result = self.upload()
        self.assertFalse(result["complete"])
        self.assertEqual(result["results"][0]["stage"], "REMOTE_VERIFIED_LOCAL_PENDING")
        self.assertEqual(self.pending(), [self.identifier])
        self.assertEqual(self.upload()["operationId"], self.identifier)
        self.detail["data"] = {"a": 3}
        self.assertFalse(self.verify()["complete"])
        self.assertEqual(json.loads(self.store.baseline(self.path))["data"], {"a": 1})
        self.detail["data"] = {"a": 2}
        recovered = self.verify()
        self.assertFalse(recovered["mutationRetried"])
        self.assertEqual(recovered["stage"], "REMOTE_READBACK_VERIFIED")
        self.assertEqual(self.pending(), [])
        self.assertEqual(self.saved, 1)

    def test_missing_module_result_preserves_snapshot_or_reservation_and_blocks_verify(self):
        from providers.api.upload_history import check_pending
        from providers.api.sync import get_operation

        self.interrupt = True
        original = self.upload()
        self.offline = False
        operation = self.store.operation(self.identifier)
        operation["paths"].insert(0, "done")
        operation["results"] = [{"path":"done", "stage":"REMOTE_READBACK_VERIFIED"}]
        self.store._receipt(operation)
        folder = self.store.directory / "operations" / self.identifier
        snapshot = folder / ("submitted-" + digest(self.path) + ".json")
        marker = publication.pending_file(self.workspace, self.path)
        for artifact in (marker, snapshot):
            with self.subTest(removed=artifact.name):
                content = artifact.read_bytes()
                artifact.unlink()
                try:
                    self.assertEqual(self.pending(), [self.identifier])
                    detail = next(r for r in self.store.history() if r["operationId"] == self.identifier)
                    self.assertEqual(detail["stage"], "RECEIPT_UNREADABLE")
                    with self.assertRaisesRegex(ApiError, "不能重新上传"):
                        check_pending(self.store, [self.path])
                    with self.assertRaisesRegex(ApiError, "明细"):
                        get_operation(self.workspace, self.identifier)
                    with patch.object(self, "request", side_effect=AssertionError("unexpected request")):
                        with self.assertRaisesRegex(ApiError, "明细"):
                            self.verify()
                    self.assertEqual(self.store.operation(self.identifier), operation)
                finally:
                    artifact.write_bytes(content)
        self.store._receipt(original)
        self.assertTrue(self.verify()["complete"])
        self.assertEqual(self.saved, 1)

    def test_verified_module_with_local_failure_keeps_the_same_summary_across_reads(self):
        from providers.api.sync import get_operation

        self.interrupt = True
        self.upload()
        self.offline = False
        with patch.object(ApiStore, "publish", side_effect=OSError("disk full")):
            for _ in range(2):
                result = self.verify()
                row = result["results"][0]
                self.assertEqual(row["stage"], "REMOTE_VERIFIED_LOCAL_PENDING")
                self.assertTrue(row["remoteDataVerified"])
                for record in (result, self.upload(), get_operation(self.workspace, self.identifier),
                               next(r for r in self.store.history() if r["operationId"] == self.identifier)):
                    self.assertFalse(record["complete"])
                    for key in ("platformResult", "readbackStatus", "receiptStatus", "localWrite"):
                        self.assertEqual(record[key], row[key])
                self.assertEqual(self.pending(), [self.identifier])
        self.assertTrue(self.verify()["complete"])
        direct = get_operation(self.workspace, self.identifier)
        self.assertEqual(direct["localWrite"], "VERIFIED")
        self.assertEqual(direct["receiptStatus"], "VERIFIED")
        self.assertEqual(self.pending(), [])
        self.assertEqual(self.saved, 1)

    def test_index_failure_preserves_verified_receipt_and_can_be_repaired(self):
        with patch("providers.api.index.update", side_effect=sqlite3.OperationalError("full")):
            result = self.upload()
        self.assertEqual(result["operationId"], self.identifier)
        self.assertEqual(result["stage"], "REMOTE_READBACK_VERIFIED")
        self.assertFalse(result["index"]["complete"])
        self.assertFalse(result["complete"])
        self.assertEqual(self.pending(), [])
        self.assertEqual(self.upload()["index"], result["index"])
        self.assertTrue(self.verify()["complete"])
        self.assertEqual(self.saved, 1)

    def test_verify_rejects_a_rebound_module_before_contacting_the_new_object(self):
        self.interrupt = True
        pending = self.upload()
        self.offline = False
        with closing(sqlite3.connect(self.store.path)) as conn, conn:
            conn.execute("UPDATE source SET metadata=json_set(metadata,'$.configId','B') WHERE path=?", (self.path,))
        with patch.object(self, "request", return_value=self.detail) as request:
            with self.assertRaises(ApiError) as error:
                self.verify()
            self.assertEqual(error.exception.code, "API_IDENTITY_MISMATCH")
            request.assert_not_called()
        self.assertEqual(self.store.operation(self.identifier), pending)
        self.assertEqual(self.pending(), [self.identifier])
        self.assertEqual(self.saved, 1)

    def test_disconnect_and_missing_attempt_flag_do_not_silently_clear_a_save(self):
        self.interrupt = True
        result = self.upload()
        self.assertEqual(result["results"][0]["stage"], "UNKNOWN")
        self.offline = False
        missing = self.store.operation(self.identifier)
        del missing["results"][0]["saveAttempted"]
        self.store._receipt(missing)
        with self.assertRaises(ApiError):
            self.verify()
        self.assertEqual(self.pending(), [self.identifier])
        self.store._receipt(result)
        self.assertTrue(self.verify()["complete"])
        self.assertEqual(self.pending(), [])
        self.assertEqual(self.saved, 1)

    def test_already_remote_is_rechecked_before_accepting_it(self):
        self.detail["data"] = {"a": 2}
        plan = publication.prepare(self.workspace, self, {"paths": [self.path]})
        self.assertTrue(plan["items"][0]["alreadyRemote"])
        self.payload = {"confirm": True, "planId": plan["planId"], "planHash": plan["planHash"]}
        original = self.request
        reads = 0

        def change_between_reads(path, **kwargs):
            nonlocal reads
            if path.endswith("/getConfig.htm"):
                reads += 1
                if reads == 2:
                    self.detail["data"] = {"a": 3}
            return original(path, **kwargs)

        with patch.object(self, "request", side_effect=change_between_reads):
            result = self.upload()
        self.assertFalse(result["complete"])
        self.assertEqual(result["results"][0]["code"], "API_MODULE_REMOTE_CHANGED")
        self.assertEqual(json.loads(self.store.read(self.path)["content"])["data"], {"a": 2})
        self.assertEqual(self.saved, 0)

    def test_bad_module_marker_never_becomes_an_unhandled_json_exception(self):
        marker = publication.pending_file(self.workspace, self.path)
        marker.parent.mkdir(parents=True, exist_ok=True)
        for content in ("{", "null", "{}", '{"operationId":42}'):
            marker.write_text(content)
            with self.assertRaisesRegex(ApiError, "核对"):
                publication.prepare(self.workspace, self, {"paths":[self.path]})
            self.assertEqual(marker.read_text(),content)
        self.assertEqual(self.saved,0)

    def test_module_preview_and_recovery_distinguish_booleans_from_numbers(self):
        plan = self.replace_data(True)
        self.assertFalse(plan["items"][0]["alreadyRemote"])
        self.interrupt = True
        self.assertFalse(self.upload()["complete"])
        self.offline = False
        self.detail["data"] = {"a": 1}
        self.assertFalse(self.verify()["complete"])
        self.assertEqual(self.pending(), [self.identifier])
        self.detail["data"] = {"a": True}
        self.assertTrue(self.verify()["complete"])
        self.assertEqual(self.saved, 1)

    def test_boolean_normalization_is_not_a_successful_readback(self):
        call = self.request

        def normalize(path, **kwargs):
            response = call(path, **kwargs)
            if path.endswith("/saveConfigContext.htm"):
                self.detail["data"] = {"a": 0}
            return response

        self.replace_data(False)
        with patch.object(self, "request", side_effect=normalize):
            receipt = self.upload()
        self.assertFalse(receipt["complete"])
        self.assertEqual(self.pending(), [self.identifier])
        self.assertIs(json.loads((self.store.root / self.path).read_bytes())["data"]["a"], False)
        self.assertEqual(self.saved, 1)

    def test_module_template_boolean_cannot_replace_an_integer(self):
        target = self.store.root / self.path
        target.write_bytes(target.read_bytes().replace(b'"version": 1', b'"version": true'))
        with self.assertRaises(ApiError) as caught:
            publication.prepare(self.workspace, self, {"paths": [self.path]})
        self.assertEqual(caught.exception.code, "API_MODULE_PROTECTED_FIELDS")
        self.assertEqual(self.saved, 0)

    def test_original_crlf_and_unicode_survive_recovery_without_replay(self):
        target = self.store.root / self.path
        text = target.read_bytes().decode("utf-8").replace('"a": 2', '"a": "保留"').replace("\n", "\r\n")
        target.write_bytes(text.encode("utf-8"))
        plan = publication.prepare(self.workspace, self, {"paths": [self.path]})
        self.identifier = plan["planId"]
        self.payload = {"confirm": True, "planId": self.identifier, "planHash": plan["planHash"]}
        self.interrupt = True
        self.assertFalse(self.upload()["complete"])
        self.offline = False
        self.assertTrue(self.verify()["complete"])
        self.assertEqual(self.saved, 1)
        self.assertEqual(self.pending(), [])

    def test_missing_snapshot_cannot_clear_a_real_save(self):
        self.interrupt = True
        self.assertFalse(self.upload()["complete"])
        self.offline = False
        folder = self.store.directory / "operations" / self.identifier
        next(folder.glob("submitted-*.json")).unlink()
        with self.assertRaisesRegex(ApiError, "快照"):
            self.verify()
        self.assertEqual(self.saved, 1)
        self.assertEqual(self.pending(), [self.identifier])
