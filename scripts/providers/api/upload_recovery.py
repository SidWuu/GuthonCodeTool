"""Compare an unresolved API upload to the platform. Never send the original mutation."""

from datetime import datetime, timezone
import json

from common.persistence import file_lock
from . import page_source, procedure_save, upload_review
from .client import ApiError
from .download import fetch_object
from .editor_state import assert_writable
from .store import ApiStore, digest
from .upload_history import UNVERIFIED, require_verifiable, submitted_text
from .workspace import settings


def _review_hash(store, operation, row, current, observed):
    # Bind the decision to a single receipt and object, including subsequent
    # local edits, changes of server, checkout ownership and platform version.
    return digest(json.dumps([
        operation["operationId"], operation["workspaceKey"], operation["serverUrl"], row,
        upload_review.fingerprint(store.workspace, current), observed,
    ], sort_keys=True))


def _unacknowledged(store, operation, row, current):
    path = row["path"]
    folder = store.directory / "operations" / operation["operationId"]
    return (operation.get("workspaceKey") == store.workspace["workspaceKey"]
            and operation.get("serverUrl") == settings(store.workspace)["serverUrl"]
            and current["metadata"].get("sourceType") == "procedure"
            and not current["readonly"] and not current["metadata"].get("remoteDeleted")
            and row["stage"] == "UNKNOWN" and row.get("code") == "API_REMOTE_RESULT_UNKNOWN"
            and row.get("platformResult") == "UNKNOWN" and row.get("localWrite") == "NOT_STARTED"
            and row.get("readbackStatus") == "UNKNOWN" and row.get("receiptStatus") == "UNKNOWN"
            and row.get("dispatchStatus") not in {"ACKNOWLEDGED", "VERIFIED"}
            and row.get("procedureProtocol") in (None, procedure_save.PROTOCOL)
            and not any(k in row for k in ("acceptedHash", "acceptedVersion", "nativeAcceptedVersion",
                                           "remoteHash", "saveAcknowledged", "pageProtocol", "resolution"))
            and not (folder / ("accepted-" + digest(path) + ".txt")).exists()
            and row.get("beforeHash") == current["baseHash"] != current["sourceHash"] == row.get("submittedHash")
            and not store._conflict_path(path).exists())


def _record_decision(store, operation, row, current, review_hash, *, evidence=None):
    path = row["path"]
    live = upload_review.live_workspace(store.workspace)
    assert_writable(live, [path])
    upload_review.check_local(store, store.read(path), upload_review.fingerprint(store.workspace, current))
    if not _unacknowledged(store, operation, row, current):
        raise ApiError("API_SOURCE_STALE", "核对条件已变化，请保留原记录")
    submitted_text(store, operation, row)
    decision = "CONFIRMED_NOT_SAVED" if evidence else "FIRST_SAVE_READY"
    proof = {"decision": decision, "checkedAt": datetime.now(timezone.utc).isoformat(),
             "previousStage": row["stage"], "previousCode": row["code"], "remoteHash": current["baseHash"],
             "version": current["metadata"].get("versionMac"), "reviewHash": review_hash,
             "original": dict(row)}
    if evidence:
        proof["evidence"] = evidence
    # Keep the original facts for audit. This is neither a verified save nor
    # permission to reuse the operation ID for a second platform request.
    row.pop("dispatchStatus", None)  # Older clients copied the in-flight status onto the row.
    row.update(stage=decision, resolution=proof, receiptStatus="RESOLVED", platformResult="UNCONFIRMED",
               readbackStatus="BASELINE_UNCHANGED", localWrite="NOT_STARTED", recoveryActions=[])
    row.pop("code", None)
    if evidence:
        row["message"] = "已按平台记录确认未保存，请重新审阅上传"
    elif row.get("procedureProtocol") == procedure_save.PROTOCOL:
        reason = row.get("saveFailure") or "未收到有效保存应答"
        row["message"] = f"{reason}。谷神仍是初始版本，本地修改已保留，未重发"
    else:
        row["message"] = "谷神仍无版本，平台正文与初始基线一致。请审阅首次保存，本次未上传"


