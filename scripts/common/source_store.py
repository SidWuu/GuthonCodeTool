"""Keep DATABASE mirror updates and their SQLite rows recoverable together."""
from __future__ import annotations

import hashlib
import json
import os
import re
import shutil
import sqlite3
import uuid
from contextlib import contextmanager
from contextvars import ContextVar
from pathlib import Path

from common.directory_links import is_directory_link
from common.persistence import atomic_text, file_lock, replace_with_retry, retry_windows_file, windows_file_error

_NO_STAMP_CHECK = object()
_ACTIVE = ContextVar("guthon_source_transaction", default=None)


def _journal_root(workspace):
    return workspace["indexPath"].parent / "source-transactions" if workspace.get("databaseCheckout") else (
        workspace["contextDir"] / "source-transactions"
    )


def _target_root(workspace, regular_file):
    if regular_file and workspace.get("databaseCheckout"):
        from common.database_checkout import baseline_root

        return baseline_root(workspace).resolve()
    return workspace["readonlyDir"].resolve()


def _remove_empty_directory(path):
    if path.is_dir() and not is_directory_link(path) and not any(path.iterdir()):
        path.rmdir()


def _remove_new_checkout_folders(root, target, entry):
    # The file may already have been restored on a previous attempt.
    folder = target.parent
    if folder == root or entry["existed"] or not entry.get("newCheckout"):
        return
    _remove_empty_directory(folder)
    if entry["newCheckout"] == "scripts" and folder.name == "scripts" and folder.parent != root:
        _remove_empty_directory(folder.parent)


def _restore(workspace, directory, journal):
    conflicts = {}
    for entry in reversed(journal["paths"]):
        regular_file = entry.get("regularFile", False)
        root = _target_root(workspace, regular_file)
        target = Path(entry["target"])
        backup_name = entry["backup"]
        if not isinstance(backup_name, str) or not re.fullmatch(r"backup-\d+", backup_name):
            raise ValueError("Invalid source recovery backup; manual recovery required")
        backup = directory / backup_name
        safe_target = target.parent.resolve() / target.name
        if target != safe_target or target == root or not target.is_relative_to(root) or backup.parent.resolve() != directory.resolve():
            raise ValueError("Invalid source recovery path; manual recovery required")
        if is_directory_link(backup) and not entry.get("allowLink"):
            raise ValueError("Invalid source recovery link; manual recovery required")
        if entry.get("checkoutFile"):
            if regular_file or not workspace.get("databaseCheckout") or not target.is_relative_to(workspace["checkoutPath"]):
                raise ValueError("Invalid checkout recovery path")
            # Keep the disputed file and its backup, but roll back independent
            # files and baselines to match the already rolled-back SQLite rows.
            if target not in conflicts:
                try:
                    _restore_checkout_file(directory, entry, target, backup)
                    _remove_new_checkout_folders(root, target, entry)
                except (ValueError, OSError) as error:
                    conflicts[target] = error
            continue
        has_backup = os.path.lexists(backup)
        if has_backup or not entry["existed"]:
            if workspace.get("databaseCheckout") and not regular_file and not entry.get("allowLink"):
                # Older releases journaled a whole new directory. No hashes
                # prove which files can be removed or regenerated on retry.
                if not is_directory_link(target):
                    _remove_empty_directory(target / "scripts")
                    _remove_empty_directory(target)
                if os.path.lexists(target):
                    conflicts[target] = ValueError(f"旧版源码事务无法核实目录内容，已保留文件和事务备份，请人工核对：{target}")
                    continue
            elif target.is_symlink():
                target.unlink()
            elif os.name == "nt" and os.path.isjunction(target):
                target.rmdir()
            elif target.exists() and regular_file:
                # Leave the current generation in place until its backup can replace it.
                if not has_backup:
                    target.unlink()
            elif workspace.get("databaseCheckout") and target.exists():
                # A restored procedure alias can have empty package directories.
                for child in target.iterdir():
                    _remove_empty_directory(child)
                _remove_empty_directory(target)
                if target.exists() and has_backup:
                    conflicts[target] = ValueError(f"恢复时检测到新的本地修改，已保留目录和事务备份，请人工核对：{target}")
                    continue
            elif target.exists():
                shutil.rmtree(target)
        if has_backup:
            target.parent.mkdir(parents=True, exist_ok=True)
            replace_with_retry(backup, target, operation="恢复源码事务备份")
    if conflicts:
        raise next(iter(conflicts.values()))


