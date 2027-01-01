"""SCM operations for a logical Nexus workspace backed by multiple SVN WCs."""

from __future__ import annotations

import datetime as dt
import hashlib
import difflib
import json
import os
import re
import sqlite3
import tempfile
import uuid
import xml.etree.ElementTree as ET
from pathlib import Path
from typing import Callable
from urllib.parse import quote

from common.page_projection import extract_page_scripts, pointer_parts, pointer_value
from common.workspace_source_upload import require_enabled, require_live_upload
from providers.svn.checkout import (
    atomic_json,
    file_hash,
    operation_lock,
    require_capability,
    run_remote_svn,
    run_remote_svn_binary,
    run_svn,
    run_svn_binary,
    svn_info,
    svn_path_changes,
    svn_scm_status_lightweight,
    svn_status,
)
from common.source_format import decode_source

from .documents import accept_refreshed_files, load_session, session_path
from .manifest import (
    ScopeEntry,
    load_authorized_scope,
    logical_path_for_entry,
    resolve_authorized_path,
    source_category,
    source_path_writable,
    scope_entry_label,
)


TOKEN_VERSION = 1
TOKEN_TTL_SECONDS = 600
TOKEN_FILE = "svn-selection-token.json"
PLATFORM_STATE_FILE = "svn-platform-save-state.json"
ProgressCallback = Callable[[str], None] | None


def _progress(callback: ProgressCallback, message: str) -> None:
    if callback is not None:
        callback(message)


def _format_commit_error(error: BaseException) -> str:
    lines = [line.strip() for line in str(error).splitlines() if line.strip()]
    hook_failures = []
    for line in lines:
        match = re.match(r"^FAIL:\s*(.+)$", line, flags=re.IGNORECASE)
        if match:
            message = match.group(1).strip()
            if message and message not in hook_failures:
                hook_failures.append(message)
    if hook_failures:
        return "SVN 提交被谷神平台阻止：" + "；".join(hook_failures)
    return "\n".join(dict.fromkeys(lines)) or "未知 SVN 提交错误"


def _page_projection(text: str) -> str:
    """Show decoded script lines and keep the rest of the PAGE definition visible."""

    def unique_properties(pairs):
        value = dict(pairs)
        if len(value) != len(pairs):
            raise ValueError("PAGE JSON has duplicate properties")
        return value

    data = json.loads(text, object_pairs_hook=unique_properties)
    if isinstance(data, str):
        data = json.loads(data, object_pairs_hook=unique_properties)
    if not isinstance(data, dict):
        raise ValueError("PAGE JSON root must be an object")
    sections = ["# PAGE 可读源码"]
    for field in extract_page_scripts(data, include_empty_inherited=True):
        script_type = "GSS" if field.script_type == "vm" else field.script_type.upper()
        language = {"vm": "guthon-gss", "js": "javascript", "sql": "sql"}.get(field.script_type, "")
        fence = "`" * max(3, 1 + max(map(len, re.findall(r"`+", field.original_value)), default=0))
        sections.extend(
            [
                "",
                f"## {script_type} · {field.display_name}",
                f"@json-pointer {field.json_pointer}",
                fence + language,
                field.original_value,
                fence,
            ]
        )
        parent = pointer_value(data, field.json_pointer.rsplit("/", 1)[0])
        parent[pointer_parts(field.json_pointer)[-1]] = "见脚本区"
    sections.extend(["", "## 页面定义", "```json", json.dumps(data, ensure_ascii=False, indent=2), "```"])
    return "\n".join(sections) + "\n"


def _readable_page_pair(entry: ScopeEntry, relative: str, before: str, after: str) -> tuple[str, str]:
    if not relative.lower().endswith(".json") or source_category(entry, relative) != "pages":
        return "", ""
    try:
        return _page_projection(before) if before else "", _page_projection(after) if after else ""
    except (TypeError, ValueError, RecursionError):
        return "", ""


def _catalog_by_path(workspace: dict, changes: list[dict]) -> dict[str, dict]:
    if not changes or not workspace["indexPath"].is_file():
        return {}
    paths_by_entry = {}
    for change in changes:
        paths_by_entry.setdefault(change["scopeEntryId"], set()).add(change["path"])
    try:
        from .index_queries import catalog

        return {item["sourcePath"]: item for item in catalog(workspace, paths_by_entry=paths_by_entry)["objects"]}
    except (OSError, sqlite3.Error, SystemExit):
        # SCM status remains available even when the derived index is missing or stale.
        return {}


def _change_metadata(indexed: dict[str, dict], logical_path: str) -> dict:
    item = indexed.get(logical_path)
    if not item:
        return {}
    return {
        "sourceType": item.get("sourceType") or "",
        # SCM workingCopyId identifies the physical operation scope; editing
        # must use the indexed object's identity, which can include a system.
        "sourceWorkingCopyId": item.get("workingCopyId") or "",
        "sourceId": item.get("sourceId") or "",
        "sourceName": item.get("sourceName") or "",
        "funId": item.get("funId") or "",
        "treePath": item.get("treePath") or [],
        "treeLabel": item.get("treeLabel") or "",
    }


def _logical_path(entry: ScopeEntry, relative: str) -> str:
    return logical_path_for_entry(entry, relative).lstrip("/")


def _entry_and_path(workspace: dict, logical_path: str) -> tuple[ScopeEntry, Path, str]:
    return resolve_authorized_path(load_authorized_scope(workspace), logical_path)


