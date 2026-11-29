"""Versioned, lossless storage for the API checkout's common ancestor."""

from __future__ import annotations

import sqlite3
import zlib

from common.operation_control import checkpoint
from .client import ApiError
from .progress import emit


LEGACY = 0
NEEDS_VACUUM = 1
COMPRESSED = 2

_SOURCE_COLUMNS = "(path TEXT PRIMARY KEY,content BLOB NOT NULL,metadata TEXT NOT NULL,readonly INTEGER NOT NULL)"
_PUBLICATION_TABLE = """
CREATE TABLE source_publication (
    id INTEGER PRIMARY KEY CHECK(id=1),
    operation_id TEXT NOT NULL,
    path TEXT NOT NULL,
    before_hash TEXT,
    before_mode INTEGER,
    after_hash TEXT,
    conflict_hash TEXT,
    committed INTEGER NOT NULL DEFAULT 0
)
"""


def version(conn):
    value = conn.execute("PRAGMA user_version").fetchone()[0]
    if value not in (LEGACY, NEEDS_VACUUM, COMPRESSED):
        raise ApiError("API_BASELINE_VERSION_UNSUPPORTED", "当前工具不支持此 API 基线库版本")
    return value


def encode(content):
    raw = content.encode("utf-8")
    packed = zlib.compress(raw, level=6)
    return packed if len(packed) < len(raw) else content


def decode(payload):
    if isinstance(payload, str):
        return payload
    try:
        inflater = zlib.decompressobj()
        raw = inflater.decompress(payload)
        if not inflater.eof or inflater.unused_data:
            raise ValueError("invalid compressed payload length")
        return raw.decode("utf-8")
    except (zlib.error, ValueError, TypeError) as error:
        raise ApiError("API_BASELINE_CONTENT_INVALID", "API 基线正文无法无损解压") from error


def prepare(conn):
    """Initialize or migrate under the caller's source lock, with SQLite recovery."""
    current = version(conn)
    if current == COMPRESSED:
        return
    if current == LEGACY:
        emit("API 基线 · 检查本地存储格式")
        try:
            with conn:
                conn.execute("BEGIN IMMEDIATE")
                old = conn.execute(
                    "SELECT 1 FROM sqlite_master WHERE type='table' AND name='source'"
                ).fetchone()
                if old is None:
                    conn.execute(f"CREATE TABLE source {_SOURCE_COLUMNS}")
                else:
                    conn.execute(f"CREATE TABLE source_compressed {_SOURCE_COLUMNS}")
                    for path, content, metadata, readonly in conn.execute(
                        "SELECT path,content,metadata,readonly FROM source ORDER BY path"
                    ):
                        checkpoint()
                        conn.execute(
                            "INSERT INTO source_compressed VALUES(?,?,?,?)",
                            (path, encode(content), metadata, readonly),
                        )
                    for original, compressed in zip(
                        conn.execute("SELECT path,content,metadata,readonly FROM source ORDER BY path"),
                        conn.execute("SELECT path,content,metadata,readonly FROM source_compressed ORDER BY path"),
                        strict=True,
                    ):
                        checkpoint()
                        if original != (compressed[0], decode(compressed[1]), *compressed[2:]):
                            raise ApiError("API_BASELINE_VERIFY_FAILED", "压缩基线与原始记录不一致")
                    conn.execute("DROP TABLE source")
                    conn.execute("ALTER TABLE source_compressed RENAME TO source")
                conn.execute(_PUBLICATION_TABLE)
                conn.execute(f"PRAGMA user_version={NEEDS_VACUUM if old else COMPRESSED}")
        except sqlite3.OperationalError as error:
            if error.sqlite_errorcode in (sqlite3.SQLITE_BUSY, sqlite3.SQLITE_LOCKED):
                raise ApiError("API_BASELINE_BUSY", "API 基线库正在使用，重试源码更新或索引构建即可继续") from error
            raise
        if old is None:
            return
    checkpoint()
    emit("API 基线 · 回收已释放的磁盘空间")
    try:
        if conn.execute("PRAGMA freelist_count").fetchone()[0]:
            conn.execute("VACUUM")
        conn.execute(f"PRAGMA user_version={COMPRESSED}")
    except sqlite3.OperationalError as error:
        if error.sqlite_errorcode in (sqlite3.SQLITE_BUSY, sqlite3.SQLITE_LOCKED):
            raise ApiError("API_BASELINE_BUSY", "API 基线库正在使用，重试源码更新或索引构建即可继续") from error
        raise
    emit("API 基线 · 无损压缩完成")
