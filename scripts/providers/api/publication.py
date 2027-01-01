"""Recover one checkout file across its baseline transaction."""

from __future__ import annotations

from contextlib import contextmanager
import hashlib
import os
import re
import stat

from common.persistence import atomic_bytes
from . import baseline
from .client import ApiError
from .progress import emit


def file_hash(path):
    try:
        mode = path.lstat().st_mode
    except FileNotFoundError:
        return None
    if not stat.S_ISREG(mode):
        raise ApiError("API_PUBLICATION_PATH_INVALID", "源码恢复目标必须是普通文件")
    with path.open("rb") as source:
        return hashlib.file_digest(source, "sha256").hexdigest()


def _text_hash(text):
    return None if text is None else hashlib.sha256(text.encode("utf-8")).hexdigest()


def recover(store, conn):
    if baseline.version(conn) == baseline.LEGACY:
        return
    pending = conn.execute(
        "SELECT operation_id,path,before_hash,before_mode,after_hash,conflict_hash,committed "
        "FROM source_publication WHERE id=1"
    ).fetchone()
    if pending is None:
        return
    operation_id, path, before_hash, before_mode, after_hash, conflict_hash, committed = pending
    target = store._path(path)
    if committed:
        conflict = store._conflict_path(path)
        if conflict_hash is not None and file_hash(conflict) == conflict_hash:
            conflict.unlink()
    else:
        current = file_hash(target)
        if current not in (before_hash, after_hash):
            raise ApiError("API_PUBLICATION_LOCAL_CHANGED", "上次同步中断后本地源码已修改，保留当前源码和恢复材料，请核对")
        if current != before_hash:
            if before_hash is None:
                if os.name == "nt":
                    target.chmod(0o600)
                target.unlink()
            else:
                if not re.fullmatch(r"[a-f0-9]{32}", operation_id):
                    raise ApiError("API_PUBLICATION_BACKUP_INVALID", "恢复记录的操作编号无效")
                prefix = "deleted" if after_hash is None else "before"
                name = f"{prefix}-{_text_hash(path)}.txt"
                backup = store.directory / "operations" / operation_id / name
                if file_hash(backup) != before_hash:
                    raise ApiError("API_PUBLICATION_BACKUP_INVALID", "上次同步的源码备份缺失或摘要不一致")
                original = backup.read_bytes()
                if hashlib.sha256(original).hexdigest() != before_hash:
                    raise ApiError("API_PUBLICATION_BACKUP_INVALID", "读取期间源码备份已变化")
                if os.name == "nt" and current is not None:
                    target.chmod(0o600)
                atomic_bytes(target, original)
        if before_mode is not None:
            target.chmod(before_mode)
    with conn:
        conn.execute("DELETE FROM source_publication WHERE id=1")
    emit("API 源码 · 已核对上次未完成的本地发布")


@contextmanager
def change(store, conn, operation_id, path, before, after, *, clear_conflict=False, expected_conflict_hash=None):
    """Record before/after identity before touching checkout, then commit together."""
    target = store._path(path)
    before_hash, after_hash = _text_hash(before), _text_hash(after)
    if file_hash(target) != before_hash:
        raise ApiError("API_SOURCE_STALE", "发布前本地源码已变化")
    before_mode = stat.S_IMODE(target.stat().st_mode) if before_hash is not None else None
    conflict_hash = file_hash(store._conflict_path(path)) if clear_conflict else None
    if expected_conflict_hash is not None and expected_conflict_hash != conflict_hash:
        raise ApiError("API_SOURCE_STALE", "合并冲突记录已变化，请重新比较")
    with conn:
        conn.execute(
            "INSERT INTO source_publication "
            "(id,operation_id,path,before_hash,before_mode,after_hash,conflict_hash) VALUES(1,?,?,?,?,?,?)",
            (operation_id, path, before_hash, before_mode, after_hash, conflict_hash),
        )
    try:
        with conn:
            yield
            if conflict_hash is None:
                conn.execute("DELETE FROM source_publication WHERE id=1")
            else:
                conn.execute("UPDATE source_publication SET committed=1 WHERE id=1")
    except BaseException:
        recover(store, conn)
        raise
    if conflict_hash is not None:
        recover(store, conn)