def _text_conflict_artifacts(raw_changes: list[dict]) -> set[str]:
    """Return unversioned helper files created by SVN for text conflicts."""

    conflicted_paths = {
        str(change.get("path") or "")
        for change in raw_changes
        if change.get("item") == "conflicted" and not change.get("treeConflicted")
    }
    artifacts = set()
    for change in raw_changes:
        path = str(change.get("path") or "")
        if change.get("item") != "unversioned":
            continue
        for conflicted_path in conflicted_paths:
            if path == f"{conflicted_path}.mine" or re.fullmatch(
                rf"{re.escape(conflicted_path)}\.r\d+", path
            ):
                artifacts.add(path)
                break
    return artifacts


def _platform_state(workspace: dict) -> dict:
    path = workspace["contextDir"] / PLATFORM_STATE_FILE
    try:
        value = json.loads(path.read_text(encoding="utf-8"))
    except FileNotFoundError:
        return {}
    except (OSError, json.JSONDecodeError) as error:
        raise SystemExit(f"SVN delivery receipt is unreadable; preserve it for recovery: {path}") from error
    if not isinstance(value, dict) or value.get("workspaceKey") != workspace["workspaceKey"]:
        raise SystemExit(f"SVN delivery receipt does not match this workspace: {path}")
    return value


def _deliveries(state: dict) -> list[dict]:
    deliveries = state.get("deliveries") if isinstance(state.get("deliveries"), list) else []
    if deliveries or not state.get("committedAt"):
        return [dict(item) for item in deliveries if isinstance(item, dict)]
    return [{
        "deliveryId": state.get("deliveryId") or "legacy-latest",
        "workingCopyId": state.get("workingCopyId") or "",
        "lastCommittedRevision": state.get("lastCommittedRevision") or "",
        "files": state.get("files") or [],
        "groups": state.get("groups") or [],
        "committedAt": state.get("committedAt") or "",
    }]


def _record_delivery(workspace: dict, delivery: dict) -> None:
    """Durably record confirmed revisions before clearing the local edit ledger."""
    previous = _platform_state(workspace)
    deliveries = [item for item in _deliveries(previous) if item.get("deliveryId") != delivery["deliveryId"]]
    deliveries.append(delivery)
    atomic_json(workspace["contextDir"] / PLATFORM_STATE_FILE,
                {**previous, "workspaceKey": workspace["workspaceKey"], "version": 4,
                 **delivery, "deliveries": deliveries[-50:]})


def _delivery_markdown(workspace: dict, deliveries: list[dict]) -> str:
    lines = [
        f"# SVN 交付回执：{workspace['displayName']}",
        "",
        f"- 工作区：`{workspace['workspaceKey']}`",
        f"- 交付总数：{len(deliveries)}",
    ]
    if not deliveries:
        lines.extend(["", "暂无 SVN 交付记录。"])
    for item in reversed(deliveries[-20:]):
        revisions = [str(group.get("revision") or "") for group in item.get("groups") or []]
        lines.extend([
            "",
            f"## {item.get('deliveryId') or '未编号交付'}",
            "",
            f"- SVN revision：`{' / '.join(filter(None, revisions)) or item.get('lastCommittedRevision') or ''}`",
            f"- SVN 提交时间：`{item.get('committedAt') or ''}`",
            f"- 文件数：{len(item.get('files') or [])}",
        ])
        lines.extend(f"- 已提交 `{source_path}`" for source_path in item.get("files") or [])
        lines.extend(f"- 未确认 `{source_path}`" for source_path in item.get("remainingFiles") or [])
        if item.get("status") in {"PARTIAL", "IN_PROGRESS"}:
            lines.append("重新预览并选择当前仍有修改的文件；新的选择令牌会重新核对文件哈希、授权和远程版本。已提交的干净文件不会再次成为候选。")
            if item.get("outcomeUncertain"):
                lines.append("失败组的提交结果尚未确认；先检查 SVN 状态与历史。不得按旧选择令牌重试。")
    lines.extend([
        "",
        "## 证据边界",
        "",
        "仅“已提交”文件已核对 SVN 状态并取得 revision；“未确认”文件可能未提交或提交结果未知，须先核验。编译、发布和业务运行结果不在 Nexus 跟踪范围内。",
    ])
    return "\n".join(lines).rstrip() + "\n"


def _delivery_view(item: dict) -> dict:
    return {
        "deliveryId": item.get("deliveryId") or "",
        "status": item.get("status") or "COMPLETE",
        "remainingFiles": item.get("remainingFiles") or [],
        "remainingCandidates": item.get("remainingCandidates") or [],
        "outcomeUncertain": bool(item.get("outcomeUncertain")),
        "nextAction": item.get("nextAction") or "",
        "workingCopyId": item.get("workingCopyId") or "",
        "lastCommittedRevision": item.get("lastCommittedRevision") or "",
        "files": item.get("files") or [],
        "groups": [{
            "workingCopyId": group.get("workingCopyId") or "",
            "revision": group.get("revision") or "",
            "files": group.get("files") or [],
        } for group in item.get("groups") or []],
        "committedAt": item.get("committedAt") or "",
    }


def delivery_status(workspace: dict) -> dict:
    require_capability(workspace, "status")
    deliveries = _deliveries(_platform_state(workspace))
    return {
        "ok": True,
        "workspaceKey": workspace["workspaceKey"],
        "deliveryCount": len(deliveries),
        "deliveries": [_delivery_view(item) for item in deliveries[-20:]],
        "markdown": _delivery_markdown(workspace, deliveries),
    }


