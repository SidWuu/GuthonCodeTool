"""Prefix updates must produce the same facts as a clean authorized rebuild."""

from contextlib import closing
import json
import os
from pathlib import Path
import sqlite3
import unittest
from unittest.mock import patch

from providers.api import index, native_page, progress, sync
from providers.api.client import ApiError
from providers.api.download import source_file
from providers.api.workspace import save_project
import test_api_pull


def snapshot(workspace):
    """Compare logical keys, including joins, independently of SQLite row order."""
    with closing(sqlite3.connect(workspace["indexPath"])) as db:
        db.row_factory = sqlite3.Row
        paths = dict(db.execute("SELECT record_id,source_path FROM gusen_source_record"))
        paths[0] = "<workspace>"
        fragments = {row[0]: (paths[row[1]], row[2], row[3]) for row in db.execute(
            "SELECT fragment_id,source_record_id,fragment_type,json_pointer FROM gusen_source_fragment"
        )}
        facts = {row[0]: (paths[row[1]], fragments[row[2]], *tuple(row)[3:]) for row in db.execute(
            "SELECT fact_id,source_record_id,source_fragment_id,fact_kind,subject,scope_path,line_start,line_end "
            "FROM gusen_logic_fact"
        )}
        tables = [row[0] for row in db.execute(
            "SELECT name FROM sqlite_master WHERE type='table' AND "
            "(name LIKE 'gusen_%' OR name LIKE 'api_reference_%' OR name='source_body_content')"
        )]
        tables.append("api_source_catalog")
        result = {}
        for table in tables:
            rows = []
            for row in db.execute(f'SELECT * FROM "{table}"'):
                if table == "gusen_sync_state" and row["state_key"] == "generation":
                    continue
                values = dict(row)
                for key in ("record_id", "fragment_id", "fact_id", "route_id", "access_id", "relation_id", "body_id", "id"):
                    values.pop(key, None)
                for key, mapping in (("source_record_id", paths), ("source_fragment_id", fragments), ("parent_fact_id", facts)):
                    if values.get(key) is not None:
                        values[key] = mapping[values[key]]
                rows.append(json.dumps(values, sort_keys=True, ensure_ascii=False))
            result[table] = sorted(rows)
        return result


