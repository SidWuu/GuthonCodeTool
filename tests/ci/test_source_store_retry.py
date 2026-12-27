import os
import sqlite3
import tempfile
import unittest
from pathlib import Path
from unittest.mock import patch

from common import persistence, source_store


class SourceStoreRetryTests(unittest.TestCase):
    def setUp(self):
        temp = tempfile.TemporaryDirectory()
        self.addCleanup(temp.cleanup)
        root = Path(temp.name).resolve()
        self.page = root / "checkout" / "page"
        self.page.mkdir(parents=True)
        (self.page / "local").write_bytes(b"saved")
        self.workspace = dict(contextDir=root, readonlyDir=self.page.parent, workspaceKey="projects.test")
        self.conn = sqlite3.connect(":memory:")
        self.addCleanup(self.conn.close)
        self.conn.execute("CREATE TABLE gusen_sync_state(state_key TEXT PRIMARY KEY, state_value TEXT)")
        self.sleep = self.enterContext(patch("common.persistence.time.sleep"))

    def block_move(self, code, count, *, restoring=False):
        original = os.replace
        self.moves = []

        def replace(source, target):
            if (target if restoring else source) == self.page:
                self.moves.append((source, target))
                if len(self.moves) <= count:
                    error = PermissionError("denied")
                    error.winerror = code
                    raise error
            original(source, target)

        return patch("common.persistence.os.replace", side_effect=replace)

    def test_transient_denial_then_rollback(self):
        with self.block_move(5, 2), self.assertRaisesRegex(RuntimeError, "abort"):
            with source_store.source_transaction(self.conn, self.workspace):
                source_store.prepare_path(self.page)
                self.assertFalse(self.page.exists())
                raise RuntimeError("abort")
        self.assertEqual(len(self.moves), 3)
        self.assertEqual(len(set(self.moves)), 1)
        self.assertEqual((self.page / "local").read_bytes(), b"saved")

    def test_persistent_denial_keeps_original(self):
        for code, reason in [(5, "权限不足"), (32, "共享冲突"), (33, "锁定冲突")]:
            with self.subTest(code=code), self.block_move(code, 10), self.assertRaises(PermissionError) as caught:
                with source_store.source_transaction(self.conn, self.workspace):
                    source_store.prepare_path(self.page)
            self.assertEqual(len(self.moves), 7)
            for part in (reason, f"WinError {code}", "关闭占用程序", str(self.page), "backup-0"):
                self.assertIn(part, str(caught.exception))
            self.assertEqual((self.page / "local").read_bytes(), b"saved")

    def test_failed_restore_can_recover_later(self):
        with self.block_move(32, 7, restoring=True), self.assertRaisesRegex(PermissionError, "恢复源码事务备份"):
            with source_store.source_transaction(self.conn, self.workspace):
                source_store.prepare_path(self.page)
                raise RuntimeError("abort")
        self.assertEqual(len(self.moves), 7)
        source_store.recover(self.conn, self.workspace)
        self.assertEqual((self.page / "local").read_bytes(), b"saved")

    def test_crt_access_denial_requires_windows_and_no_native_code(self):
        denied = PermissionError(13, "Permission denied")
        with patch("common.persistence.os.name", "posix"):
            self.assertIsNone(persistence.windows_file_error(denied))
        with patch("common.persistence.os.name", "nt"):
            self.assertEqual("Errno 13", persistence.windows_file_error(denied))
            denied.winerror = 123
            self.assertIsNone(persistence.windows_file_error(denied))

    def test_other_error_is_immediate(self):
        with self.block_move(123, 5), self.assertRaisesRegex(PermissionError, "denied"):
            with source_store.source_transaction(self.conn, self.workspace):
                source_store.prepare_path(self.page)
        self.sleep.assert_not_called()