def status(
    workspace: dict,
    *,
    remote=False,
    working_copy_ids: set[str] | list[str] | None = None,
    on_progress: ProgressCallback = None,
) -> dict:
    require_capability(workspace, "status")
    scope = load_authorized_scope(workspace)
    selected = set(working_copy_ids or ())
    unknown = selected - {entry.id for entry in scope.entries}
    if unknown:
        raise SystemExit(f"Unknown SVN working copy ids: {', '.join(sorted(unknown))}")
    entries = [entry for entry in scope.entries if not selected or entry.id in selected]
    session = load_session(workspace)
    changes = []
    remote_changes = []
    working_copies = []
    total = len(entries)
    phase = "检查远程与本地状态" if remote else "检查本地状态"
    for index, entry in enumerate(entries, 1):
        label = scope_entry_label(workspace, entry)
        _progress(on_progress, f"[{index}/{total}] {label}｜SCM 状态｜{phase}")
        current = svn_scm_status_lightweight(entry.root, remote=remote, settings=workspace["svn"])
        local_changes = current.get("changes") or []
        needs_cleanup = any(
            change.get("wcLocked") or change.get("item") == "incomplete"
            for change in local_changes
        )
        working_copies.append(
            {
                "id": entry.id,
                "category": entry.category,
                "root": str(entry.root),
                "revision": current.get("revision") or "",
                "clean": current["clean"],
                "outOfDate": current.get("outOfDate", False),
                "needsCleanup": needs_cleanup,
            }
        )
        conflict_artifacts = _text_conflict_artifacts(local_changes)
        visible_local_count = 0
        for change in local_changes:
            if change.get("path") in conflict_artifacts:
                continue
            # SVN repeats an administrative lock on every descendant directory.
            # Keep those records in checkout status for recovery, not as edits.
            if (
                change.get("wcLocked")
                and change.get("item") in {"", "normal", "none"}
                and change.get("properties") in {"", "normal", "none"}
                and not any(change.get(key) for key in ("treeConflicted", "switched", "copied"))
            ):
                continue
            visible_local_count += 1
            logical_path = _logical_path(entry, change["path"])
            path = entry.root / change["path"]
            is_file = path.is_file()
            conflict_kind = (
                "tree"
                if change.get("treeConflicted")
                else "text"
                if change.get("item") == "conflicted"
                else "property"
                if change.get("properties") == "conflicted"
                else ""
            )
            conflicted = bool(conflict_kind)
            untracked = change.get("item") == "unversioned"
            plain_file_edit = (
                is_file
                and change.get("item") == "modified"
                and change.get("properties") in {"", "normal", "none"}
                and not any(change.get(key) for key in ("treeConflicted", "switched", "copied", "wcLocked"))
            )
            selectable = plain_file_edit and not needs_cleanup and source_path_writable(entry, change["path"])
            record = session["files"].get(logical_path) or {}
            has_edit_session = plain_file_edit and record.get("state") in {"EDITING", "LOCAL_MODIFIED"}
            source_hash = file_hash(path) if selectable or has_edit_session else ""
            session_managed = has_edit_session and record.get("expectedCurrentHash") == source_hash
            state = (
                "CONFLICT"
                if conflicted
                else "UNTRACKED"
                if untracked
                else "LOCAL_MODIFIED"
                if session_managed
                else "EXTERNAL_MODIFIED"
            )
            changes.append(
                {
                    "workingCopyId": entry.id,
                    "scopeEntryId": entry.id,
                    "category": entry.category,
                    "path": logical_path,
                    "item": change.get("item") or "",
                    "properties": change.get("properties") or "",
                    "state": state,
                    "conflictKind": conflict_kind,
                    "sessionManaged": session_managed,
                    "diffable": is_file,
                    "selectable": selectable,
                    "sourceHash": source_hash if selectable else "",
                }
            )
        for change in current.get("remoteChanges") or []:
            logical_path = _logical_path(entry, change["path"])
            remote_changes.append(
                {
                    "workingCopyId": entry.id,
                    "scopeEntryId": entry.id,
                    "category": entry.category,
                    "path": logical_path,
                    "item": change.get("item") or "",
                    "properties": change.get("properties") or "",
                }
            )
        _progress(
            on_progress,
            f"[{index}/{total}] {label}｜SCM 状态｜完成 · "
            f"本地 {visible_local_count} · 远程 {len(current.get('remoteChanges') or [])}",
        )
    _progress(on_progress, "SCM 状态｜读取变更的 Nexus 索引元数据")
    visible_changes = changes + remote_changes
    indexed = _catalog_by_path(workspace, visible_changes)
    for change in visible_changes:
        change.update(_change_metadata(indexed, change["path"]))
    return {
        "ok": True,
        "workspaceKey": workspace["workspaceKey"],
        "sessionId": session["sessionId"],
        "clean": not changes,
        "workingCopies": working_copies,
        "changes": changes,
        "remoteChecked": bool(remote),
        "remoteChanges": remote_changes,
        "groups": {
            state: [change for change in changes if change["state"] == state]
            for state in ("LOCAL_MODIFIED", "EXTERNAL_MODIFIED", "CONFLICT", "UNTRACKED")
        },
        "platformSave": _platform_state(workspace),
    }