class ApiDirectoryRefreshTest(unittest.TestCase):
    def setUp(self):
        case = test_api_pull.ApiFullPullTest()
        self.addCleanup(case.doCleanups)
        case.setUp()
        self.api, self.path, self.platform = case.api, case.path, case.platform
        self.workspace, self.store = case.workspace, case.store

    def refresh(self):
        return self.api("refresh", {"prefix": "datasources/D1/procedures/fixture"})

    def assert_matches_rebuild(self):
        before = snapshot(self.workspace)
        index.rebuild(self.workspace)
        after = snapshot(self.workspace)
        self.assertEqual(before.keys(), after.keys())
        for table, rows in before.items():
            self.assertEqual(rows, after[table], table)

    def test_status_cannot_attach_the_next_generation_to_an_earlier_health_check(self):
        from common import workspace_registry

        first = self.api("pull")["index"]
        self.assertTrue(first["complete"])
        original = workspace_registry.workspace_index_state

        def replace_after_check(workspace, **options):
            checked = original(workspace, **options)
            # A different window publishes an incomplete generation between
            # the status check and delivery of the original response.
            (self.store.root / self.path("first")).unlink()
            self.assertFalse(index.rebuild(workspace)["complete"])
            return checked

        with patch.object(workspace_registry, "workspace_index_state", replace_after_check):
            reported = self.api("status", {"summaryOnly": True})["index"]
        self.assertTrue(reported["complete"])
        self.assertEqual(reported["indexGeneration"], first["indexGeneration"])
        latest = self.api("status")["index"]
        self.assertFalse(latest["complete"])
        self.assertNotEqual(latest["indexGeneration"], reported["indexGeneration"])
        self.assertNotIn("indexGeneration", original(self.workspace))

    def test_prefix_compares_all_members_outside_the_download_and_never_rewrites_an_unchanged_index(self):
        self.api("pull")
        other = self.path("extra").replace("fixture/", "other/")
        self.store.publish([source_file(other, "#return('alpha')\n", "procedure", {
            "dataSourceId": "D1", "procedureId": "P2", "funId": "extra", "subPath": "other",
        })])
        initial = index.rebuild(self.workspace)
        target = Path(self.workspace["indexPath"])
        before = target.stat()
        with patch.object(index, "_index_item", side_effect=AssertionError("no change")):
            result = self.refresh()
        self.assertEqual(result["index"]["indexGeneration"], initial["indexGeneration"])
        self.assertEqual((before.st_ino, before.st_mtime_ns), (target.stat().st_ino, target.stat().st_mtime_ns))
        self.assertTrue(self.platform.requests)
        # The editor saves the same byte count and restores mtime.
        path = self.store.root / other
        old = path.stat()
        path.write_bytes(b"#return('bravo')\n")
        os.utime(path, ns=(old.st_atime_ns, old.st_mtime_ns))
        changed = self.refresh()
        self.assertEqual([other], changed["index"]["updatedPaths"])
        self.assertEqual([other], [row["path"] for row in index.search(self.workspace, "bravo")["hits"]])
        self.assert_matches_rebuild()
        path.unlink()
        missing = self.refresh()
        self.assertFalse(missing["complete"])
        self.assertEqual("API_SOURCE_MISSING", missing["index"]["diagnostics"][0]["code"])
        self.assertFalse(index.search(self.workspace, "bravo")["hits"])
        self.assertTrue(self.refresh()["index"]["unchanged"])
        self.assert_matches_rebuild()
        path.write_bytes(b"#return('restored')\n")
        self.assertTrue(self.refresh()["complete"])
        self.assert_matches_rebuild()

    def test_metadata_readonly_inheritance_and_local_edit_agree_with_clean_build(self):
        first, second = self.path("first"), self.path("second")
        self.platform.functions["first"].update(isInhert="1", prodScript="prodCall();")
        self.api("pull")
        target = self.store.root / second
        target.write_bytes(b"#if($ok)\n$vs.proc.invoke('pkg','call')\n#return('needle')\n#end\n")
        self.platform.functions["first"].update(funName="Renamed", prodScript="parentChanged();")
        result = self.refresh()
        self.assertEqual(set(result["index"]["updatedPaths"]), {first, first.replace(".gss", ".inherit.gss"), second})
        self.assert_matches_rebuild()
        self.platform.functions["first"]["isInhert"] = "0"
        self.assertIn(first.replace(".gss", ".inherit.gss"), self.refresh()["deleted"])
        self.assert_matches_rebuild()
        with closing(sqlite3.connect(self.store.path)) as conn, conn:
            conn.execute("UPDATE source SET readonly=1 WHERE path=?", (first,))
        self.assertEqual(index.reconcile_pull(self.workspace)["updatedPaths"], [first])
        self.assert_matches_rebuild()

    def test_large_page_and_bill_associations_are_not_hidden_by_an_unrelated_prefix(self):
        self.api("pull")
        page = "systems/S1/pages/main/PG/PG.xml"
        model = {"pageId":"PG", "pageType":1, "title":"Large",
                 "pageSetup":{"pageEvents":{"onOpenScript":"gUtil.request('test');"}}}
        self.store.publish([source_file(page, native_page.encode(model), "page", {
            "pageId":"PG", "pageType":1, "systemId":"S1", "pageSubId":"main", "fileName":"PG.xml"})])
        index.rebuild(self.workspace)
        model["title"] = "大" * 370_000
        (self.store.root / page).write_bytes(native_page.encode(model).encode())
        logs = []
        with progress.output_to(logs.append):
            self.assertTrue(self.refresh()["complete"])
        self.assertIn("重建/改动量或复制成本较高", logs[-1])
        self.assert_matches_rebuild()
        directory = self.workspace["docsDir"] / "exports/billtype"
        directory.mkdir(parents=True, exist_ok=True)
        (directory / "fixture.json").write_text(json.dumps({
            "dataSourceId": "D1", "billTypes": [{"billTypeCode":"A", "tableId":"doc", "tablePkids":["id"]}],
        }), encoding="utf-8")
        self.assertEqual(1, self.refresh()["index"]["billRouteCount"])
        self.assert_matches_rebuild()

    def test_index_lock_is_not_a_corruption_signal_or_permission_to_replace_the_file(self):
        self.api("pull")
        target = Path(self.workspace["indexPath"])
        previous = target.read_bytes()
        connect = sqlite3.connect
        self.platform.functions["first"]["funScript"] = "replacement();"
        with closing(connect(target)) as owner:
            owner.execute("BEGIN EXCLUSIVE")
            with patch.object(sqlite3, "connect", lambda *a, **kw: connect(*a, **{**kw, "timeout": 0})):
                with self.assertRaises(ApiError) as raised:
                    self.refresh()
                self.assertEqual(raised.exception.code, "API_INDEX_BUSY")
                self.assertTrue(raised.exception.details["indexPending"])
                self.assertEqual(index.health(self.workspace), {"ready": False, "errorCode": "API_INDEX_BUSY"})
                for run in (index.rebuild, lambda w: index.update(w, [self.path("first")])):
                    with self.assertRaises(ApiError) as waiting:
                        run(self.workspace)
                    self.assertEqual(waiting.exception.code, "API_INDEX_BUSY")
        self.assertEqual(target.read_bytes(), previous)
        self.assertEqual(self.store.read(self.path("first"))["content"], "replacement();")
        self.assertEqual(index.reconcile_pull(self.workspace)["updatedPaths"], [self.path("first")])
        self.assert_matches_rebuild()

    def test_refresh_must_not_replace_an_index_belonging_to_a_different_project(self):
        self.api("pull")
        target = Path(self.workspace["indexPath"])
        with closing(sqlite3.connect(target)) as db, db:
            db.execute("UPDATE gusen_sync_state SET state_value='projects.other' WHERE state_key='workspaceKey'")
        previous = target.read_bytes()
        with self.assertRaises(ApiError) as raised:
            self.refresh()
        self.assertEqual(raised.exception.code, "API_INDEX_IDENTITY_MISMATCH")
        self.assertTrue(raised.exception.details["indexPending"])
        self.assertEqual(target.read_bytes(), previous)
        with self.assertRaises(ApiError) as explicit:
            index.rebuild(self.workspace)
        self.assertEqual(explicit.exception.code, "API_INDEX_IDENTITY_MISMATCH")
        self.assertEqual(target.read_bytes(), previous)

    def test_index_replaced_during_a_build_is_not_overwritten_at_publication(self):
        self.api("pull")
        target = Path(self.workspace["indexPath"])
        replacement = target.with_suffix(".other")
        source = self.store.root / self.path("first")
        for action in ("rebuild", "update"):
            with self.subTest(action=action):
                with closing(sqlite3.connect(target)) as current, closing(sqlite3.connect(replacement)) as other:
                    current.backup(other)
                    other.execute("UPDATE gusen_sync_state SET state_value=? WHERE state_key='generation'",
                                  ("a" * 32 if action == "rebuild" else "b" * 32,))
                    other.commit()
                expected = replacement.read_bytes()
                source.write_bytes(action.encode())
                with patch.object(index, "publication_barrier", lambda: os.replace(replacement, target)):
                    with self.assertRaises(ApiError) as changed:
                        if action == "rebuild":
                            index.rebuild(self.workspace)
                        else:
                            index.update(self.workspace, [self.path("first")])
                self.assertEqual(changed.exception.code, "API_INDEX_SCOPE_STALE")
                self.assertEqual(target.read_bytes(), expected)
                self.assertFalse(list(target.parent.glob(".api-index-*")))
        self.assertTrue(index.reconcile_pull(self.workspace)["complete"])
        self.assert_matches_rebuild()

    def test_bad_generation_schema_and_damaged_index_rebuild_with_reasons(self):
        self.api("pull")
        path = Path(self.workspace["indexPath"])
        for sql in ("UPDATE gusen_sync_state SET state_value='bad' WHERE state_key='generation'",
                    "UPDATE gusen_sync_state SET state_value='old' WHERE state_key='source_body_index_version'",
                    "DROP TABLE api_reference_use", None):
            with self.subTest(sql=sql):
                if sql is None:
                    path.write_bytes(b"broken")
                else:
                    with closing(sqlite3.connect(path)) as conn, conn:
                        conn.execute(sql)
                logs = []
                with progress.output_to(logs.append):
                    result = self.refresh()
                self.assertIn("重建/API_INDEX_INVALID", logs[-1])
                self.assertTrue(result["complete"])
                self.assert_matches_rebuild()

    def test_change_budget_scales_with_checkout_instead_of_a_fixed_200_path_cliff(self):
        for count, changes, expected in ((585, 199, False), (585, 200, False), (585, 201, False),
                                         (7228, 201, False), (7228, 1587, True), (7228, 7228, True), (585, 584, True)):
            with self.subTest(count=count, changes=changes):
                self.assertEqual(index._prefer_rebuild(changes, count, changes*64, count*64, count*1400), expected)
        self.assertTrue(index._prefer_rebuild(80, 585, 6000, 42000, 64*1024*1024))
        self.assertFalse(index._prefer_rebuild(2, 7228, 6000, 42000, 685*1024*1024))
        self.assertFalse(index._prefer_rebuild(1587, 7228, 6000, 42000, 1024*1024))

    def test_missing_catalog_or_search_triggers_cannot_be_reused(self):
        self.api("pull")
        path = self.workspace["indexPath"]
        cases = ["DROP VIEW api_source_catalog", "DROP VIEW gusen_invoke_call_detail",
                 "DROP TRIGGER source_body_source_delete"]
        with closing(sqlite3.connect(path)) as conn:
            if conn.execute("SELECT 1 FROM sqlite_master WHERE name='source_body_fts'").fetchone():
                cases.extend(["DROP TRIGGER source_body_insert", "DROP TRIGGER source_body_delete",
                              "DROP TRIGGER source_body_update", "DROP TABLE source_body_fts"])
        for sql in cases:
            with self.subTest(sql=sql):
                index.rebuild(self.workspace)
                with closing(sqlite3.connect(path)) as conn, conn:
                    conn.execute(sql)
                self.assertFalse(index.health(self.workspace)["ready"])
                paths = [self.path("first")]
                self.assertEqual(index.check_pending_paths(self.workspace, self.store, paths)["updatedPaths"], paths)
                self.assertTrue(self.refresh()["complete"])
                self.assertTrue(index.health(self.workspace)["ready"])
                self.assert_matches_rebuild()

    def test_explicit_update_and_refresh_repair_damaged_derived_structure(self):
        self.api("pull")
        first = self.path("first")
        with closing(sqlite3.connect(self.workspace["indexPath"])) as conn, conn:
            conn.execute("DROP VIEW api_source_catalog")
        result = index.update(self.workspace, [first])
        self.assertFalse(result.get("unchanged"))
        self.assert_matches_rebuild()
        for column in ("source_table", "scope_id", "provider"):
            with self.subTest(column=column):
                with closing(sqlite3.connect(self.workspace["indexPath"])) as conn, conn:
                    conn.execute(f"UPDATE gusen_source_record SET {column}='other' WHERE source_path=?", (first,))
                self.assertEqual(index.check_pending_paths(self.workspace, self.store, [first])["updatedPaths"], [first])
                self.assertEqual(self.refresh()["index"]["updatedPaths"], [first])
                self.assert_matches_rebuild()

    def test_complete_search_fallback_without_fts_remains_usable(self):
        self.api("pull")
        with closing(sqlite3.connect(self.workspace["indexPath"])) as conn, conn:
            for action in ("insert", "delete", "update"):
                conn.execute(f"DROP TRIGGER IF EXISTS source_body_{action}")
            conn.execute("DROP TABLE IF EXISTS source_body_fts")
        self.assertTrue(index.health(self.workspace)["ready"])
        self.assertTrue(self.refresh()["index"]["unchanged"])
        self.platform.functions["first"]["funScript"] = "fallbackBody();"
        self.assertEqual(self.refresh()["index"]["updatedPaths"], [self.path("first")])
        self.assertEqual([row["path"] for row in index.search(self.workspace, "fallbackBody")["hits"]], [self.path("first")])
        self.assert_matches_rebuild()

    def test_explicit_update_can_recover_an_empty_or_truncated_index(self):
        self.api("pull")
        path = Path(self.workspace["indexPath"])
        paths = [self.path("first")]
        for damage in (b"", b"broken sqlite"):
            with self.subTest(damage=damage):
                path.write_bytes(damage)
                self.assertEqual(index.check_pending_paths(self.workspace, self.store, paths)["updatedPaths"], paths)
                result = index.update(self.workspace, paths)
                self.assertTrue(result["complete"])
                self.assertTrue(index.health(self.workspace)["ready"])
                self.assert_matches_rebuild()

    def test_catalog_or_index_generation_changes_during_refresh_are_guarded(self):
        initial = self.api("pull")
        first = self.path("first")
        self.platform.functions["first"]["funScript"] = "updated();"
        download = sync.download_prefixes

        def changed(*args, **kwargs):
            result = download(*args, **kwargs)
            save_project(self.workspace, systems=[{"systemId":"S1","dataSourceId":"D2"}])
            return result

        with patch.object(sync, "download_prefixes", changed), self.assertRaises(ApiError) as error:
            self.refresh()
        self.assertEqual(error.exception.code, "API_SCOPE_STALE")
        self.assertEqual("#return('alpha')\n", self.store.read(first)["content"])
        save_project(self.workspace, systems=[{"systemId":"S1","systemName":"Fixture","dataSourceId":"D1"}])
        update = index.update

        def replaced(workspace, *args, **kwargs):
            with closing(sqlite3.connect(workspace["indexPath"])) as conn, conn:
                conn.execute("UPDATE gusen_sync_state SET state_value=? WHERE state_key='generation'", ("a"*32,))
            return update(workspace, *args, **kwargs)

        with patch.object(index, "update", replaced), self.assertRaises(ApiError) as error:
            self.refresh()
        self.assertEqual(error.exception.code, "API_INDEX_SCOPE_STALE")
        self.assertNotEqual(initial["index"]["indexGeneration"], "a"*32)
        self.assertEqual([first], self.refresh()["index"]["updatedPaths"])
        self.assert_matches_rebuild()

    def test_atomic_replacement_failure_keeps_old_searchable_snapshot_and_retries_without_writing_source(self):
        original = self.api("pull")
        self.platform.functions["first"]["funScript"] = "#return('replacement')\n"
        with patch.object(index, "publication_barrier", side_effect=OSError("disk full")):
            with self.assertRaisesRegex(OSError, "disk full") as failure:
                self.refresh()
        details = failure.exception.details
        self.assertTrue(details["indexPending"])
        self.assertEqual(0, details["conflicts"])
        self.assertEqual("LOCAL_REFRESH_VERIFIED", self.store.operation(details["publicationOperationId"])["stage"])
        self.assertEqual(index.catalog(self.workspace)["indexGeneration"], original["index"]["indexGeneration"])
        self.assertFalse(index.search(self.workspace, "replacement")["hits"])
        self.assertFalse(list(Path(self.workspace["indexPath"]).parent.glob(".api-index-*")))
        self.assertEqual([self.path("first")], index.reconcile_pull(self.workspace)["updatedPaths"])
        self.assert_matches_rebuild()
