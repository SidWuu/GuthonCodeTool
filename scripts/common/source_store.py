"""Keep DATABASE mirror updates and their SQLite rows recoverable together."""
from __future__ import annotations

import json
import os
import re
import shutil
import uuid
from contextlib import contextmanager
from contextvars import ContextVar
from pathlib import Path

from common.directory_links import is_directory_link
from common.persistence import atomic_text, file_lock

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


def _restore(workspace, directory, journal):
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
        has_backup = os.path.lexists(backup)
        if has_backup or not entry["existed"]:
            if target.is_symlink():
                target.unlink()
            elif os.name == "nt" and os.path.isjunction(target):
                target.rmdir()
            elif target.exists() and regular_file:
                target.unlink()
            elif target.exists():
                shutil.rmtree(target)
        if has_backup:
            target.parent.mkdir(parents=True, exist_ok=True)
            backup.replace(target)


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


def prepare_path(path, *, allow_link=False, regular_file=False):
    active = _ACTIVE.get()
    if active is None:
        return
    path = Path(path)
    path = path.parent.resolve() / path.name if allow_link else path.resolve()
    root = _target_root(active["workspace"], regular_file)
    if path == root or not path.is_relative_to(root):
        raise ValueError("Source update path is outside the selected readonly mirror")
    if path in active["prepared"]:
        return
    name = f"backup-{len(active['journal']['paths'])}"
    entry = {"target": str(path), "backup": name, "existed": os.path.lexists(path)}
    if entry["existed"]:
        linked = is_directory_link(path)
        if (linked and not allow_link) or (not linked and not (path.is_file() if regular_file else path.is_dir())):
            raise ValueError("Source update path has an unexpected file type")
    if allow_link:
        entry["allowLink"] = True
    if regular_file:
        entry["regularFile"] = True
    with (active["directory"] / "paths.jsonl").open("ab") as journal:
        journal.write(json.dumps(entry).encode() + b"\n")
        journal.flush()
        os.fsync(journal.fileno())
    active["journal"]["paths"].append(entry)
    active["prepared"].add(path)
    if entry["existed"]:
        path.replace(active["directory"] / name)


def active_backup_for(path):
    """Return the active transaction backup path for `path`, if moved during this transaction."""
    active = _ACTIVE.get()
    if active is None:
        return None
    resolved = str(Path(path).resolve())
    for entry in reversed(active["journal"]["paths"]):
        if entry.get("target") == resolved and entry.get("existed"):
            backup = active["directory"] / entry["backup"]
            if os.path.lexists(backup):
                return backup
    return None


def record_checkout_versions(paths, *, canonical=None, retained=None):
    active = _ACTIVE.get()
    if not active or not active["workspace"].get("databaseCheckout"):
        return
    from common.database_sync_receipts import file_version

    for path in paths:
        active["versions"][path] = file_version(path, retained if path == canonical else None)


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
        try:
            yield
            conn.execute("INSERT OR REPLACE INTO gusen_sync_state(state_key,state_value) VALUES(?,?)", ("source_transaction_id", identifier))
            conn.commit()
            committed = True
        except BaseException:
            conn.rollback()
            _restore(workspace, directory, journal)
            raise
        finally:
            _ACTIVE.reset(token)
            try:
                if committed and workspace.get("databaseCheckout"):
                    from common.database_sync_receipts import file_stamp, record_versions

                    for entry in journal["paths"]:
                        backup = directory / entry["backup"]
                        if not backup.is_dir() or is_directory_link(backup):
                            continue
                        target = Path(entry["target"])
                        for folder, _, files in os.walk(backup):
                            for name in files:
                                previous = Path(folder) / name
                                removed = target / previous.relative_to(backup)
                                if removed not in versions and not os.path.lexists(removed) and not previous.is_symlink():
                                    versions[removed] = (file_stamp(previous.lstat()), None, None)
                    record_versions(workspace, versions)
            finally:
                if committed or not any(os.path.lexists(directory / entry["backup"]) for entry in journal["paths"]):
                    shutil.rmtree(directory)