def cleanup(workspace: dict, *, working_copy_ids: list[str], on_progress: ProgressCallback = None) -> dict:
    """Clear administrative locks in explicitly selected authorized working copies."""
    require_capability(workspace, "refresh")
    scope = load_authorized_scope(workspace)
    selected = set(working_copy_ids)
    unknown = selected - {entry.id for entry in scope.entries}
    if not selected or unknown:
        raise SystemExit("SVN cleanup requires explicit authorized working copy ids")
    cleaned = []
    with operation_lock(workspace, "manifest-cleanup", blocking=True):
        for entry in scope.entries:
            if entry.id not in selected:
                continue
            current = svn_scm_status_lightweight(entry.root)
            if not any(change.get("wcLocked") or change.get("item") == "incomplete"
                       for change in current["changes"]):
                continue
            _progress(on_progress, f"{scope_entry_label(workspace, entry)}｜清理 SVN working copy 锁")
            run_svn(["cleanup", "--", str(entry.root)])
            after = svn_scm_status_lightweight(entry.root)
            if any(change.get("wcLocked") or change.get("item") == "incomplete"
                   for change in after["changes"]):
                raise SystemExit(f"SVN working copy still requires cleanup: {entry.id}")
            cleaned.append(entry.id)
    return {"ok": True, "workspaceKey": workspace["workspaceKey"], "cleaned": cleaned}


def diff(workspace: dict, *, logical_path: str, remote=False) -> dict:
    require_capability(workspace, "status")
    entry, path, relative = _entry_and_path(workspace, logical_path)
    if not remote and not path.is_file():
        raise SystemExit(f"SVN diff target is not a file: {logical_path}")
    with operation_lock(workspace, "manifest-diff", shared=True):
        if remote:
            current = svn_status(entry.root, remote=True, settings=workspace["svn"])
            remote_change = next(
                (item for item in current.get("remoteChanges") or [] if item["path"] == relative),
                None,
            )
            if not remote_change:
                raise SystemExit(f"SVN path is no longer a remote change: {logical_path}")
            local_bytes = path.read_bytes() if path.is_file() else b""
            if remote_change.get("item") == "deleted":
                remote_bytes = b""
            else:
                entry_url = svn_info(entry.root)["url"]
                remote_url = f"{entry_url}/{quote(relative, safe='/')}"
                remote_result = run_remote_svn_binary(
                    ["cat", "-r", "HEAD", "--", remote_url],
                    workspace["svn"],
                    check=False,
                )
                if remote_result.returncode:
                    message = (remote_result.stderr or remote_result.stdout).decode(
                        "utf-8", errors="replace"
                    ).strip()
                    raise SystemExit(message or f"Unable to read SVN HEAD: {logical_path}")
                remote_bytes = remote_result.stdout
            local_content = decode_source(local_bytes)[0]
            remote_content = decode_source(remote_bytes)[0]
            readable_local, readable_remote = _readable_page_pair(entry, relative, local_content, remote_content)
            output = "".join(
                difflib.unified_diff(
                    local_content.splitlines(keepends=True),
                    remote_content.splitlines(keepends=True),
                    fromfile=f"{logical_path} (working copy)",
                    tofile=f"{logical_path} (SVN HEAD)",
                )
            )
            return {
                "ok": True,
                "workspaceKey": workspace["workspaceKey"],
                "workingCopyId": entry.id,
                "path": logical_path,
                "comparison": "remote",
                "localContent": local_content,
                "remoteContent": remote_content,
                "readableLocalContent": readable_local,
                "readableRemoteContent": readable_remote,
                "diff": output,
            }
        base_result = run_svn_binary(["cat", "-r", "BASE", "--", str(path)], check=False)
        if base_result.returncode:
            change = next(
                (item for item in svn_path_changes(entry.root, path) if item["path"] == relative),
                None,
            )
            if not change or change.get("item") not in {"added", "unversioned"}:
                message = (base_result.stderr or base_result.stdout).decode("utf-8", errors="replace").strip()
                raise SystemExit(message or f"Unable to read SVN BASE: {logical_path}")
            base_bytes = b""
        else:
            base_bytes = base_result.stdout
        working_bytes = path.read_bytes()
    base_content = decode_source(base_bytes)[0]
    working_content = decode_source(working_bytes)[0]
    readable_base, readable_working = _readable_page_pair(entry, relative, base_content, working_content)
    output = "".join(
        difflib.unified_diff(
            base_content.splitlines(keepends=True),
            working_content.splitlines(keepends=True),
            fromfile=f"{logical_path} (SVN BASE)",
            tofile=f"{logical_path} (working copy)",
        )
    )
    return {
        "ok": True,
        "workspaceKey": workspace["workspaceKey"],
        "workingCopyId": entry.id,
        "path": logical_path,
        "baseContent": base_content,
        "workingContent": working_content,
        "readableBaseContent": readable_base,
        "readableWorkingContent": readable_working,
        "diff": output,
    }


def _conflict_artifact(entry: ScopeEntry, target: Path, value: str, label: str) -> Path:
    artifact = Path(value)
    if not artifact.is_absolute():
        artifact = target.parent / artifact
    artifact = artifact.resolve()
    root = entry.root.resolve()
    if root not in artifact.parents or not artifact.is_file():
        raise SystemExit(f"SVN {label} conflict artifact is missing or outside the working copy")
    return artifact


