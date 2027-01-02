"""Recovery using a newly created procedure with a real, non-empty starter script."""

from copy import deepcopy
from unittest.mock import patch
import base64
import json
from urllib.parse import unquote, urlencode

from providers.api import cli
from providers.api.client import ApiError
from providers.api.store import ApiStore, digest
from test_api_pull import PullPlatform
from test_provider_regressions import WorkspaceCase


INFO = "/develop/procedure/admin/getFunInfo.htm"
SAVE = "/develop/procedure/admin/saveFunScript.htm"
TEMPLATE = "// 平台初始模板\n#return('new')\n"
EDIT = "#return('提交候选')\r\n"


class ProcedureRecoveryTest(WorkspaceCase):
    def setUp(self):
        super().setUp()
        self.workspace = self.register("api")
        self.key = self.workspace["workspaceKey"]
        self.remote = PullPlatform()
        self.remote.session = {"userId": "owner"}
        self.fun = self.remote.functions["first"]
        self.fun.update(funScript=TEMPLATE, procedureId="P1", isTran=0, isReturn=1)
        self.posts = []
        self.native = None
        self.after_save = None
        self.original_request = self.remote.request
        self.remote.request = self.request
        self.enterContext(patch.object(cli, "client_for", return_value=self.remote))
        self.api("configure", serverUrl=self.remote.root_url, systemIds=["S1"], dataSourceIds=["D1"],
                 allSystems=False, includeProjectFiles=False)
        self.store = ApiStore(self.workspace)
        self.path = "datasources/D1/procedures/fixture/first.gss"
        self.op = "c" * 32

    def api(self, action, **payload):
        return self.tool("api", key=self.key, args=[action], payload=payload)

    def request(self, endpoint, params=None, *, form=None):
        if endpoint == INFO:
            self.assertEqual(form, {"procedureId": "P1", "funId": "first"})
            return {"bean": dict(self.fun if self.native is None else self.native)}
        if endpoint == SAVE:
            self.posts.append((endpoint, dict(form)))
            bean = self.fun if self.native is None else self.native
            self.assertEqual(form["versionMac"], "" if "versionMac" in bean else "undefined")
            self.assertEqual(form["flag"], 0)
            self.assertEqual(form["isBase64"], 1)
            self.assertEqual((form["procedureId"], form["funId"]), ("P1", "first"))
            value = json.loads(base64.b64decode(unquote(form["funScript"])).decode())
            self.assertEqual(value, {"script": EDIT})
            if self.after_save:
                return self.after_save()
            self.fun.update(versionMac="v1", funScript=value["script"])
            return {"version": "v1"}
        if "/upload/" in endpoint:
            self.posts.append((endpoint, dict(form)))
            raise ApiError("API_CONNECTION_FAILED", "offline")
        return self.original_request(endpoint, params, form=form)

    def setup_edit(self, *, version=None, pending=True):
        if version is not None:
            self.fun["versionMac"] = version
        self.api("pull")
        (self.store.root / self.path).write_bytes(EDIT.encode())
        if not pending:
            return
        record = {
            "operationId": self.op, "workspaceKey": self.key, "kind": "upload", "stage": "PARTIAL",
            "serverUrl": self.remote.root_url, "paths": ["done", self.path, "not-sent"],
            "results": [{"path": "done", "stage": "REMOTE_READBACK_VERIFIED"}, {
                "path": self.path, "stage": "UNKNOWN", "code": "API_REMOTE_RESULT_UNKNOWN",
                "platformResult": "UNKNOWN", "receiptStatus": "UNKNOWN", "readbackStatus": "UNKNOWN",
                "beforeHash": digest(TEMPLATE), "submittedHash": digest(EDIT), "localWrite": "NOT_STARTED",
            }],
        }
        self.store._receipt(record)
        self.folder = self.store.directory / "operations" / self.op
        self.snapshot = self.folder / ("submitted-" + digest(self.path) + ".txt")
        self.snapshot.write_bytes(EDIT.encode())

    def reviewed(self):
        row = self.api("read", path=self.path, forUpload=True)
        return dict(operationId="b"*32, paths=[self.path], expectedHashes={self.path: row["sourceHash"]},
                    reviewHashes={self.path: row["reviewHash"]}, confirm=True, initialProcedurePaths=[self.path])

    def test_verify_unversioned_template_then_new_review_does_not_replay_old_batch(self):
        self.setup_edit()
        seen = self.api("verify-upload", operationId=self.op)
        self.assertEqual(seen["results"][1]["stage"], "FIRST_SAVE_READY")
        self.assertFalse(seen["complete"])
        self.assertFalse(seen["mutationRetried"])
        self.assertEqual(len(seen["results"]), 2)
        self.assertEqual(self.store.baseline(self.path), TEMPLATE)
        self.assertEqual(self.api("status", changesOnly=True)["summary"]["uploadableCount"], 1)
        self.assertFalse(self.posts)
        self.assertEqual(self.api("verify-upload", operationId=self.op)["results"][1]["stage"], "FIRST_SAVE_READY")
        with self.assertRaises(ApiError):
            self.api("upload", confirm=True, paths=[self.path])
        self.assertFalse(self.posts)
        payload = self.reviewed()
        result = self.api("upload-reviewed", **payload)
        self.assertTrue(result["complete"])
        self.assertEqual(self.store.baseline(self.path), EDIT)
        self.assertEqual(self.store.read(self.path)["metadata"]["versionMac"], "v1")
        self.assertEqual([p for p, _ in self.posts], [SAVE])
        self.assertTrue(self.api("upload-reviewed", **payload)["complete"])
        self.assertEqual(len(self.posts), 1)
        self.assertEqual(self.snapshot.read_bytes(), EDIT.encode())

    def test_initial_save_without_previous_attempt_handles_omitted_null_and_explicit_empty_versions(self):
        self.setup_edit(pending=False)
        self.fun["versionMac"] = None
        self.native = {**self.fun, "versionMac": ""}
        def save():
            self.native = None
            self.fun.update(versionMac="v1", funScript=EDIT)
        self.after_save = save
        payload = self.reviewed()
        self.assertTrue(self.api("upload-reviewed", **payload)["complete"])
        self.assertEqual(len(self.posts), 1)

    def test_native_save_form_matches_editor_for_missing_null_and_empty_version(self):
        from providers.api import procedure_save
        from providers.api.download import source_file
        self.setup_edit(pending=False)
        current = self.store.read(self.path)
        incoming = source_file(self.path, TEMPLATE, "procedure", current["metadata"])
        for fields, expected in [({}, "undefined"), ({"versionMac": None}, ""), ({"versionMac": ""}, "")]:
            with self.subTest(fields=fields):
                self.native = {**self.fun, **fields}
                form = procedure_save.first_save_form(self.remote, current, incoming)
                self.assertEqual(urlencode(form),
                                 "procedureId=P1&funId=first&funScript="
                                 "eyJzY3JpcHQiOiIjcmV0dXJuKCfmj5DkuqTlgJnpgIknKVxyXG4ifQ%253D%253D"
                                 "&isBase64=1&flag=0&versionMac=" + expected)
        self.assertFalse(self.posts)

    def test_existing_reviewed_client_can_finish_first_save_without_a_new_parameter(self):
        self.setup_edit()
        receipt = self.store.operation(self.op)
        receipt["results"][1]["dispatchStatus"] = "DISPATCHED"
        self.store._receipt(receipt)
        self.assertEqual(self.api("verify-upload", operationId=self.op)["results"][1]["stage"], "FIRST_SAVE_READY")
        self.assertFalse(self.api("history", pendingOnly=True)["pendingUploads"])
        saved = self.store.operation(self.op)["results"][1]["resolution"]["original"]
        self.assertEqual(saved["dispatchStatus"], "DISPATCHED")
        payload = self.reviewed()
        del payload["initialProcedurePaths"]
        self.assertTrue(self.api("upload-reviewed", **payload)["complete"])
        self.assertEqual([url for url, _ in self.posts], [SAVE])
        self.assertTrue(self.api("upload-reviewed", **payload)["complete"])
        self.assertEqual(len(self.posts), 1)

    def test_first_save_is_available_through_normal_mcp_source_review(self):
        from common import gusen_hub
        from providers.api import index, mcp_server
        self.setup_edit(pending=False)
        workspace = gusen_hub.resolve_workspace(gusen_hub.load_config(), self.key)
        read = index.read_source(workspace, self.path, for_upload=True)
        self.assertTrue(read["initialProcedure"])
        self.assertNotIn("initialProcedure", index.read_source(workspace, self.path))
        schema = next(tool["inputSchema"] for tool in mcp_server.SOURCE_UPLOAD_TOOLS if tool["name"] == "upload_sources")
        self.assertIn("initialProcedurePaths", schema["properties"])
        self.assertNotIn("initialProcedurePaths", schema["required"])
        self.assertEqual(read["reviewHash"], self.reviewed()["reviewHashes"][self.path])
        self.assertFalse(self.posts)

    def test_generated_download_header_is_not_part_of_native_editor_script(self):
        template = ("/**\r\n * @functionId first\r\n * --$$$--end-line--$$$--\r\n"
                    " * @config\r\n *    {\"isReturn\":1,\"inTran\":0,\"params\":[]}\r\n */\n"
                    "@DECLARE_PROCEDURE first()\n")
        body = "// 中文 + % /\r\n" * 1800 + "return 1;\n"
        self.fun["funScript"] = template
        self.setup_edit(pending=False)
        self.native = {k: v for k, v in self.fun.items() if k != "funScript"}
        (self.store.root / self.path).write_bytes((template + body).encode())
        received = []
        def native_save(url, *args, form=None, **kwargs):
            if url != SAVE:
                return self.request(url, *args, form=form, **kwargs)
            self.assertEqual(form["flag"], 0)
            self.assertEqual(form["versionMac"], "undefined")
            script = json.loads(base64.b64decode(unquote(form["funScript"])))["script"]
            received.append(script)
            self.fun.update(versionMac="v1", funScript=template + script)
            return {"version": "v1"}
        self.remote.request = native_save
        result = self.api("upload-reviewed", **self.reviewed())
        self.assertTrue(result["complete"])
        self.assertEqual(len(received), 1)
        self.assertEqual(received[0], body)
        self.assertEqual(self.store.baseline(self.path), template + body)

    def test_edited_download_declaration_is_never_silently_discarded(self):
        template = "/** --$$$--end-line--$$$-- */\n@DECLARE_PROCEDURE first()\n"
        self.fun["funScript"] = template
        self.setup_edit(pending=False)
        self.native = {k: v for k, v in self.fun.items() if k != "funScript"}
        changed = template.replace("first()", "first($arg)") + EDIT
        (self.store.root / self.path).write_bytes(changed.encode())
        result = self.api("upload-reviewed", **self.reviewed())
        self.assertEqual(result["results"][0]["code"], "API_SOURCE_STALE")
        self.assertEqual(self.store.read(self.path)["content"], changed)
        self.assertFalse(self.posts)

    def test_new_function_with_download_template_and_no_native_script_field(self):
        self.setup_edit()
        self.native = {k: v for k, v in self.fun.items() if k != "funScript"}
        checked = self.api("verify-upload", operationId=self.op)
        self.assertEqual(checked["results"][1]["stage"], "FIRST_SAVE_READY")
        self.assertFalse(self.posts)
        self.assertEqual(self.store.baseline(self.path), TEMPLATE)
        self.assertEqual(self.snapshot.read_bytes(), EDIT.encode())
        self.assertTrue(self.api("upload-reviewed", **self.reviewed())["complete"])
        self.assertEqual([url for url, _ in self.posts], [SAVE])
        self.assertEqual(self.store.read(self.path)["metadata"]["versionMac"], "v1")

    def test_omitted_script_requires_matching_unversioned_native_identity_and_mode(self):
        self.setup_edit()
        for change in ({"versionMac": "v9"}, {"isReturn": 0}, {"prodScript": "parent"},
                       {"funScript": ""}, {"procedureId": None}, {"checkOutUserId": "other"}):
            with self.subTest(change=change):
                self.native = {**self.fun, **change}
                if "funScript" not in change:
                    del self.native["funScript"]
                self.assertEqual(self.api("verify-upload", operationId=self.op)["results"][1]["stage"], "UNKNOWN")
        self.assertFalse(self.posts)

    def test_versioned_missing_script_never_offers_manual_resolution(self):
        self.setup_edit(version="v7")
        self.native = {k: v for k, v in self.fun.items() if k != "funScript"}
        review = self.api("review-upload", operationId=self.op, path=self.path)
        self.assertFalse(review["canResolve"])
        self.assertFalse(self.posts)

    def test_no_release_if_evidence_or_target_is_ambiguous(self):
        self.setup_edit()
        saved = self.store.operation(self.op)
        for field, change in [
            ("versionMac", "other"), ("funScript", "changed"), ("checkOutUserId", "other"),
            ("isInhert", "1"), ("procedureId", "P2"), ("funId", "other"), ("isTran", 1),
            ("funScript", None), ("versionMac", False),
        ]:
            with self.subTest(field=field, value=change):
                self.store._receipt(saved)
                self.native = {**self.fun, field: change}
                result = self.api("verify-upload", operationId=self.op)
                self.assertEqual(result["results"][1]["stage"], "UNKNOWN")
                self.assertEqual(self.api("status")["unverifiedUploadCount"], 1)
        self.native = None
        for field, value in [("acceptedHash", digest(EDIT)), ("code", "API_UPLOAD_READBACK_MISMATCH"),
                             ("beforeHash", digest("another")), ("submittedHash", digest("another"))]:
            with self.subTest(field=field):
                record = deepcopy(saved)
                record["results"][1][field] = value
                self.store._receipt(record)
                self.assertEqual(self.api("verify-upload", operationId=self.op)["results"][1]["stage"], "UNKNOWN")
        self.store._receipt(saved)
        self.snapshot.write_bytes(b"wrong")
        self.assertEqual(self.api("verify-upload", operationId=self.op)["results"][1]["stage"], "UNKNOWN")
        self.assertFalse(self.posts)

    def test_missing_parent_in_function_detail_is_checked_against_the_native_catalog(self):
        self.setup_edit()
        self.native = {k: v for k, v in self.fun.items() if k != "procedureId"}
        parents = [{"procedureId": "P1", "procedureAliasId": "fixture"}]
        functions = [{"funId": "first"}]
        def catalog(endpoint, *args, form=None, **kwargs):
            if endpoint.endswith("/getProcTree.htm"):
                self.assertEqual(form, {"dataSourceId": "D1"})
                return {"list": parents}
            if endpoint.endswith("/getFunList.htm"):
                self.assertEqual(form, {"procedureId": "P1"})
                return {"list": functions}
            return self.request(endpoint, *args, form=form, **kwargs)
        self.remote.request = catalog
        for entries in (parents, functions):
            entries.append(dict(entries[0]))
            self.assertEqual(self.api("verify-upload", operationId=self.op)["results"][1]["stage"], "UNKNOWN")
            entries.pop()
        self.assertEqual(self.api("verify-upload", operationId=self.op)["results"][1]["stage"], "FIRST_SAVE_READY")
        self.assertFalse(self.posts)
        self.assertTrue(self.api("upload-reviewed", **self.reviewed())["complete"])
        self.assertEqual(len(self.posts), 1)

    def test_receipt_modified_while_reading_cannot_be_replaced_by_the_earlier_result(self):
        self.setup_edit()
        def interrupt(endpoint, *args, **kwargs):
            if endpoint == INFO:
                changed = self.store.operation(self.op)
                changed["results"][1]["acceptedVersion"] = "v2"
                self.store._receipt(changed)
            return self.request(endpoint, *args, **kwargs)
        self.remote.request = interrupt
        with self.assertRaisesRegex(ApiError, "回执已变化"):
            self.api("verify-upload", operationId=self.op)
        self.assertEqual(self.store.operation(self.op)["results"][1]["acceptedVersion"], "v2")
        self.assertFalse(self.posts)

    def test_first_save_never_falls_back_to_second_write_after_lost_response(self):
        self.setup_edit(pending=False)
        def failed():
            raise ApiError("API_CONNECTION_FAILED", "timeout")
        self.after_save = failed
        result = self.api("upload-reviewed", **self.reviewed())
        self.assertEqual(result["results"][0]["stage"], "UNKNOWN")
        self.assertEqual(len(self.posts), 1)
        verified = self.api("verify-upload", operationId=result["operationId"])
        self.assertEqual(verified["results"][0]["saveError"], "API_CONNECTION_FAILED")
        self.assertFalse(verified["complete"])
        self.assertEqual(verified["results"][0]["stage"], "FIRST_SAVE_READY")
        self.assertEqual(len(self.posts), 1)

    def test_first_save_acknowledgement_requires_matching_version_and_never_unlocks_on_old_template(self):
        self.setup_edit(pending=False)
        self.after_save = lambda: {"version": "v2"}
        result = self.api("upload-reviewed", **self.reviewed())
        operation = result["operationId"]
        self.assertEqual(result["results"][0]["stage"], "UNKNOWN")
        self.assertEqual(self.api("verify-upload", operationId=operation)["results"][0]["stage"], "UNKNOWN")
        self.fun.update(funScript=EDIT, versionMac="v1")
        self.assertEqual(self.api("verify-upload", operationId=operation)["results"][0]["stage"], "UNKNOWN")
        self.fun.update(versionMac="v2")
        self.assertTrue(self.api("verify-upload", operationId=operation)["complete"])
        self.assertEqual(len(self.posts), 1)

    def test_delayed_save_of_first_revision_reconciles_without_resending(self):
        self.setup_edit(pending=False)
        def late():
            self.fun.update(funScript=EDIT, versionMac="v1")
            raise ApiError("API_CONNECTION_FAILED", "timeout")
        self.after_save = late
        self.assertTrue(self.api("upload-reviewed", **self.reviewed())["complete"])
        self.assertEqual(self.store.baseline(self.path), EDIT)
        self.assertEqual(len(self.posts), 1)

    def test_new_version_or_changed_source_cannot_slip_through_first_save(self):
        self.setup_edit(pending=False)
        payload = self.reviewed()
        self.native = {**self.fun, "versionMac":"v1"}
        result = self.api("upload-reviewed", **payload)
        self.assertEqual(result["results"][0]["stage"], "FAILED")
        self.assertFalse(self.posts)
        self.native = None
        (self.store.root / self.path).write_bytes(b"#return('newer')")
        with self.assertRaises(ApiError):
            self.api("upload-reviewed", **{**payload, "operationId":"d"*32})
        self.assertFalse(self.posts)

    def test_unknown_preserved_if_local_file_changes_or_old_acknowledgement_survived(self):
        self.setup_edit()
        (self.store.root / self.path).write_bytes(b"#return('newer')")
        self.assertEqual(self.api("verify-upload", operationId=self.op)["results"][1]["stage"], "UNKNOWN")
        (self.store.root / self.path).write_bytes(EDIT.encode())
        (self.folder / ("accepted-" + digest(self.path) + ".txt")).write_text("received")
        self.assertEqual(self.api("verify-upload", operationId=self.op)["results"][1]["stage"], "UNKNOWN")
        self.assertEqual(self.api("status")["summary"]["pendingChangeCount"], 1)
        self.assertFalse(self.posts)

    def test_resolved_record_with_lost_proof_is_not_authority_to_replay(self):
        self.setup_edit()
        self.api("verify-upload", operationId=self.op)
        record = self.store.operation(self.op)
        del record["results"][1]["resolution"]["original"]
        self.store._receipt(record)
        self.assertEqual(self.api("history", pendingOnly=True)["pendingUploads"][0]["stage"], "RECEIPT_UNREADABLE")
        with self.assertRaises(ApiError):
            self.api("upload-reviewed", **self.reviewed())
        self.assertFalse(self.posts)

    def test_versioned_manual_resolution_requires_fresh_review_and_unchanged_platform(self):
        self.setup_edit(version="v7")
        selected = dict(operationId=self.op, path=self.path)
        before = (self.folder / "record.json").read_bytes()
        info = self.api("review-upload", **selected)
        self.assertEqual((info["submitted"], info["remote"]), (EDIT, TEMPLATE))
        self.assertTrue(info["canResolve"])
        self.assertEqual((self.folder / "record.json").read_bytes(), before)
        params = dict(**selected, reviewHash=info["reviewHash"], evidence="核对平台修改历史及操作日志，保存未发生", confirm=True)
        for extra in ({"confirm":False}, {"reviewHash":"f"*64}, {"evidence":" "}, {"path":"done"}):
            with self.assertRaises(ApiError):
                self.api("resolve-upload", **{**params, **extra})
        self.fun.update(versionMac="v8")
        with self.assertRaises(ApiError):
            self.api("resolve-upload", **params)
        self.assertEqual(self.store.operation(self.op)["results"][1]["stage"], "UNKNOWN")
        self.fun.update(versionMac="v7")
        result = self.api("resolve-upload", **params)
        self.assertEqual(result["stage"], "CONFIRMED_NOT_SAVED")
        self.assertFalse(self.api("history", pendingOnly=True)["pendingUploads"])
        self.assertEqual(self.store.baseline(self.path), TEMPLATE)
        self.assertEqual(self.store.read(self.path)["content"], EDIT)
        self.assertFalse(self.posts)
        self.assertEqual(self.store.operation(self.op)["results"][1]["resolution"]["evidence"], params["evidence"])
        with self.assertRaises(ApiError):
            self.api("resolve-upload", **params)

    def test_no_manual_override_for_unversioned_or_changed_inputs(self):
        self.setup_edit()
        selected = dict(operationId=self.op, path=self.path)
        self.assertFalse(self.api("review-upload", **selected)["canResolve"])
        self.fun.update(funScript="new", versionMac="v2")
        info = self.api("review-upload", **selected)
        self.assertFalse(info["canResolve"])
        self.assertEqual(info["remote"], "new")
        self.assertFalse(self.posts)
