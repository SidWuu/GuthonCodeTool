"""API baseline migration and process-interruption regressions on disposable workspaces."""

from contextlib import closing
import json
import os
from pathlib import Path
import sqlite3
import subprocess
import sys
import time
from unittest.mock import patch

from common import gusen_hub, persistence
from common.runtime_paths import runtime_home_context
from providers.api import baseline, index, source_diff, store as source_store, sync
from providers.api.client import ApiError
from providers.api.download import SourceFile
from providers.api.store import ApiStore, digest
from providers.api.workspace import settings
from test_provider_regressions import WorkspaceCase


ALIAS = "fixture.baseline"
FIRST = "datasources/D1/procedures/fixture/baseline/first.gss"
SECOND = "datasources/D1/procedures/fixture/baseline/second.gss"
ORIGINAL = ("## 兼容 CRLF\r\n" + "".join(f"## 基线恢复测试 baseline storage {position}\r\n" for position in range(2000))
            + "#return(1)\r\n")
LOCAL = "## 本地编辑\r\n"
REMOTE = "## 远端编辑\r\n"
EXIT_AT_CHECKPOINT = 87


def source(path, content, *, readonly=False):
    metadata = {"dataSourceId": "D1", "procedureId": "F1", "procedureAliasId": ALIAS, "funId": Path(path).stem}
    return SourceFile(path, content, "procedure", metadata, readonly)


def refresh(workspace, path=FIRST):
    with patch.object(sync, "fetch_object", return_value=[source(path, ORIGINAL + REMOTE)]):
        return sync.refresh(workspace, object(), {"path": path})


def worker(home, key, action):
    with runtime_home_context(home):
        workspace = gusen_hub.resolve_workspace(gusen_hub.load_config(), key)
        store = ApiStore(workspace)
        if action == "pause-migration":
            encode = baseline.encode
            ready = Path(home) / "migration-ready"
            proceed = Path(home) / "migration-proceed"

            def wait_for_readers(content):
                if not ready.exists():
                    ready.touch()
                    deadline = time.monotonic() + 20
                    while not proceed.is_file():
                        if time.monotonic() >= deadline:
                            raise RuntimeError("Concurrent migration fixture timed out")
                        time.sleep(0.02)
                return encode(content)

            with patch.object(baseline, "encode", wait_for_readers):
                index.rebuild(workspace)
        elif action in {"copy", "vacuum", "mark"}:
            class InterruptedConnection(sqlite3.Connection):
                def execute(self, sql, parameters=()):
                    if (action == "vacuum" and sql == "VACUUM"
                            or action == "mark" and sql == f"PRAGMA user_version={baseline.COMPRESSED}"):
                        os._exit(EXIT_AT_CHECKPOINT)
                    result = super().execute(sql, parameters)
                    if action == "copy" and sql.startswith("INSERT INTO source_compressed"):
                        os._exit(EXIT_AT_CHECKPOINT)
                    return result

            with closing(sqlite3.connect(store.path, factory=InterruptedConnection)) as conn:
                baseline.prepare(conn)
        elif action in {"before-commit", "remove-new", "restore-deleted", "readonly-replacement"}:
            # The child exits inside a real SQLite transaction, after the checkout was mutated.
            class InterruptedConnection(sqlite3.Connection):
                def execute(self, sql, parameters=()):
                    result = super().execute(sql, parameters)
                    if (sql.startswith("INSERT OR REPLACE INTO source VALUES") and parameters[0] == SECOND
                            or action == "restore-deleted" and sql == "DELETE FROM source WHERE path=?" and parameters[0] == SECOND):
                        os._exit(EXIT_AT_CHECKPOINT)
                    return result

            connect = sqlite3.connect
            with patch.object(source_store.sqlite3, "connect", lambda path: connect(path, factory=InterruptedConnection)):
                if action == "before-commit":
                    store.publish([source(path, ORIGINAL + REMOTE) for path in (FIRST, SECOND)])
                elif action == "remove-new":
                    store.publish([source(SECOND, ORIGINAL, readonly=True)])
                elif action == "restore-deleted":
                    store.publish([source(FIRST, ORIGINAL)], authoritative=True)
                else:
                    store.publish([source(SECOND, ORIGINAL + REMOTE, readonly=True)])
        elif action == "before-index":
            with patch.object(index, "update", side_effect=lambda *_: os._exit(EXIT_AT_CHECKPOINT)):
                refresh(workspace)
        elif action == "merge-written":
            from providers.api import conflict_review

            write = conflict_review.atomic_bytes
            def stop_after_write(path, content):
                write(path, content)
                os._exit(EXIT_AT_CHECKPOINT)

            with patch.object(conflict_review, "atomic_bytes", stop_after_write):
                store.resolve_conflict(FIRST, "remote", digest(LOCAL), expected_remote_hash=digest(REMOTE))
        elif action in {"before-conflict-cleanup", "merge-committed"}:
            from providers.api import publication

            recover = publication.recover

            def stop_on_committed(owner, conn):
                if baseline.version(conn) != baseline.LEGACY:
                    row = conn.execute("SELECT committed FROM source_publication WHERE id=1").fetchone()
                    if row and row[0]:
                        os._exit(EXIT_AT_CHECKPOINT)
                recover(owner, conn)

            with patch.object(publication, "recover", stop_on_committed):
                if action == "merge-committed":
                    store.resolve_conflict(FIRST, "remote", digest(LOCAL), expected_remote_hash=digest(REMOTE))
                else:
                    refresh(workspace)
        elif action == "refresh":
            lock_module = persistence.fcntl or persistence.msvcrt
            lock_name = "flock" if persistence.fcntl else "locking"
            acquire = getattr(lock_module, lock_name)

            def observe_contention(*args):
                try:
                    return acquire(*args)
                except OSError:
                    (Path(home) / "refresh-waiting").touch()
                    raise

            with patch.object(lock_module, lock_name, observe_contention):
                result = refresh(workspace)
            assert result["complete"], result
        else:
            raise ValueError(action)