def check_first_save(store, client, operation, row, current, incoming):
    """Return whether the original result was handled, including a failed recheck."""
    if (not procedure_save.unversioned(current["metadata"])
            or not _unacknowledged(store, operation, row, current)):
        return False
    failure = None
    try:
        upload_review.check_recovery_target(operation, row, current["metadata"], incoming=incoming)
        bean = procedure_save.inspect_baseline(client, current, incoming)
        review_hash = _review_hash(store, operation, row, current, bean)
    except ApiError as error:
        failure = error
    with file_lock(store.directory / "source.lock"):
        # The batch header can already be marked in-flight by a preceding row.
        persisted = store.operation(operation["operationId"])
        if any(persisted.get(k) != operation.get(k) for k in
               ("workspaceKey", "serverUrl", "operationId", "kind", "paths", "results")):
            raise ApiError("API_SOURCE_STALE", "核对时原回执已变化，未处理首次保存")
        if not failure:
            try:
                _record_decision(store, operation, row, current, review_hash)
            except ApiError as error:
                failure = error
        if failure:
            row["message"] = f"暂时无法首次保存。{failure}。已保留本地修改，未重新上传。"
    return True


def _load(store, client, payload):
    operation_id, path = payload.get("operationId"), payload.get("path")
    if not isinstance(path, str) or not path or not operation_id:
        raise ApiError("API_INPUT_INVALID", "需要原操作编号和精确源码路径")
    operation = store.operation(operation_id)
    workspace = store.workspace
    if (operation.get("kind") != "upload" or operation.get("workspaceKey") != workspace["workspaceKey"]
            or operation.get("serverUrl") != client.root_url or client.root_url != settings(workspace)["serverUrl"]):
        raise ApiError("API_IDENTITY_MISMATCH", "回执与项目或当前登录平台不一致")
    require_verifiable(operation, operation_id, workspace["workspaceKey"], directory=store.directory)
    matches = [r for r in operation["results"] if r["path"] == path and r["stage"] in UNVERIFIED]
    if len(matches) != 1:
        raise ApiError("API_OPERATION_INVALID", "此文件已处理或不属于本次未决上传，请刷新原记录")
    row = matches[0]
    current = store.read(path)
    upload_review.check_recovery_target(operation, row, current["metadata"])
    return operation, row, current