def require_recovered_checkout(conn, workspace):
    """Under the source lock, refuse a normal status while recovery is pending."""
    parent = _journal_root(workspace)
    if not parent.exists():
        return
    active = _ACTIVE.get()
    for directory in parent.iterdir():
        if active and directory == active["directory"]:
            continue
        committed = conn.execute("SELECT state_value FROM gusen_sync_state WHERE state_key='source_transaction_id'").fetchone()
        if not committed or committed[0] != directory.name:
            raise ValueError(f"源码事务尚未恢复，请保留本地修改和备份，核对后重新更新源码：{directory}")


def recover(conn, workspace):
    parent = _journal_root(workspace)
    if not parent.exists():
        return
    committed = conn.execute("SELECT state_value FROM gusen_sync_state WHERE state_key='source_transaction_id'").fetchone()
    for directory in parent.iterdir():
        if not directory.is_dir() or is_directory_link(directory):
            raise ValueError("Invalid source transaction journal; manual recovery required")
        journal = json.loads((directory / "journal.json").read_text(encoding="utf-8"))
        if journal["workspaceKey"] != workspace["workspaceKey"] or journal["id"] != directory.name:
            raise ValueError("Source journal identity mismatch; manual recovery required")
        if not committed or committed[0] != journal["id"]:
            entries = directory / "paths.jsonl"
            if entries.is_file():
                # A torn final record cannot have preceded a filesystem mutation.
                with entries.open("rb") as stream:
                    journal["paths"].extend(json.loads(line) for line in stream if line.endswith(b"\n"))
            _restore(workspace, directory, journal)
        shutil.rmtree(directory)


def _append_entry(active, entry):
    with (active["directory"] / "paths.jsonl").open("ab") as journal:
        journal.write(json.dumps(entry).encode() + b"\n")
        journal.flush()
        os.fsync(journal.fileno())
    active["journal"]["paths"].append(entry)


def read_checkout_file(path):
    return retry_windows_file(path.read_bytes, path, "读取本地源码")


def checkout_stamp(path):
    from common.database_sync_receipts import file_stamp

    if path.resolve() != path or is_directory_link(path):
        raise ValueError(f"DATABASE 同步文件路径包含链接：{path}")
    try:
        stat = path.lstat()
    except FileNotFoundError:
        return None
    if not path.is_file():
        raise ValueError(f"DATABASE 同步目标不是普通文件：{path}")
    return file_stamp(stat)


def _stage_bytes(path, content):
    with path.open("xb") as stream:
        stream.write(content)
        stream.flush()
        os.fsync(stream.fileno())


def _matches_locked_projection(workspace, path, content):
    """An exclusive reader may block reading even an unchanged derived script."""
    from common.database_sync_receipts import verify_versions

    if path.parent.name != "scripts" or path.suffix not in {".js", ".sql", ".vm"}:
        return False
    entry = {"path": str(path), "sourceHash": hashlib.sha256(content).hexdigest()}
    try:
        return bool(verify_versions(workspace, [entry], {}))
    except (OSError, sqlite3.Error):
        # Without a current receipt the file must still pass the normal read.
        return False


