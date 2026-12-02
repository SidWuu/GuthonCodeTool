"""Verify external edits against the owning local provider and refresh its derived index."""

import hashlib
import os
from pathlib import Path
import re
import sqlite3

from common.database_sync_receipts import file_stamp

PURE_SUFFIXES = {".gss", ".js", ".css", ".sql", ".vm", ".java"}


def workcopy_snapshot(root, suffixes=PURE_SUFFIXES | {".json", ".xml"}):
    # Workcopy also contains generated page projections. Compare inexpensive local file
    # stamps at the two hook boundaries; only changed paths need provider verification.
    result = {}
    if not root.exists():
        return result

    def fail(error):
        raise error

    for folder, directories, files in os.walk(root, onerror=fail):
        directories[:] = [name for name in directories if name not in {".svn", ".git"}]
        for name in files:
            path = Path(folder) / name
            if path.suffix.lower() in suffixes:
                result[str(path)] = file_stamp(path.lstat())
    return result


def run(workspace, action, payload):
    mode = workspace["sourceMode"]
    if mode == "api":
        from providers.api import direct_edit as provider
    elif mode == "svn":
        from providers.svn import direct_edit as provider
    elif mode == "database":
        from providers.database import direct_edit as provider
    else:
        raise ValueError("当前工作区不支持本地源码直改")
    response = {"ok": True, "workspaceKey": workspace["workspaceKey"], "root": str(workspace["root"]), "sourceMode": mode}
    roots = [entry["path"] for entry in workspace["sourceRoots"]
             if entry["role"] in {"api-checkout", "svn-working-copy", "svn-checkout", "workcopy", "database-checkout"}]
    if any(root.resolve() != root for root in roots):
        raise ValueError("工作区的登记源码目录已被替换为链接，请核对配置")
    if action == "snapshot" and payload == {}:
        if not any(root.is_dir() for root in roots):
            changes = {}
        elif mode == "database":
            changes = workcopy_snapshot(workspace["workcopyDir"])
        else:
            changes = provider.changed_files(workspace)
        if workspace.get("databaseCheckout"):
            state = workspace["statePath"]
            baselines = workspace["indexPath"].parent / "baselines"
            if any(path.resolve() != path for path in (state, baselines)):
                raise ValueError("DATABASE 基线或同步状态路径包含链接")
            changes.update(workcopy_snapshot(baselines, {".zlib"}))
            if state.exists():
                changes[str(state)] = file_stamp(state.lstat())
        return {**response, "changes": changes}
    if action == "verify-database-sync" and workspace.get("databaseCheckout"):
        from common.database_sync_receipts import verify_versions

        if (not isinstance(payload, dict) or set(payload) != {"files", "controlled"}
                or not isinstance(payload["files"], list) or not isinstance(payload["controlled"], dict)
                or any(not isinstance(entry, dict) or set(entry) != {"path", "sourceHash", "before"}
                       or not isinstance(entry["path"], str)
                       or entry["sourceHash"] is not None and not isinstance(entry["sourceHash"], str)
                       or entry["before"] is not None and not isinstance(entry["before"], str)
                       for entry in payload["files"])):
            raise ValueError("DATABASE 同步核验需要本轮文件、磁盘哈希和原版本")
        return {**response, "verified": verify_versions(workspace, payload["files"], payload["controlled"])}
    if (action not in {"inspect", "refresh"} or not isinstance(payload, dict) or set(payload) != {"files"}
            or not isinstance(payload["files"], list) or not payload["files"]):
        raise ValueError("需要明确的直改文件清单")
    results = []
    for item in payload["files"]:
        fields = {"path", "sourceHash"} if action == "refresh" else {"path"}
        if (not isinstance(item, dict) or set(item) != fields or not isinstance(item["path"], str)
                or action == "refresh" and not re.fullmatch(r"[0-9a-f]{64}", str(item["sourceHash"]))):
            raise ValueError("直改核验需要准确的文件路径和所核验版本")
        path = Path(item["path"])
        try:
            if (not path.is_absolute() or path.resolve() != path or not path.is_file()
                    or path.suffix.lower() not in PURE_SUFFIXES or path.stat().st_nlink > 1 or not os.access(path, os.W_OK)
                    or not any(root in path.parents for root in roots)):
                raise ValueError("仅允许修改登记源码目录中现有的普通纯源码文件")
            before = hashlib.sha256(path.read_bytes()).hexdigest()
            if action == "refresh" and before != item["sourceHash"]:
                raise ValueError("磁盘文件已变化，请重新核对")
            record = provider.inspect_file(workspace, path, refresh=action == "refresh")
            if (record["sourceHash"] != before or type(record["modified"]) is not bool
                    or action == "refresh" and record.get("indexedHash") != before
                    or hashlib.sha256(path.read_bytes()).hexdigest() != before):
                raise ValueError("文件、差异或索引版本发生变化，请重新核对")
            results.append({**record, "path": str(path), "ok": True})
        except (ValueError, OSError, RuntimeError, sqlite3.Error, SystemExit) as error:
            results.append({"path": str(path), "ok": False, "error": str(error)})
    return {**response, "files": results}
