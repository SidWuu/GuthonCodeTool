import json
from pathlib import Path
import tempfile
import unittest
from unittest.mock import patch
import zlib

from common import database_checkout as checkout, database_overwrite as guard
from common.database_source_merge import merge_database_source


class DatabaseOverwriteTest(unittest.TestCase):
    workspace = {"workspaceKey": "projects.fixture", "datasourceName": "fixture"}
    procedure = {"source_id": "PR-1", "data_source_id": "D", "source_alias_id": "pkg",
                 "source_table": "procedure", "fun_id": "f"}
    page = {"source_id": "PG-1", "system_id": "SYS", "source_table": "page", "source_alias_id": "form"}
    config = {"source_tables": {"source_tables": {"page": {"source_table_name": "gd_module_page"},
                                                 "procedure": {"source_table_name": "gd_procedure_script"}}},
              "datasource": {"datasource": {"fixture": {"host": "fixture.invalid"}}}}

    def review(self, old, live, draft, *, signed=(), warning="", manual=False, inherited=False):
        page = isinstance(live, dict)
        text = lambda source: json.dumps(source) if page else source
        candidate = {"databaseIdentity": self.page if page else self.procedure, "merge": {"content": text(draft)}}
        if page:
            candidate["pageType"] = str(live["pageType"])
        if inherited:
            candidate["procedureInheritance"] = {"mode": "preserve"}
        history = [{"version": "original", "content": text(old)}] if old is not None else []
        with patch.object(guard, "signed_versions", return_value=(signed, warning)):
            guard.review(self.workspace, self.config, candidate, text(live), history, manual)
        return candidate["merge"].get("overwrite")

    def test_page_reordering_and_different_properties_of_the_same_button(self):
        a, b = {"id": "a", "name": "old", "visible": True}, {"id": "b"}
        old = {"pageId": "PG-1", "pageType": 1, "buttons": [a, b]}
        live = {**old, "buttons": [b, {**a, "name": "new"}]}
        draft = {**old, "buttons": [a | {"visible": False}, b]}
        merged, conflicts = merge_database_source(*map(json.dumps, (old, draft, live)), page_type="1", page_alias="form")
        self.assertEqual([], conflicts)
        self.assertEqual([b, a | {"name": "new", "visible": False}], json.loads(merged)["buttons"])
        self.assertIsNone(self.review(old, live, json.loads(merged)))
        check = self.review(old, live, draft)
        self.assertIn("/buttons/1/name", [r["path"] for r in check["locations"]])
        self.assertEqual(json.loads(merged), json.loads(check["protectedContent"]))
        removed = self.review(old, live, {**live, "buttons": [b]})
        self.assertIn("/buttons/1", [r["path"] for r in removed["locations"]])
        self.assertNotIn("protectedContent", removed)

    def test_sql_and_service_script_preserve_both_edits(self):
        for kind, key in [(1, "sql"), (0, "compScript")]:
            old = {"pageId": "PG-1", "pageType": kind, key: "a\nb\nc"}
            result = self.review(old, {**old, key: "A\nb\nc"}, {**old, key: "a\nb\nC"})
            self.assertEqual([{"path": "/" + key, "start": 1, "end": 1}], result["locations"])
            self.assertEqual("A\nb\nC", json.loads(result["protectedContent"])[key])

    def test_mixed_line_changes_new_lines_and_intentional_rollback(self):
        self.assertIsNone(self.review("first\nb", "FIRST\nb", "FIRST\r\nB\r\n"))
        for draft in ["first\nb", "first\nlocal\nb", "b"]:
            self.assertGreater(self.review("first\nb", "FIRST\nb", draft)["count"], 0)
        self.assertGreater(self.review("a\nb", "a\nnew\nb", "a\nlocal\nb")["count"], 0)
        self.assertIsNone(self.review("a\nb", "a\nnew\nb", "a\nextra\nnew\nb"))
        self.assertEqual(1, self.review("a\nremoved\nb", "a\nb", "a\nremoved\nb")["count"])
        self.assertNotIn("protectedContent", self.review("a", "b", "a"))
        inherited = self.review("old\n@inherit();", "new\n@inherit();", "old\n@inherit();", inherited=True)
        self.assertEqual(1, inherited["count"])
        self.assertNotIn("protectedContent", inherited)

    def test_first_checkout_with_signed_versions_only_and_no_false_attribution(self):
        revision = {"version": "42", "author": "tester", "time": "12:00"}
        signed = [{**revision, "content": "current\nb"}, {**revision, "version": "41", "content": "old\nb"}]
        result = self.review(None, "current\nb", "old\nB", signed=signed)
        self.assertEqual(revision, result["liveRevision"])
        self.assertEqual(["41"], result["versions"])
        self.assertEqual("current\nB", result["protectedContent"])
        self.assertNotIn("liveRevision", self.review(None, "other\nb", "old\nb", signed=signed))
        self.assertTrue(self.review(None, "other", "new", manual=True)["manual"])
        self.assertIn("warning", self.review(None, "other", "new", warning="unavailable"))

    def test_read_only_signed_version_query_scoped_to_exact_target(self):
        for identity, expected in [(self.procedure, ("PR-1", "f", "D", "pkg")), (self.page, ("PG-1", "SYS", "form"))]:
            with patch("common.legacy_source.db_connect") as connect:
                cursor = connect.return_value.__enter__.return_value.cursor.return_value.__enter__.return_value
                cursor.fetchall.return_value = [{"REVISION": 3, "AUTHOR": "tester", "STAMP": None, "BODY": "live"}]
                versions, warning = guard.signed_versions(self.workspace, self.config, identity)
                self.assertFalse(warning)
                self.assertEqual("3", versions[0]["version"])
                sql, params = cursor.execute.call_args.args
                self.assertTrue(sql.startswith("SELECT ") and sql.endswith("LIMIT 4"))
                self.assertEqual(expected, params)
                connect.side_effect = RuntimeError("private driver error")
                versions, warning = guard.signed_versions(self.workspace, self.config, identity)
                self.assertEqual([], versions)
                self.assertIn("读取权限", warning)
                self.assertNotIn("private", warning)

    def test_bounded_history_with_edit_origin_and_legacy_reader(self):
        with tempfile.TemporaryDirectory() as folder:
            workspace = {**self.workspace, "contextDir": Path(folder).resolve()}
            current = checkout.Baseline("0", b"0")
            checkout.write(workspace, self.procedure, current)
            self.assertEqual([], checkout.read(workspace, self.procedure).snapshots())
            for i in range(1, 8):
                new = str(i).encode()
                current = checkout.Baseline(str(i), new, history=current.advance_history(new, b"local"))
            checkout.write(workspace, self.procedure, current)
            saved = checkout.read(workspace, self.procedure)
            self.assertEqual(["6", "5", "4", "0"], [r["version"] for r in saved.snapshots()])
            self.assertEqual(saved.history, saved.advance_history(b"7", b"new"))
            self.assertTrue(zlib.decompress(checkout._path(workspace, self.procedure).read_bytes()).endswith(b"\n7"))
            with self.assertRaisesRegex(ValueError, "历史损坏"):
                checkout.Baseline("7", b"7", history=b"bad").snapshots()

    def test_verified_protected_save_keeps_edits_made_after_review(self):
        with tempfile.TemporaryDirectory() as folder:
            workspace = {**self.workspace, "contextDir": Path(folder).resolve()}
            row = {**self.procedure, "version_mac": "2"}
            checkout.write(workspace, row, checkout.Baseline("1", b"A\nmiddle\nb\ntail"))
            reviewed = b"a\nmiddle\nB\ntail"
            submitted = b"A\nmiddle\nB\ntail"
            local = reviewed.replace(b"tail", b"new local edit")
            result = checkout.reconcile(workspace, row, {"version_mac": "1"}, local, submitted,
                                        "verified", reviewed, submitted)
            self.assertEqual(b"A\nmiddle\nB\nnew local edit", result)
            self.assertEqual(submitted, checkout.require(workspace, row).content)
            self.assertIsNone(checkout.require(workspace, row).ancestor)