def update_checkout_file(path, content, *, expected_stamp=_NO_STAMP_CHECK, created_root=None):
    """Keep the original in place until the staged replacement succeeds."""
    active = _ACTIVE.get()
    if not active or not active["workspace"].get("databaseCheckout"):
        raise RuntimeError("DATABASE 文件更新需要源码事务")
    root = active["workspace"]["checkoutPath"]
    if path == root or not path.is_relative_to(root):
        raise ValueError("DATABASE 文件超出源码目录")
    stamp = checkout_stamp(path)
    if expected_stamp is not _NO_STAMP_CHECK and expected_stamp != stamp:
        raise ValueError(f"同步时本地源码已变化，请重新更新：{path}")
    if content is None and stamp is None:
        return False
    number = len(active["journal"]["paths"])
    backup = active["directory"] / f"backup-{number}"
    stage = active["directory"] / f"new-{number}"
    if content is not None:
        if stamp is not None:
            try:
                original = path.read_bytes()
            except OSError as error:
                if not windows_file_error(error):
                    raise
                if _matches_locked_projection(active["workspace"], path, content):
                    return False
                original = read_checkout_file(path)
            if checkout_stamp(path) != stamp:
                raise ValueError(f"备份时本地源码已变化，请重新更新：{path}")
            if original == content:
                return False
            _stage_bytes(backup, original)
            if os.name != "nt":
                shutil.copystat(path, backup)
        _stage_bytes(stage, content)
        if stamp is not None and os.name != "nt":
            shutil.copymode(path, stage)
        path.parent.mkdir(parents=True, exist_ok=True)
    entry = {"target": str(path), "backup": backup.name, "existed": stamp is not None,
             "checkoutFile": True, "newHash": hashlib.sha256(content).hexdigest() if content is not None else None}
    if created_root is not None:
        entry["newCheckout"] = path.parent.relative_to(created_root).as_posix()
    _append_entry(active, entry)

    def apply():
        # A local edit can arrive during the wait for a sharing violation.
        if checkout_stamp(path) != stamp:
            raise ValueError(f"同步时本地源码已变化，请重新更新：{path}")
        if content is None:
            os.replace(path, backup)
        else:
            os.replace(stage, path)

    retry_windows_file(apply, path, "移除过期源码文件" if content is None else "更新本地源码文件")
    if content is None:
        active["versions"][path] = (stamp, None, None)
    return True


def _restore_checkout_file(directory, entry, target, backup):
    # A surviving stage means the replacement never ran. A consumed backup
    # means an earlier recovery already restored this file.
    digest = entry["newHash"]
    if digest is not None and (directory / backup.name.replace("backup-", "new-")).exists():
        return
    if entry["existed"] and not os.path.lexists(backup):
        return
    if os.path.lexists(backup) and (not backup.is_file() or is_directory_link(backup)):
        raise ValueError("Invalid checkout file backup")
    stamp = checkout_stamp(target)
    if stamp is not None and (digest is None or hashlib.sha256(read_checkout_file(target)).hexdigest() != digest):
        raise ValueError(f"恢复时检测到新的本地修改，已保留文件和事务备份，请人工核对：{target}")
    if not entry["existed"] and stamp is None:
        return
    target.parent.mkdir(parents=True, exist_ok=True)

    def restore():
        if checkout_stamp(target) != stamp:
            raise ValueError(f"等待恢复期间文件已变化，已保留事务备份：{target}")
        if entry["existed"]:
            os.replace(backup, target)
        else:
            target.unlink()

    retry_windows_file(restore, target, "恢复源码事务备份")


