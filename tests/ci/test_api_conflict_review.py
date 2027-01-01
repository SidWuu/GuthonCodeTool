"""Durable conflict drafts, version checks and local-only confirmation."""

from contextlib import closing
import json
import os
from pathlib import Path
import sqlite3
from unittest.mock import patch

from common import gusen_hub
from providers.api import baseline, conflict_review, editor_state, index
from providers.api.client import ApiError
from providers.api.download import SourceFile
from providers.api.store import ApiStore, digest
from test_provider_regressions import WorkspaceCase


class ApiConflictReviewTest(WorkspaceCase):
    path = "datasources/D1/procedures/fixture/example.gss"
    base = "original();\r\n"
    local = "local();\r\n"
    remote = "platform();\r\n"
    candidate = "combined();\r\n"

    def api(self, action, **fields):
        return self.tool("api", key=self.key, args=[action], payload={"path":self.path, **fields})

    def setUp(self):
        super().setUp()
        self.key = self.register("api")["workspaceKey"]
        self.tool("api", key=self.key, args=["configure"], payload={
            "serverUrl":"https://fixture.invalid/guthon", "systemIds":["S1"], "dataSourceIds":["D1"],
            "allSystems":False, "includeProjectFiles":False,
        })
        self.workspace = gusen_hub.resolve_workspace(gusen_hub.load_config(), self.key)
        self.store = ApiStore(self.workspace)
        self.metadata = {"dataSourceId":"D1", "procedureId":"P1", "funId":"example", "versionMac":"1"}
        self.target = self.store.root / self.path
        self.store.publish([SourceFile(self.path, self.base, "procedure", self.metadata)])
        self.target.write_bytes(self.local.encode())
        result = self.store.publish([SourceFile(self.path, self.remote, "procedure", {**self.metadata, "versionMac":"2"})])
        self.assertFalse(result["complete"])
        index.rebuild(self.workspace)
        self.review = self.api("conflict", summaryOnly=True)
        self.request = {"expectedHash":digest(self.local), "expectedRemoteHash":digest(self.remote),
                        "expectedReviewHash":self.review["reviewHash"], "expectedCandidateHash":digest(self.candidate)}
        self.enterContext(patch("providers.api.cli.client_for", side_effect=AssertionError("no network during local review")))

    def save(self):
        return self.api("resolve-conflict", choice="draft", content=self.candidate, **self.request)

    def confirm(self, **options):
        return self.api("resolve-conflict", choice="candidate", **{
            **self.request, "expectedDraftHash":digest(self.candidate), **options})

    def test_draft_temporary_name_fits_the_destination_path_budget(self):
        draft = conflict_review._draft_path(self.store, self.path, self.review["reviewHash"])
        replace = os.replace
        observed = []

        def check_name(source, target):
            if Path(target) == draft:
                observed.append(Path(source))
                self.assertEqual(Path(source).parent, draft.parent)
                self.assertLessEqual(len(str(source)), len(str(target)))
            return replace(source, target)

        with patch.object(os, "replace", side_effect=check_name):
            self.save()
        self.assertEqual(len(observed), 1)
        self.assertFalse(observed[0].exists())
        self.assertEqual(draft.read_bytes(), self.candidate.encode())

    def test_open_save_resume_and_confirm_only_after_exact_review(self):
        old_index = index.catalog(self.workspace)["indexGeneration"]
        pieces = []
        offset = 0
        while offset is not None:
            part = self.api("conflict", view="merge", offset=offset, maxChars=3)
            pieces.append(part)
            offset = part["nextOffset"]
        for name, text in (("base",self.base),("local",self.local),("remote",self.remote),("candidate",self.local)):
            self.assertEqual(text, "".join(piece[name] for piece in pieces))
        self.assertFalse((self.store.directory / "conflicts/drafts").exists())
        saved = self.save()
        self.assertEqual("DRAFT_SAVED", saved["stage"])
        self.assertEqual("NOT_PERFORMED", saved["uploadState"])
        self.assertEqual(self.local.encode(), self.target.read_bytes())
        self.assertEqual(self.base, self.store.baseline(self.path))
        self.assertEqual(old_index, index.catalog(self.workspace)["indexGeneration"])
        self.assertEqual(self.candidate, ApiStore(self.workspace).conflict(self.path)["candidate"])
        self.assertNotIn("candidate", self.api("conflict", summaryOnly=True))
        result = self.confirm()
        self.assertEqual(self.candidate.encode(), self.target.read_bytes())
        self.assertEqual(self.remote, self.store.baseline(self.path))
        self.assertEqual("NOT_PERFORMED", result["uploadState"])
        self.assertEqual("LOCAL_WRITE_VERIFIED", result["stage"])
        self.assertNotEqual(old_index, result["index"]["indexGeneration"])
        self.assertFalse(self.store._conflict_path(self.path).exists())
        self.assertFalse(list((self.store.directory/"conflicts/drafts").rglob("*.txt")))
        operation = self.store.directory / "operations" / result["operationId"]
        self.assertEqual(self.local.encode(), (operation / ("before-"+digest(self.path)+".txt")).read_bytes())
        self.assertFalse(any(text in (operation/"record.json").read_text() for text in ["combined();","platform();"]))
        with self.assertRaisesRegex(ApiError, "没有待解决"):
            self.confirm()

    def test_draft_races_reject_the_previous_confirmation_and_protect_unsaved_editors(self):
        self.save()
        with self.assertRaisesRegex(ApiError, "已变化"):
            self.save()
        with self.assertRaisesRegex(ApiError, "候选"):
            self.confirm(expectedCandidateHash=digest("not approved"))
        editor = editor_state.update(self.workspace, {"pid":os.getpid(), "documents":[{"path":self.path,"dirty":True}]})
        with self.assertRaisesRegex(ApiError, "未保存"):
            self.confirm()
        editor_state.update(self.workspace, {"editorToken":editor["editorToken"],"close":True})
        draft, = (self.store.directory / "conflicts/drafts").rglob("*.txt")
        draft.write_bytes(b"external")
        with self.assertRaisesRegex(ApiError, "草稿已变化"):
            self.confirm()
        self.assertEqual(self.local.encode(), self.target.read_bytes())
        self.assertEqual(self.base, self.store.baseline(self.path))

    def test_server_version_and_baseline_changes_are_detected_even_if_both_reviewed_texts_match(self):
        self.save()
        conflict = self.store._conflict_path(self.path)
        original = conflict.read_bytes()
        fields = json.loads(original)
        fields["metadata"]["versionMac"] = "3"
        conflict.write_text(json.dumps(fields))
        with self.assertRaisesRegex(ApiError, "已变化"):
            self.confirm()
        conflict.write_bytes(original)
        with closing(sqlite3.connect(self.store.path)) as db, db:
            db.execute("UPDATE source SET content=?", (baseline.encode("other base"),))
        with self.assertRaisesRegex(ApiError, "已变化"):
            self.confirm()
        self.assertEqual(self.local.encode(), self.target.read_bytes())

    def test_write_interruption_recovers_original_draft_and_conflict(self):
        self.save()
        write = conflict_review.atomic_bytes
        def interrupt(path, data):
            write(path, data)
            raise PermissionError("fixture failure")
        with patch.object(conflict_review, "atomic_bytes", interrupt), self.assertRaises(PermissionError):
            self.confirm()
        self.assertEqual(self.local.encode(), self.target.read_bytes())
        self.assertEqual(self.base, self.store.baseline(self.path))
        self.assertEqual(self.candidate, self.api("conflict")["candidate"])
        with closing(sqlite3.connect(self.store.path)) as db:
            self.assertIsNone(db.execute("SELECT * FROM source_publication").fetchone())
        self.assertTrue(self.confirm()["index"]["complete"])

    def test_invalid_snapshot_cannot_supply_a_different_object_or_unreviewed_candidate(self):
        conflict = self.store._conflict_path(self.path)
        original = json.loads(conflict.read_bytes())
        for value in ([], {**original, "readonly":"no"}, {**original, "candidate":"unexpected"},
                      {**original, "metadata":{**original["metadata"], "funId":"different"}},
                      {**original, "uploadReview":{"workspaceKey":"other"}}, {**original, "uploadReview":[]},
                      {k:v for k,v in original.items() if k != "base"}):
            with self.subTest(value=value):
                conflict.write_text(json.dumps(value))
                with self.assertRaisesRegex(ApiError, "冲突记录"):
                    self.api("conflict", summaryOnly=True)
                self.assertEqual(self.local.encode(), self.target.read_bytes())
                self.assertEqual(self.base, self.store.baseline(self.path))
        conflict.write_bytes(b"{")
        with self.assertRaisesRegex(ApiError, "冲突记录"):
            self.api("conflict", view="merge")

    def test_saved_draft_protection_is_local_to_the_editor_that_owns_the_unsaved_candidate(self):
        def open_editor():
            reply = editor_state.update(self.workspace, {"pid":os.getpid(), "documents":[{"path":self.path,"dirty":True}]})
            return reply["editorToken"]
        owner = open_editor()
        self.api("resolve-conflict", choice="draft", content=self.candidate, editorToken=owner, **self.request)
        peer = open_editor()
        with self.assertRaisesRegex(ApiError, "未保存"):
            self.api("resolve-conflict", choice="draft", content=self.candidate, editorToken=owner,
                     expectedDraftHash=digest(self.candidate), **self.request)
        editor_state.update(self.workspace, {"editorToken":peer, "close":True})
        with self.assertRaisesRegex(ApiError, "未保存"):
            self.confirm()
        editor_state.update(self.workspace, {"editorToken":owner, "close":True})
        self.assertEqual("LOCAL_WRITE_VERIFIED", self.confirm()["stage"])

    def test_index_failure_is_reported_as_a_local_repair_after_confirmed_resolution(self):
        self.save()
        with patch.object(index, "update", side_effect=sqlite3.OperationalError("disk full")):
            result = self.confirm()
        self.assertFalse(result["index"]["complete"])
        self.assertEqual("LOCAL_WRITE_VERIFIED", result["stage"])
        self.assertEqual("NOT_PERFORMED", result["uploadState"])
        self.assertEqual(self.candidate.encode(), self.target.read_bytes())
        self.assertTrue(index.reconcile_pull(self.workspace)["complete"])
        self.assertFalse(self.store._conflict_path(self.path).exists())