def conflict_details(workspace: dict, *, logical_path: str) -> dict:
    """Return the four physical files required by VS Code's merge editor."""

    require_capability(workspace, "status")
    entry, path, relative = _entry_and_path(workspace, logical_path)
    if not source_path_writable(entry, relative) or not path.is_file():
        raise SystemExit(f"SVN conflict target is not an editable file: {logical_path}")
    with operation_lock(workspace, "manifest-conflict-details", shared=True):
        change = next(
            (item for item in svn_path_changes(entry.root, path) if item["path"] == relative),
            None,
        )
        if not change or change.get("item") != "conflicted" or change.get("treeConflicted"):
            raise SystemExit(f"SVN path is no longer a text conflict: {logical_path}")
        result = run_svn(["info", "--xml", "--", str(path)])
        conflict = ET.fromstring(result.stdout).find(".//conflict")
        if conflict is None:
            raise SystemExit(f"SVN text conflict metadata is missing: {logical_path}")
        previous_base = _conflict_artifact(
            entry, path, conflict.findtext("prev-base-file") or "", "previous-base"
        )
        previous_working = _conflict_artifact(
            entry, path, conflict.findtext("prev-wc-file") or "", "local"
        )
        current_base = _conflict_artifact(
            entry, path, conflict.findtext("cur-base-file") or "", "incoming"
        )
    return {
        "ok": True,
        "workspaceKey": workspace["workspaceKey"],
        "workingCopyId": entry.id,
        "path": logical_path,
        "basePath": str(previous_base),
        "input1Path": str(previous_working),
        "input2Path": str(current_base),
        "resultPath": str(path.resolve()),
    }


def resolve_conflict(workspace: dict, *, logical_path: str) -> dict:
    """Mark an already edited physical checkout file as the resolved result."""

    require_capability(workspace, "edit")
    entry, path, relative = _entry_and_path(workspace, logical_path)
    if not source_path_writable(entry, relative) or not path.is_file():
        raise SystemExit(f"SVN conflict target is not an editable file: {logical_path}")
    with operation_lock(workspace, "manifest-resolve-conflict"):
        change = next(
            (item for item in svn_path_changes(entry.root, path) if item["path"] == relative),
            None,
        )
        if not change or change.get("item") != "conflicted" or change.get("treeConflicted"):
            raise SystemExit(f"SVN path is no longer a text conflict: {logical_path}")
        run_svn(["resolve", "--accept", "working", "--", str(path)])
        remaining = next(
            (item for item in svn_path_changes(entry.root, path) if item["path"] == relative),
            None,
        )
        if remaining and (
            remaining.get("item") == "conflicted" or remaining.get("treeConflicted")
        ):
            raise SystemExit(f"SVN conflict remains after resolve: {logical_path}")
        after = svn_status(entry.root)
        accept_refreshed_files(
            workspace,
            [{"id": entry.id, "paths": [logical_path], "after": after}],
        )
    return {
        "ok": True,
        "action": "conflict-resolved",
        "workspaceKey": workspace["workspaceKey"],
        "workingCopyId": entry.id,
        "path": logical_path,
        "files": [logical_path],
    }


def history(workspace: dict, *, logical_path: str, limit=20) -> dict:
    require_capability(workspace, "history")
    entry, path, _relative = _entry_and_path(workspace, logical_path)
    if not path.exists():
        raise SystemExit(f"SVN history target does not exist: {logical_path}")
    bounded_limit = max(1, min(int(limit), 100))
    with operation_lock(workspace, "manifest-history", shared=True):
        result = run_remote_svn(["log", "--xml", "--limit", str(bounded_limit), str(path)], workspace["svn"])
    return {
        "ok": True,
        "workspaceKey": workspace["workspaceKey"],
        "workingCopyId": entry.id,
        "path": logical_path,
        "xml": result.stdout,
    }


def blame(workspace: dict, *, logical_path: str, start_line: int = 1, end_line: int = 100) -> dict:
    """Read at most 200 physical SVN lines, with an exact authorized path and byte ceiling."""
    require_capability(workspace, "history")
    if (isinstance(start_line, bool) or isinstance(end_line, bool)
            or not isinstance(start_line, int) or not isinstance(end_line, int)
            or not 1 <= start_line <= end_line or end_line - start_line >= 200):
        raise ValueError("blame requires a positive line range of at most 200 lines")
    entry, path, _relative = _entry_and_path(workspace, logical_path)
    if not path.is_file():
        raise SystemExit("SVN blame source is missing")
    with operation_lock(workspace, "manifest-blame", shared=True):
        raw = path.read_bytes()
        if len(raw) > 8 * 1024 * 1024:
            raise SystemExit("SVN blame source exceeds the 8 MiB inspection limit")
        baseline = run_svn_binary(["cat", "-r", "BASE", "--", str(path)]).stdout
        if len(baseline) > 8 * 1024 * 1024:
            raise SystemExit("SVN blame baseline exceeds the 8 MiB inspection limit")
        lines = decode_source(baseline)[0].splitlines()
        if start_line > len(lines):
            raise ValueError("startLine exceeds source length")
        end_line = min(end_line, len(lines))
        # SVN blame has no line-range option: fetch metadata, then return only
        # the requested window. Never include unbounded source bodies in MCP.
        result = run_remote_svn(["blame", "--xml", "-r", "BASE", "--", str(path)], workspace["svn"])
        if len(result.stdout) > 16 * 1024 * 1024:
            raise SystemExit("SVN blame metadata exceeds the inspection limit")
        tree = ET.fromstring(result.stdout)
        entries = []
        remaining = 24_000
        for node in tree.findall(".//entry"):
            number = int(node.get("line-number", "0"))
            if not start_line <= number <= end_line:
                continue
            commit = node.find("commit")
            content = lines[number - 1]
            kept = content[:remaining]
            remaining -= len(kept)
            entries.append({"line": number, "revision": commit.get("revision", "") if commit is not None else "",
                            "author": commit.findtext("author", "") if commit is not None else "",
                            "date": commit.findtext("date", "") if commit is not None else "",
                            "content": kept, "truncated": len(kept) < len(content)})
        if file_hash(path) != hashlib.sha256(raw).hexdigest():
            raise SystemExit("SVN blame source changed during inspection")
    truncated = any(item["truncated"] for item in entries)
    return {"workspaceKey": workspace["workspaceKey"], "workingCopyId": entry.id,
            "sourcePath": logical_path, "startLine": start_line, "endLine": end_line,
            "lines": entries, "complete": not truncated, "truncated": truncated,
            "coordinateKind": "svn-base-line", "sourceHash": hashlib.sha256(baseline).hexdigest(),
            "localSourceHash": hashlib.sha256(raw).hexdigest(),
            "warnings": ["Content and authors refer to SVN BASE; local uncommitted modifications are excluded"]}