def prepare_path(path, *, allow_link=False, regular_file=False):
    """Return whether the path is covered by a source transaction."""
    active = _ACTIVE.get()
    if active is None:
        return False
    path = Path(path)
    path = path.parent.resolve() / path.name if allow_link else path.resolve()
    root = _target_root(active["workspace"], regular_file)
    if path == root or not path.is_relative_to(root):
        raise ValueError("Source update path is outside the selected readonly mirror")
    if path in active["prepared"]:
        return True
    name = f"backup-{len(active['journal']['paths'])}"
    entry = {"target": str(path), "backup": name, "existed": os.path.lexists(path)}
    if active["workspace"].get("databaseCheckout") and not regular_file and not allow_link:
        if entry["existed"]:
            raise ValueError(f"DATABASE 目标目录已被占用：{path}")
        # A directory entry would let an older reader delete unrelated files.
        # New checkout files are journaled individually by update_checkout_file.
        return True
    if entry["existed"]:
        linked = is_directory_link(path)
        if (linked and not allow_link) or (not linked and not (path.is_file() if regular_file else path.is_dir())):
            raise ValueError("Source update path has an unexpected file type")
    if allow_link:
        entry["allowLink"] = True
    if regular_file:
        entry["regularFile"] = True
        if entry["existed"] and active["workspace"].get("databaseCheckout"):
            # Renaming a baseline to the journal can change ctime. Guard compares
            # a deletion with the file version captured before the move.
            entry["before"] = checkout_stamp(path)
    _append_entry(active, entry)
    active["prepared"].add(path)
    if entry["existed"]:
        replace_with_retry(path, active["directory"] / name, operation="备份本地源码")
    return True


def record_checkout_versions(paths, *, canonical=None, retained=None, outputs=None):
    active = _ACTIVE.get()
    if not active or not active["workspace"].get("databaseCheckout"):
        return
    from common.database_sync_receipts import file_version

    for path in paths:
        version = retry_windows_file(lambda: file_version(path, retained if path == canonical else None),
                                     path, "读取同步产物版本")
        if outputs is not None and version[1] != hashlib.sha256(outputs[path]).hexdigest():
            # A later editor save is not a tool-generated file. Never attest it.
            active["versions"].pop(path, None)
            continue
        active["versions"][path] = version


@contextmanager
def source_transaction(conn, workspace):
    with file_lock(workspace["contextDir"] / ".source-write.lock"):
        recover(conn, workspace)
        identifier = uuid.uuid4().hex
        directory = _journal_root(workspace) / identifier
        directory.mkdir(parents=True)
        journal = {"id": identifier, "workspaceKey": workspace["workspaceKey"], "paths": []}
        atomic_text(directory / "journal.json", json.dumps(journal))
        versions = {}
        token = _ACTIVE.set({"directory": directory, "journal": journal, "workspace": workspace,
                             "prepared": set(), "versions": versions})
        committed = False
        restored = False
        try:
            yield
            conn.execute("INSERT OR REPLACE INTO gusen_sync_state(state_key,state_value) VALUES(?,?)", ("source_transaction_id", identifier))
            conn.commit()
            committed = True
        except BaseException:
            conn.rollback()
            _restore(workspace, directory, journal)
            restored = True
            raise
        finally:
            _ACTIVE.reset(token)
            try:
                if committed and workspace.get("databaseCheckout"):
                    from common.database_sync_receipts import file_stamp, record_versions

                    for entry in journal["paths"]:
                        if entry.get("checkoutFile"):
                            continue
                        backup = directory / entry["backup"]
                        target = Path(entry["target"])
                        if entry.get("regularFile"):
                            if (entry.get("before") and target not in versions and not os.path.lexists(target)
                                    and backup.is_file() and not backup.is_symlink()):
                                versions[target] = (entry["before"], None, None)
                            continue
                        if not backup.is_dir() or is_directory_link(backup):
                            continue
                        for folder, _, files in os.walk(backup):
                            for name in files:
                                previous = Path(folder) / name
                                removed = target / previous.relative_to(backup)
                                if removed not in versions and not os.path.lexists(removed) and not previous.is_symlink():
                                    versions[removed] = (file_stamp(previous.lstat()), None, None)
                    record_versions(workspace, versions)
            finally:
                if committed or restored:
                    shutil.rmtree(directory)
