"""Version proofs for files produced by DATABASE checkout operations."""

from contextlib import closing
import hashlib
import json
import os
from pathlib import Path
import sqlite3
import sys


def file_stamp(stat):
    return f"{stat.st_ino}:{stat.st_size}:{stat.st_mtime_ns}:{stat.st_ctime_ns}"


def file_version(path, retained=None):
    if path.resolve() != path:
        raise ValueError("DATABASE 同步产物路径包含链接")
    stamp = file_stamp(path.lstat())
    with path.open("rb") as stream:
        opened = file_stamp(os.fstat(stream.fileno()))
        digest = hashlib.file_digest(stream, "sha256").hexdigest()
        # Windows can report different ctime semantics for path and handle stats.
        if (file_stamp(os.fstat(stream.fileno())) != opened
                or file_stamp(path.lstat()) != stamp
                or stamp.rsplit(":", 1)[0] != opened.rsplit(":", 1)[0]):
            raise ValueError("DATABASE 文件在生成同步回执期间发生变化")
    return stamp, digest, retained


def managed_file(workspace, path):
    baselines = workspace["indexPath"].parent / "baselines"
    return (path.is_relative_to(workspace["checkoutPath"]) or path == workspace["statePath"]
            or path.parent == baselines and path.suffix == ".zlib")


def private_directories(workspace, *, create=False):
    for directory in workspace["workcopySaveReceiptDirs"]:
        try:
            if directory.resolve() != directory or directory.is_relative_to(workspace["root"]):
                continue
            if create:
                directory.mkdir(mode=0o700, parents=True, exist_ok=True)
            stamp = directory.stat()
            if not hasattr(os, "getuid") or stamp.st_uid == os.getuid() and not stamp.st_mode & 0o077:
                yield directory
        except OSError:
            continue


def record_versions(workspace, versions):
    if not versions:
        return
    rows = [(workspace["workspaceKey"], str(path), stamp, digest,
             json.dumps(retained) if retained else None)
            for path, (stamp, digest, retained) in versions.items() if managed_file(workspace, path)]
    if not rows:
        return
    for directory in private_directories(workspace, create=True):
        store = directory / "database-sync.sqlite3"
        if store.resolve() != store:
            continue
        try:
            with closing(sqlite3.connect(store)) as conn, conn:
                conn.execute("""CREATE TABLE IF NOT EXISTS file_version (
                    workspace_key TEXT NOT NULL, path TEXT NOT NULL, stamp TEXT NOT NULL,
                    source_hash TEXT, retained TEXT, PRIMARY KEY (workspace_key, path))""")
                conn.executemany("INSERT OR REPLACE INTO file_version VALUES (?, ?, ?, ?, ?)", rows)
            return
        except (OSError, sqlite3.Error):
            continue
    print("DATABASE 文件已更新，无法持久化同步回执。请核对原同步操作和回执目录。", file=sys.stderr)


def saved_version(workspace, path, stamp, digest, source_id):
    """Recognize an actual CLI save that preceded a merge in the same turn."""
    name = hashlib.sha256(path.as_posix().encode("utf-8")).hexdigest() + ".json"
    inode, _, mtime, _ = map(int, stamp.split(":"))
    expected = {"workspaceKey": workspace["workspaceKey"], "sourceId": source_id,
                "sourcePath": path.relative_to(workspace["checkoutPath"]).as_posix(),
                "path": str(path), "sourceHash": digest, "mtimeNs": mtime, "inode": inode}
    for directory in private_directories(workspace):
        receipt = directory / name
        if receipt.resolve() != receipt:
            continue
        try:
            record = json.loads(receipt.read_text(encoding="utf-8"))
        except (OSError, ValueError):
            continue
        if isinstance(record, dict) and all(record.get(key) == value for key, value in expected.items()):
            return True
    return False


def unchanged_projections(workspace, candidates):
    """Return only still-current tool outputs, never arbitrary files in scripts/."""
    if not candidates:
        return {}
    for directory in private_directories(workspace):
        store = directory / "database-sync.sqlite3"
        if store.resolve() != store or not store.is_file():
            continue
        try:
            with closing(sqlite3.connect(store.as_uri() + "?mode=ro", uri=True)) as conn:
                verified = {}
                for path in candidates:
                    row = conn.execute("SELECT stamp FROM file_version WHERE workspace_key=? AND path=? AND source_hash IS NOT NULL",
                                       (workspace["workspaceKey"], str(path))).fetchone()
                    if row and path.is_file() and not path.is_symlink() and file_stamp(path.lstat()) == row[0]:
                        verified[path] = row[0]
                return verified
        except (OSError, sqlite3.Error):
            # With no usable proof, preserve the unrecognized files.
            continue
    return {}


def verify_versions(workspace, files, controlled):
    requested = {entry["path"]: entry for entry in files}
    verified = set()
    for directory in private_directories(workspace):
        store = directory / "database-sync.sqlite3"
        if store.resolve() != store or not store.is_file():
            continue
        with closing(sqlite3.connect(store.as_uri() + "?mode=ro", uri=True)) as conn:
            for name, entry in requested.items():
                if name in verified:
                    continue
                path = Path(name)
                if not path.is_absolute() or path.resolve() != path or not managed_file(workspace, path):
                    continue
                row = conn.execute("""SELECT stamp, source_hash, retained FROM file_version
                    WHERE workspace_key=? AND path=?""", (workspace["workspaceKey"], name)).fetchone()
                if row is None or row[1] != entry["sourceHash"]:
                    continue
                if row[1] is None:
                    matches = entry["before"] == row[0] and not os.path.lexists(path)
                else:
                    matches = path.is_file() and file_stamp(path.lstat()) == row[0]
                if not matches:
                    continue
                if row[2]:
                    previous, stamp, digest = json.loads(row[2])
                    if requested.get(previous, {}).get("before") != stamp and controlled.get(previous) != digest:
                        continue
                verified.add(name)
    return sorted(verified)