class ApiBaselineStorageTest(WorkspaceCase):
    def setUp(self):
        super().setUp()
        self.workspace = self.register("api")
        self.key = self.workspace["workspaceKey"]
        self.tool("api", key=self.key, args=["configure"], payload={
            "serverUrl": "https://fixture.invalid/guthon", "systemIds": ["S1"],
            "dataSourceIds": ["D1"], "allSystems": False, "includeProjectFiles": False,
        })
        self.store = ApiStore(self.workspace)
        self.store._verify_binding(create=True)

    def legacy(self, paths=(FIRST, SECOND), *, readonly=False):
        with closing(sqlite3.connect(self.store.path)) as conn, conn:
            conn.execute("CREATE TABLE source(path TEXT PRIMARY KEY,content TEXT NOT NULL,metadata TEXT NOT NULL,readonly INTEGER NOT NULL)")
            for path in paths:
                target = self.store.root / path
                target.parent.mkdir(parents=True, exist_ok=True)
                target.write_bytes(ORIGINAL.encode("utf-8"))
                if readonly:
                    target.chmod(0o400)
                    self.addCleanup(target.chmod, 0o600)
                metadata = {**source(path, ORIGINAL).metadata, "sourceType": "procedure", "remoteHash": digest(ORIGINAL)}
                conn.execute("INSERT INTO source VALUES(?,?,?,?)", (path, ORIGINAL, json.dumps(metadata), int(readonly)))

    def state(self):
        with closing(sqlite3.connect(self.store.path)) as conn:
            return baseline.version(conn), conn.execute("SELECT DISTINCT typeof(content) FROM source").fetchall()

    def pending(self):
        with closing(sqlite3.connect(self.store.path)) as conn:
            return conn.execute("SELECT path,committed FROM source_publication").fetchall()

    def command(self, action):
        return [sys.executable, __file__, "worker", str(self.home), self.key, action]

    def crash(self, action):
        child = subprocess.run(self.command(action), capture_output=True, timeout=25)
        self.assertEqual(child.returncode, EXIT_AT_CHECKPOINT, child.stderr.decode(errors="replace"))

    def test_index_migrates_legacy_losslessly_after_read_only_access(self):
        self.legacy()
        target = self.store.root / FIRST
        target.write_bytes((LOCAL + ORIGINAL).encode("utf-8"))
        old_size = self.store.path.stat().st_size
        original_settings = settings(self.workspace)
        old = source_diff.read_diff(self.workspace, FIRST)
        self.tool("api", key=self.key, args=["index"], payload={"paths": [FIRST], "checkOnly": True})
        self.assertEqual((baseline.LEGACY, [("text",)]), self.state())
        self.assertTrue(self.tool("api", key=self.key, args=["index"])["complete"])
        self.assertEqual((baseline.COMPRESSED, [("blob",)]), self.state())
        self.assertLess(self.store.path.stat().st_size, old_size // 5)
        self.assertEqual(old, source_diff.read_diff(self.workspace, FIRST))
        self.assertEqual(original_settings, settings(self.workspace))
        self.store.revert(FIRST, digest(LOCAL + ORIGINAL))
        self.assertEqual(ORIGINAL.encode("utf-8"), target.read_bytes())

    def test_new_sync_and_existing_refresh_use_compressed_baselines(self):
        self.store.publish([source(FIRST, ORIGINAL)])
        self.assertEqual((baseline.COMPRESSED, [("blob",)]), self.state())
        self.assertTrue(refresh(self.workspace)["complete"])
        self.assertEqual(ORIGINAL + REMOTE, self.store.baseline(FIRST))
        self.assertEqual([], self.pending())

    def test_legacy_refresh_migrates_and_keeps_the_current_scope(self):
        self.legacy()
        original_settings = settings(self.workspace)
        target = self.store.root / FIRST
        target.write_bytes((LOCAL + ORIGINAL).encode("utf-8"))
        self.assertTrue(refresh(self.workspace)["complete"])
        self.assertEqual((baseline.COMPRESSED, [("blob",)]), self.state())
        self.assertEqual((LOCAL + ORIGINAL + REMOTE).encode("utf-8"), target.read_bytes())
        self.assertEqual(ORIGINAL + REMOTE, self.store.baseline(FIRST))
        self.assertEqual(original_settings, settings(self.workspace))

    def test_crash_during_migration_retains_a_readable_baseline_and_retries(self):
        self.legacy()
        for phase, observed in (("copy", baseline.LEGACY), ("vacuum", baseline.NEEDS_VACUUM),
                               ("mark", baseline.NEEDS_VACUUM)):
            with self.subTest(phase=phase):
                self.crash(phase)
                # Opening writable lets SQLite roll back any hot journal first.
                self.assertEqual(observed, self.state()[0])
                self.assertEqual(ORIGINAL, self.store.baseline(FIRST))
                if phase == "mark":
                    self.assertTrue(index.rebuild(self.workspace)["complete"])
                    self.assertEqual((baseline.COMPRESSED, [("blob",)]), self.state())

    def test_reader_and_second_process_can_continue_through_migration(self):
        self.legacy()
        with subprocess.Popen(self.command("pause-migration"), stdout=subprocess.DEVNULL, stderr=subprocess.PIPE) as first:
            second = None
            try:
                deadline = time.monotonic() + 15
                while not (self.home / "migration-ready").exists():
                    self.assertIsNone(first.poll(), "first process exited before acquiring the migration lock")
                    self.assertLess(time.monotonic(), deadline)
                    time.sleep(0.02)
                self.assertEqual(ORIGINAL, self.store.baseline(SECOND))
                second = subprocess.Popen(self.command("refresh"), stdout=subprocess.DEVNULL, stderr=subprocess.PIPE)
                deadline = time.monotonic() + 15
                while not (self.home / "refresh-waiting").exists():
                    self.assertIsNone(second.poll(), "second process exited before waiting on the source lock")
                    self.assertLess(time.monotonic(), deadline)
                    time.sleep(0.02)
                (self.home / "migration-proceed").touch()
                _, error = first.communicate(timeout=20)
                self.assertEqual(first.returncode, 0, error.decode(errors="replace"))
                _, error = second.communicate(timeout=20)
                self.assertEqual(second.returncode, 0, error.decode(errors="replace"))
            finally:
                for child in (first, second):
                    if child is not None:
                        if child.poll() is None:
                            child.kill()
                        child.communicate()
        self.assertEqual((baseline.COMPRESSED, [("blob",)]), self.state())
        self.assertEqual(ORIGINAL + REMOTE, self.store.baseline(FIRST))
        self.assertEqual(ORIGINAL, self.store.baseline(SECOND))

    def test_compaction_busy_keeps_the_migrated_baseline_readable(self):
        self.legacy()
        self.crash("vacuum")
        with (closing(sqlite3.connect(self.store.path)) as reader,
              closing(sqlite3.connect(self.store.path, timeout=0)) as writer):
            reader.execute("BEGIN")
            self.assertEqual(2, reader.execute("SELECT count(*) FROM source").fetchone()[0])
            with self.assertRaises(ApiError) as caught:
                baseline.prepare(writer)
            self.assertEqual("API_BASELINE_BUSY", caught.exception.code)
            self.assertEqual(ORIGINAL, self.store.baseline(FIRST))
        self.assertEqual((baseline.NEEDS_VACUUM, [("blob",)]), self.state())
        self.assertTrue(index.rebuild(self.workspace)["complete"])
        self.assertEqual((baseline.COMPRESSED, [("blob",)]), self.state())

    def test_interrupted_second_publication_rolls_back_without_losing_first(self):
        self.legacy()
        for path in (FIRST, SECOND):
            (self.store.root / path).write_bytes((LOCAL + ORIGINAL).encode("utf-8"))
        self.crash("before-commit")
        self.assertEqual([(SECOND, 0)], self.pending())
        self.assertEqual(ORIGINAL + REMOTE, self.store.baseline(FIRST))
        self.assertEqual(ORIGINAL, self.store.baseline(SECOND))
        self.store.recover_publication()
        self.assertEqual((LOCAL + ORIGINAL).encode("utf-8"), (self.store.root / SECOND).read_bytes())
        self.assertTrue(refresh(self.workspace, SECOND)["complete"])
        for path in (FIRST, SECOND):
            self.assertEqual(ORIGINAL + REMOTE, self.store.baseline(path))
            self.assertEqual((LOCAL + ORIGINAL + REMOTE).encode("utf-8"), (self.store.root / path).read_bytes())
        self.assertEqual([], self.pending())

    def test_retry_preserves_committed_merge_and_updates_index(self):
        self.legacy()
        index.rebuild(self.workspace)
        target = self.store.root / FIRST
        target.write_bytes((LOCAL + ORIGINAL).encode("utf-8"))
        self.crash("before-index")
        self.assertEqual(ORIGINAL + REMOTE, self.store.baseline(FIRST))
        self.assertTrue(refresh(self.workspace)["complete"])
        with closing(index._connection(self.workspace)) as conn:
            row = conn.execute("SELECT source_hash FROM gusen_source_record WHERE source_path=?", (FIRST,)).fetchone()
        self.assertEqual(digest(LOCAL + ORIGINAL + REMOTE), row[0])
        self.assertEqual([], self.pending())

    def test_retry_clears_the_original_conflict_after_base_commit(self):
        self.legacy()
        self.store._conflict_path(FIRST).parent.mkdir(parents=True)
        self.store._conflict_path(FIRST).write_text("original conflict snapshot", encoding="utf-8")
        self.crash("before-conflict-cleanup")
        self.assertEqual([(FIRST, 1)], self.pending())
        self.assertEqual(ORIGINAL + REMOTE, self.store.baseline(FIRST))
        self.assertTrue(refresh(self.workspace)["complete"])
        self.assertFalse(self.store._conflict_path(FIRST).exists())
        self.assertEqual([], self.pending())

    def test_merge_process_exit_keeps_old_or_new_complete_pair_and_recovers_conflict(self):
        self.store.publish([source(FIRST, ORIGINAL)])
        target = self.store.root / FIRST
        target.write_bytes(LOCAL.encode())
        self.assertFalse(self.store.publish([source(FIRST, REMOTE)])["complete"])
        for action, committed in (("merge-written", 0), ("merge-committed", 1)):
            with self.subTest(action=action):
                self.crash(action)
                self.assertEqual([(FIRST, committed)], self.pending())
                self.store.recover_publication()
                self.assertEqual((REMOTE if committed else LOCAL).encode(), target.read_bytes())
                self.assertEqual(REMOTE if committed else ORIGINAL, self.store.baseline(FIRST))
                self.assertEqual(not committed, self.store._conflict_path(FIRST).exists())
                self.assertEqual([], self.pending())

    def test_interrupted_create_removes_new_readonly_checkout(self):
        self.legacy((FIRST,))
        self.crash("remove-new")
        self.assertTrue((self.store.root / SECOND).is_file())
        self.store.recover_publication()
        self.assertFalse((self.store.root / SECOND).exists())
        self.assertEqual([FIRST], self.store.paths())

    def test_interrupted_delete_restores_readonly_checkout(self):
        self.legacy(readonly=True)
        self.crash("restore-deleted")
        self.assertFalse((self.store.root / SECOND).exists())
        self.store.recover_publication()
        self.assertEqual(ORIGINAL.encode("utf-8"), (self.store.root / SECOND).read_bytes())
        self.assertFalse((self.store.root / SECOND).stat().st_mode & 0o200)
        self.assertTrue(self.store.read(SECOND)["readonly"])

    def test_interrupted_replace_restores_readonly_checkout(self):
        self.legacy(readonly=True)
        self.crash("readonly-replacement")
        self.assertEqual((ORIGINAL + REMOTE).encode("utf-8"), (self.store.root / SECOND).read_bytes())
        self.store.recover_publication()
        self.assertEqual(ORIGINAL.encode("utf-8"), (self.store.root / SECOND).read_bytes())
        self.assertFalse((self.store.root / SECOND).stat().st_mode & 0o200)

    def test_retry_refuses_to_replace_newer_manual_edit(self):
        self.legacy()
        self.crash("before-commit")
        target = self.store.root / SECOND
        target.write_bytes(b"later manual change\n")
        with self.assertRaises(ApiError) as caught:
            refresh(self.workspace, SECOND)
        self.assertEqual("API_PUBLICATION_LOCAL_CHANGED", caught.exception.code)
        self.assertEqual(b"later manual change\n", target.read_bytes())
        self.assertEqual(ORIGINAL, self.store.baseline(SECOND))
        self.assertEqual([(SECOND, 0)], self.pending())


if __name__ == "__main__" and sys.argv[1:2] == ["worker"]:
    worker(*sys.argv[2:])