def _candidate_records(
    workspace: dict,
    session: dict,
    *,
    working_copy_ids: set[str] | list[str] | None = None,
    on_progress: ProgressCallback = None,
) -> tuple[list[dict], list[dict]]:
    current_status = status(
        workspace,
        working_copy_ids=working_copy_ids,
        on_progress=on_progress,
    )
    candidates = []
    for change in current_status["changes"]:
        if not change.get("selectable"):
            continue
        record = session["files"].get(change["path"]) or {}
        candidates.append(
            {
                "id": str(uuid.uuid4()),
                "workingCopyId": change["workingCopyId"],
                "scopeEntryId": change["scopeEntryId"],
                "path": change["path"],
                "sourceHash": change["sourceHash"],
                "objectType": record.get("objectType") or change["category"],
                "objectId": record.get("objectId") or Path(change["path"]).name,
                "funId": record.get("funId") or "",
                "sessionManaged": bool(change.get("sessionManaged")),
            }
        )
    if not candidates:
        raise SystemExit("当前项目没有可安全保存或撤销的 SVN 修改文件")
    blockers = [
        change
        for change in current_status["changes"]
        if not change.get("selectable")
    ]
    return candidates, blockers


def ensure_review_session(workspace):
    """Open the workspace ledger explicitly before reviewing external modifications."""
    require_capability(workspace, "status")
    with operation_lock(workspace, "open-review-session", blocking=True):
        session = load_session(workspace)
        if not session_path(workspace).exists():
            atomic_json(session_path(workspace), session)
        return {"ok": True, "workspaceKey": workspace["workspaceKey"], "sessionId": session["sessionId"]}


def preview(
    workspace: dict,
    *,
    action: str,
    session_id: str,
    working_copy_ids: set[str] | list[str] | None = None,
    on_progress: ProgressCallback = None,
) -> dict:
    if action == "revert":
        require_capability(workspace, "revert")
    elif action == "platform-save":
        require_capability(workspace, "platform_save")
        require_enabled(workspace)
    else:
        raise SystemExit(f"Unsupported SVN selection action: {action}")
    session = load_session(workspace)
    if not session_id or session_id != session.get("sessionId"):
        raise SystemExit("SVN edit session is missing or expired")
    _progress(on_progress, f"{action}｜生成可选文件和阻断项")
    candidates, blockers = _candidate_records(
        workspace,
        session,
        working_copy_ids=working_copy_ids,
        on_progress=on_progress,
    )
    now = dt.datetime.now(dt.timezone.utc)
    token = str(uuid.uuid4())
    record = {
        "version": TOKEN_VERSION,
        "workspaceKey": workspace["workspaceKey"],
        "sessionId": session_id,
        "action": action,
        "token": token,
        "createdAt": now.isoformat(),
        "expiresAt": (now + dt.timedelta(seconds=TOKEN_TTL_SECONDS)).isoformat(),
        "candidates": candidates,
        "blockers": blockers,
    }
    atomic_json(workspace["contextDir"] / TOKEN_FILE, record)
    _progress(on_progress, f"{action}｜预览完成 · 可选 {len(candidates)} 个文件 · 阻断 {len(blockers)} 个")
    return {
        "ok": True,
        "workspaceKey": workspace["workspaceKey"],
        "sessionId": session_id,
        "action": action,
        "selectionToken": token,
        "expiresAt": record["expiresAt"],
        "candidates": candidates,
        "blockers": blockers,
        "pendingDeliveries": [_delivery_view(item) for item in _deliveries(_platform_state(workspace))[-20:]
                              if item.get("status") in {"PARTIAL", "IN_PROGRESS"}] if action == "platform-save" else [],
    }


def _load_selection(workspace: dict, *, action: str, session_id: str, token: str, candidate_ids: list[str]):
    path = workspace["contextDir"] / TOKEN_FILE
    try:
        record = json.loads(path.read_text(encoding="utf-8"))
    except (OSError, json.JSONDecodeError) as error:
        raise SystemExit("SVN selection token is missing or invalid") from error
    now = dt.datetime.now(dt.timezone.utc)
    try:
        expires = dt.datetime.fromisoformat(record["expiresAt"])
    except (KeyError, ValueError) as error:
        raise SystemExit("SVN selection token has an invalid expiry") from error
    if (
        record.get("version") != TOKEN_VERSION
        or record.get("workspaceKey") != workspace["workspaceKey"]
        or record.get("sessionId") != session_id
        or record.get("action") != action
        or record.get("token") != token
        or expires <= now
    ):
        raise SystemExit("SVN selection token is expired or does not match the request")
    selected_ids = list(dict.fromkeys(str(value) for value in candidate_ids if str(value)))
    if not selected_ids:
        raise SystemExit("Select at least one SVN file")
    candidates_by_id = {item["id"]: item for item in record.get("candidates") or []}
    if any(candidate_id not in candidates_by_id for candidate_id in selected_ids):
        raise SystemExit("SVN selection contains an unknown candidate")
    selected = [candidates_by_id[candidate_id] for candidate_id in selected_ids]
    return path, selected