def _inspect(store, client, operation, row, current):
    path = row["path"]
    meta = current["metadata"]
    kind = meta["sourceType"]
    can_resolve = False
    bean = None
    reason = "请对照谷神修改历史，核实保存账号、时间和版本。没有确证请保留原记录"
    if row.get("pageProtocol") == "native-json":
        _, model = page_source.submission_snapshot(store, operation, row)
        observed = page_source.read(client, meta, check_info=True, require_checkout_owner=False)
        submitted = json.dumps(model, ensure_ascii=False, sort_keys=True, indent=2)
        remote = json.dumps(observed.model, ensure_ascii=False, sort_keys=True, indent=2)
        version = observed.version
        reason = "核对谷神页面修改历史中的保存版本和当前版本。版本不一致时请保留回执，不要覆盖较新的页面"
    else:
        submitted = submitted_text(store, operation, row)
        files = fetch_object(client, meta)
        exact = [file for file in files if file.path == path and file.kind == kind]
        if len(exact) != 1:
            raise ApiError("API_IDENTITY_MISMATCH", "未找到唯一的平台原对象，保留原记录")
        incoming = exact[0]
        upload_review.check_recovery_target(operation, row, meta, incoming=incoming)
        remote, version = incoming.content, incoming.metadata.get("versionMac")
        if row.get("procedureProtocol") == procedure_save.PROTOCOL and row.get("saveAcknowledged") and (
                not version or row.get("acceptedVersion", version) != version):
            reason = "首次保存已有应答，谷神版本尚未匹配。请在谷神核对当前版本并保留原记录"
        elif digest(remote) == row.get("acceptedHash", row["submittedHash"]):
            reason = "平台正文已匹配，请回读原操作以核对并同步本地"
        elif _unacknowledged(store, operation, row, current):
            if procedure_save.unversioned(meta):
                reason = ("原操作尚未确认，平台版本或初始正文可能已有变化。请保留原记录，核对谷神修改历史。"
                          if version or digest(remote) != current["baseHash"] else
                          row.get("message") or "平台仍无版本。核对通过后会直接打开首次保存差异。")
            elif version and version == meta.get("versionMac") and digest(remote) == row["beforeHash"]:
                try:
                    bean = procedure_save.inspect_baseline(client, current, incoming)
                except ApiError as error:
                    reason = str(error)
                else:
                    can_resolve = True
                    reason = "版本和正文仍是原基线。请在谷神核对该函数的修改历史及请求记录，确认当次未保存后再结案"
            else:
                reason = "谷神版本或正文已有变化，请在谷神核对该函数的修改历史，保留原回执"
    return {
        "operationId": operation["operationId"], "workspaceKey": operation["workspaceKey"], "path": path,
        "sourceType": kind, "readonly": True, "submitted": submitted, "remote": remote,
        "submittedHash": digest(submitted), "remoteHash": digest(remote), "remoteVersion": version,
        "acceptedVersion": row.get("nativeAcceptedVersion") or row.get("acceptedVersion"),
        "canResolve": can_resolve, "reason": reason,
        "reviewHash": _review_hash(store, operation, row, current, [version, digest(remote), bean]),
    }


def review(workspace, client, payload):
    if set(payload) != {"operationId", "path"}:
        raise ApiError("API_INPUT_INVALID", "差异核对仅接受操作编号和路径")
    store = ApiStore(workspace)
    with file_lock(store.directory / "sync.lock"):
        return _inspect(store, client, *_load(store, client, payload))


def resolve(workspace, client, payload):
    """Record an explicit negative finding after a fresh read. Never force a platform retry."""
    evidence = payload.get("evidence")
    if (set(payload) != {"operationId", "path", "reviewHash", "evidence", "confirm"}
            or payload.get("confirm") is not True or not isinstance(evidence, str)
            or not 8 <= len(evidence.strip()) <= 500 or not evidence.isprintable()):
        raise ApiError("API_CONFIRMATION_REQUIRED", "请明确确认并填写 8 至 500 字的未保存核对依据")
    store = ApiStore(workspace)
    with file_lock(store.directory / "sync.lock"):
        operation, row, current = _load(store, client, payload)
        if not _unacknowledged(store, operation, row, current) or procedure_save.unversioned(current["metadata"]):
            raise ApiError("API_OPERATION_INVALID", "仅可核对未收到保存应答且已有版本的过程函数")
        snapshot = _inspect(store, client, operation, row, current)
        if not snapshot["canResolve"] or payload["reviewHash"] != snapshot["reviewHash"]:
            raise ApiError("API_SOURCE_STALE", "原回执、谷神版本或本地内容已变化，请重新核对")
        with file_lock(store.directory / "source.lock"):
            if store.operation(operation["operationId"]) != operation:
                raise ApiError("API_SOURCE_STALE", "核对时原回执已变化，未结案")
            _record_decision(store, operation, row, current, snapshot["reviewHash"], evidence=evidence.strip())
            from .sync import _enrich_upload_operation
            operation["stage"] = "PARTIAL"
            store._receipt(_enrich_upload_operation(workspace, operation))
    return {"operationId": operation["operationId"], "path": row["path"], "stage": row["stage"],
            "workspaceKey": workspace["workspaceKey"], "mutationRetried": False, "platformFinalSubmit": "NOT_PERFORMED"}
