"""Bind an API save to one reviewed checkout, without publishing during preflight."""

import json
import sqlite3

from common.persistence import file_lock
from common.command_errors import CommandError
from common.workspace_source_upload import require_live_upload
from .change_bundle import IDENTITY
from .client import ApiError
from .editor_state import assert_writable
from .progress import phase, stage
from .store import digest, merge_incoming


def fingerprint(workspace, item):
    return digest(json.dumps([
        workspace["workspaceKey"], workspace.get("workspaceBinding"), item["path"],
        item["metadata"], item["baseHash"], item["sourceHash"], item["readonly"],
    ], sort_keys=True, ensure_ascii=False))


def target_hash(operation, path, metadata):
    """Bind recovery to the original object, independent of later content or version changes."""
    identity = {key: str(metadata[key]) for key in (*IDENTITY, "pkid", "configId", "pageType") if key in metadata}
    return digest(json.dumps([operation.get("workspaceKey"), operation.get("serverUrl"), path, identity],
                             sort_keys=True, ensure_ascii=False))


def check_recovery_target(operation, result, metadata, *, incoming=None):
    # Older receipts have only the path. Still require the incoming identity
    # to agree with the checkout before a pull can replace that evidence.
    current = target_hash(operation, result["path"], metadata)
    expected = result.get("targetHash", current)
    if incoming is not None:
        downloaded = target_hash(operation, incoming.path, {**incoming.metadata, "sourceType": incoming.kind})
        if downloaded != current:
            raise ApiError("API_IDENTITY_MISMATCH", "下载对象与未决上传的源码身份不一致，请先核对原操作")
    if expected != current:
        raise ApiError("API_IDENTITY_MISMATCH", "原上传对象与当前源码身份不一致，请按原操作编号核对，不能重发")


def check_local(store, item, expected):
    if fingerprint(store.workspace, item) != expected:
        raise ApiError("API_SOURCE_STALE", "确认后源码、基线或项目绑定已变化，请重新审阅")
    if store._conflict_path(item["path"]).exists():
        raise ApiError("API_MERGE_CONFLICT", "此源码有待确认的合并，请先处理冲突")


def check_remote(store, current, remote, operation_id):
    """An unreviewed merge belongs in the conflict UI, never in the working file."""
    path = current["path"]
    if remote.path != path or remote.kind != current["metadata"]["sourceType"] or remote.readonly:
        raise ApiError("API_IDENTITY_MISMATCH", "平台对象身份或可写状态已变化，未上传")
    metadata = {**remote.metadata, "sourceType": remote.kind, "remoteHash": digest(remote.content)}
    version = current["metadata"].get("versionMac")
    same_version = str(version or "") == str(metadata.get("versionMac") or "")
    if metadata["remoteHash"] == current["baseHash"] and same_version:
        return
    base, local = current["baseContent"], current["content"]
    candidate = merge_incoming(path, base, local, remote.content, current["metadata"], metadata)
    review = {
        "operationId": operation_id, "workspaceKey": store.workspace["workspaceKey"],
        "sourceHash": current["sourceHash"], "baseHash": current["baseHash"],
        "candidateHash": digest(candidate) if candidate is not None else None,
    }
    with file_lock(store.directory / "source.lock"):
        check_local(store, store.read(path), fingerprint(store.workspace, current))
        store.record_conflict(remote, base, metadata, review=review)
    if candidate is None:
        raise ApiError("API_MERGE_CONFLICT", "本地与平台有冲突，保留本地原文，请先处理冲突")
    raise ApiError("API_SOURCE_STALE", "平台版本已变化，已保留本地原文，请在冲突中审阅合并候选")


def live_workspace(workspace):
    try:
        return require_live_upload(workspace)
    except CommandError as error:
        code = "API_SOURCE_STALE" if error.error_code == "WORKSPACE_BINDING_STALE" else error.error_code
        raise ApiError(code, str(error)) from error


def before_send(store, current, operation, result):
    """Check the live permission, binding, draft and file again at dispatch."""
    workspace, path = store.workspace, current["path"]
    live = live_workspace(workspace)
    assert_writable(live, [path])
    check_local(store, store.read(path), fingerprint(workspace, current))
    result["targetHash"] = target_hash(operation, path, current["metadata"])


def publish_verified(store, files, submitted, result):
    """A failed mirror never turns a verified save into a retryable write."""
    stage("本地源码更新")
    try:
        return store.publish(files, uploaded_content={result["path"]: submitted})
    except (ApiError, OSError, sqlite3.Error) as error:
        result.update(stage="REMOTE_VERIFIED_LOCAL_PENDING", platformResult="VERIFIED",
                      readbackStatus="VERIFIED", localWrite="PENDING", receiptStatus="PENDING",
                      code=getattr(error, "code", "API_LOCAL_PUBLISH_FAILED"),
                      message="平台已保存并回读，本地同步失败，请按原操作编号核对，切勿再次上传")
        raise ApiError("API_LOCAL_AFTER_UPLOAD_PENDING", result["message"]) from error


def refresh_index(workspace, paths):
    """Keep verified saves distinguishable from a failed local index refresh."""
    from .index import update

    try:
        with phase("索引核对与更新"):
            return update(workspace, paths)
    except (ApiError, OSError, sqlite3.Error, RuntimeError) as error:
        return {"complete": False, "code": getattr(error, "code", "API_INDEX_UPDATE_FAILED")}