def _revalidate_selected(
    workspace: dict,
    selected: list[dict],
    *,
    require_remote_current: bool,
    on_progress: ProgressCallback = None,
    phase: str = "提交前校验",
) -> tuple[ScopeEntry, list[Path]]:
    scope = load_authorized_scope(workspace)
    entry_id = selected[0]["workingCopyId"]
    entry = next((value for value in scope.entries if value.id == entry_id), None)
    if entry is None:
        raise SystemExit("Selected SVN working copy is no longer authorized")
    label = scope_entry_label(workspace, entry)
    current = svn_scm_status_lightweight(entry.root)
    changes_by_path = {change["path"]: change for change in current.get("changes") or []}
    targets = []
    for candidate in selected:
        candidate_entry, path, relative = resolve_authorized_path(scope, candidate["path"])
        change = changes_by_path.get(relative)
        safe = (
            candidate_entry.id == entry.id
            and source_path_writable(candidate_entry, relative)
            and path.is_file()
            and candidate["sourceHash"] == file_hash(path)
            and change
            and change.get("item") == "modified"
            and change.get("properties") in {"", "normal", "none"}
            and not any(change.get(key) for key in ("treeConflicted", "switched", "copied", "wcLocked"))
        )
        if not safe:
            raise SystemExit(f"Selected SVN file changed after preview: {candidate['path']}")
        targets.append(path)
    if require_remote_current:
        remote_result = run_remote_svn(
            ["status", "--xml", "--show-updates", *map(str, targets)],
            workspace["svn"],
        )
        root = ET.fromstring(remote_result.stdout)
        outdated = []
        for node in root.findall(".//entry"):
            repository = node.find("repos-status")
            if repository is None:
                continue
            item = repository.get("item", "")
            properties = repository.get("props", "")
            if item not in {"", "none", "normal"} or properties not in {"", "none", "normal"}:
                outdated.append(node.get("path") or "")
        if outdated:
            raise SystemExit(
                "Selected SVN file is out of date: "
                + ", ".join(Path(value).name for value in outdated[:10])
            )
    _progress(on_progress, f"{label}｜{phase}通过 · {len(targets)} 个文件")
    return entry, targets


def _selected_groups(selected: list[dict]) -> list[list[dict]]:
    grouped = {}
    for candidate in selected:
        grouped.setdefault(candidate["workingCopyId"], []).append(candidate)
    return list(grouped.values())


def _clear_selected_session(workspace: dict, session: dict, selected: list[dict]) -> None:
    selected_paths = {item["path"] for item in selected}
    for logical_path in selected_paths:
        session["files"].pop(logical_path, None)
    session["documents"] = {
        key: value
        for key, value in session["documents"].items()
        if value.get("sourcePath") not in selected_paths
    }
    atomic_json(session_path(workspace), session)


def revert(
    workspace: dict,
    *,
    session_id: str,
    selection_token: str,
    candidate_ids: list[str],
    on_progress: ProgressCallback = None,
) -> dict:
    require_capability(workspace, "revert")
    with operation_lock(workspace, "manifest-revert"):
        _progress(on_progress, "放弃本地修改｜读取选择并重新校验")
        token_path, selected = _load_selection(
            workspace,
            action="revert",
            session_id=session_id,
            token=selection_token,
            candidate_ids=candidate_ids,
        )
        session = load_session(workspace)
        prepared = [
            (
                group,
                *_revalidate_selected(
                    workspace,
                    group,
                    require_remote_current=False,
                    on_progress=on_progress,
                    phase="放弃前校验",
                ),
            )
            for group in _selected_groups(selected)
        ]
        groups = []
        total = len(prepared)
        for index, (group, entry, targets) in enumerate(prepared, 1):
            _progress(
                on_progress,
                f"[{index}/{total}] {scope_entry_label(workspace, entry)}｜放弃｜执行 SVN revert · "
                f"{len(targets)} 个文件",
            )
            run_svn(["revert", *map(str, targets)])
            groups.append({"workingCopyId": entry.id, "files": [item["path"] for item in group]})
            _progress(on_progress, f"[{index}/{total}] {scope_entry_label(workspace, entry)}｜放弃｜完成")
        _progress(on_progress, "放弃本地修改｜清理 Nexus 编辑会话")
        _clear_selected_session(workspace, session, selected)
        token_path.unlink(missing_ok=True)
        _progress(on_progress, f"放弃本地修改｜完成 · {len(selected)} 个文件")
        return {
            "ok": True,
            "action": "reverted",
            "workspaceKey": workspace["workspaceKey"],
            "files": [item["path"] for item in selected],
            "groups": groups,
        }


def platform_save(
    workspace: dict,
    *,
    session_id: str,
    selection_token: str,
    candidate_ids: list[str],
    message: str,
    on_progress: ProgressCallback = None,
) -> dict:
    require_capability(workspace, "platform_save")
    require_enabled(workspace)
    commit_message = str(message or "").strip()
    with operation_lock(workspace, "manifest-platform-save"):
        token_path, selected = _load_selection(
            workspace,
            action="platform-save",
            session_id=session_id,
            token=selection_token,
            candidate_ids=candidate_ids,
        )
        session = load_session(workspace)
        selected_groups = _selected_groups(selected)
        _progress(
            on_progress,
            f"提交本地修改｜校验选择 · {len(selected_groups)} 个分组 / {len(selected)} 个文件",
        )
        prepared = [
            (
                group,
                *_revalidate_selected(
                    workspace,
                    group,
                    require_remote_current=True,
                    on_progress=on_progress,
                    phase="提交前校验",
                ),
            )
            for group in selected_groups
        ]
        saved_groups = []
        delivery = {"deliveryId": uuid.uuid4().hex[:12], "status": "IN_PROGRESS",
                    "files": [], "groups": [], "remainingFiles": [item["path"] for item in selected],
                    "remainingCandidates": [{key: item[key] for key in ("workingCopyId", "path", "sourceHash")} for item in selected],
                    "createdAt": dt.datetime.now(dt.timezone.utc).isoformat(), "committedAt": "",
                    "nextAction": "Inspect SVN status and create a fresh platform-save preview before retrying"}
        _record_delivery(workspace, delivery)
        attempted = False
        try:
            total = len(prepared)
            for index, (group, entry, targets) in enumerate(prepared, 1):
                label = scope_entry_label(workspace, entry)
                _progress(
                    on_progress,
                    f"[{index}/{total}] {label}｜提交中 · "
                    f"{len(targets)} 个文件",
                )
                descriptor, message_path = tempfile.mkstemp(
                    prefix="svn-message-", suffix=".txt", dir=workspace["contextDir"]
                )
                try:
                    with os.fdopen(descriptor, "w", encoding="utf-8") as handle:
                        handle.write(commit_message)
                        handle.write("\n")
                    require_live_upload(workspace)
                    attempted = True
                    result = run_remote_svn(
                        ["commit", "--file", message_path, *map(str, targets)],
                        workspace["svn"],
                    )
                finally:
                    try:
                        os.unlink(message_path)
                    except FileNotFoundError:
                        pass
                after = svn_scm_status_lightweight(entry.root)
                remaining = {change["path"] for change in after.get("changes") or []}
                for target in targets:
                    relative = target.resolve().relative_to(entry.root.resolve()).as_posix()
                    if relative in remaining:
                        raise SystemExit(f"SVN commit did not clean the selected file: {relative}")
                revision = run_svn(["info", "--show-item", "revision", str(targets[0])]).stdout.strip()
                if not revision.isdecimal():
                    raise SystemExit("SVN commit result has no confirmed numeric revision; inspect SVN history before retrying")
                saved_groups.append(
                    {
                        "workingCopyId": entry.id,
                        "revision": revision,
                        "files": [item["path"] for item in group],
                        "svnOutput": result.stdout,
                    }
                )
                _progress(on_progress, f"[{index}/{total}] {label}｜提交完成 · r{revision}")
                completed_paths = {path for saved in saved_groups for path in saved["files"]}
                delivery.update(status="IN_PROGRESS", groups=[{key: saved[key] for key in ("workingCopyId", "revision", "files")} for saved in saved_groups],
                                files=[item["path"] for item in selected if item["path"] in completed_paths],
                                remainingFiles=[item["path"] for item in selected if item["path"] not in completed_paths],
                                remainingCandidates=[{key: item[key] for key in ("workingCopyId", "path", "sourceHash")} for item in selected if item["path"] not in completed_paths],
                                workingCopyId=entry.id, lastCommittedRevision=revision,
                                committedAt=dt.datetime.now(dt.timezone.utc).isoformat(), outcomeUncertain=False)
                _record_delivery(workspace, delivery)
                attempted = False
                _clear_selected_session(workspace, session, group)
        except (Exception, SystemExit) as error:
            completed = "、".join(
                f"{group['workingCopyId']}@r{group['revision']}" for group in saved_groups
            ) or "无"
            delivery.update(status="PARTIAL", outcomeUncertain=attempted,
                            nextAction="Inspect SVN status/history, create a fresh platform-save preview and select only still-modified files")
            _record_delivery(workspace, delivery)
            raise SystemExit(
                f"提交中断（已完成：{completed}；回执：{delivery['deliveryId']}）\n{_format_commit_error(error)}\n"
                "已确认组已记录；请重新预览，仅选择仍有修改的文件，勿重用旧选择令牌。"
            ) from error
        finally:
            token_path.unlink(missing_ok=True)
        revisions = [group["revision"] for group in saved_groups]
        delivery.update(status="COMPLETE", remainingFiles=[], remainingCandidates=[], outcomeUncertain=False,
                        nextAction="", committedAt=dt.datetime.now(dt.timezone.utc).isoformat())
        _record_delivery(workspace, delivery)
        platform_state = _platform_state(workspace)
        _progress(
            on_progress,
            f"提交本地修改｜完成 · {len(saved_groups)} 个分组 / {len(selected)} 个文件 · "
            f"r{'、'.join(revisions)}",
        )
        return {
            "ok": True,
            "action": "saved-to-guthon",
            "workspaceKey": workspace["workspaceKey"],
            "workingCopyId": saved_groups[-1]["workingCopyId"],
            "revision": revisions[-1],
            "revisions": revisions,
            "groups": saved_groups,
            "files": platform_state["files"],
            "deliveryId": delivery["deliveryId"],
            "svnOutput": "\n".join(group["svnOutput"] for group in saved_groups),
        }
