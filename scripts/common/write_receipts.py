"""Unified write failure and recovery receipt contract across providers."""

from __future__ import annotations

MUTATION_STATES = ("NOT_STARTED", "PREPARED", "WRITE_STARTED", "REJECTED")

_MUTATION_ALIASES = {
    "NOT_STARTED": "NOT_STARTED",
    "PREPARED": "PREPARED",
    "PENDING": "PREPARED",
    "WRITE_STARTED": "WRITE_STARTED",
    "WRITING": "WRITE_STARTED",
    "DISPATCHING": "WRITE_STARTED",
    "REMOTE_REQUEST_STARTED": "WRITE_STARTED",
    "REMOTE_ACKNOWLEDGED": "WRITE_STARTED",
    "LOCAL_WRITTEN": "WRITE_STARTED",
    "VERIFIED": "WRITE_STARTED",
    "REMOTE_READBACK_VERIFIED": "WRITE_STARTED",
    "REMOTE_VERIFIED_LOCAL_CONFLICT": "WRITE_STARTED",
    "PLATFORM_ACKNOWLEDGED": "WRITE_STARTED",
    "REJECTED": "REJECTED",
    "REJECTED_BEFORE_WRITE": "REJECTED",
    "REMOTE_REJECTED": "REJECTED",
}


def recovery_action(action, label, command, args=None, *, safe_to_retry=False):
    """Build one machine-actionable recovery step."""
    if args is None:
        normalized_args = {}
    elif isinstance(args, dict):
        normalized_args = dict(args)
    elif isinstance(args, (list, tuple)):
        normalized_args = list(args)
    else:
        normalized_args = {"value": args}
    return {
        "action": str(action),
        "label": str(label),
        "command": str(command),
        "args": normalized_args,
        "safeToRetry": bool(safe_to_retry),
    }


def _normalize_recovery_actions(actions):
    if not actions:
        return []
    result = []
    for item in actions:
        if not isinstance(item, dict):
            continue
        result.append(
            recovery_action(
                item.get("action", "inspect"),
                item.get("label", item.get("action", "inspect")),
                item.get("command", ""),
                item.get("args"),
                safe_to_retry=bool(item.get("safeToRetry", item.get("safe_to_retry", False))),
            )
        )
    return result


def normalize_mutation_state(value, *, default="NOT_STARTED"):
    """Normalize mutation state to NOT_STARTED | PREPARED | WRITE_STARTED | REJECTED."""
    if isinstance(value, dict):
        value = value.get("state")
    if isinstance(value, str):
        upper = value.strip().upper()
        if upper in _MUTATION_ALIASES:
            return _MUTATION_ALIASES[upper]
    return default if default in MUTATION_STATES else "NOT_STARTED"


def build_write_receipt(
    *,
    operation_id,
    workspace_key,
    source_mode,
    object_identity=None,
    before_hash=None,
    after_hash=None,
    local_write="NOT_STARTED",
    receipt_status="PENDING",
    dispatch_status="NOT_APPLICABLE",
    platform_result="NOT_PERFORMED",
    readback_status="NOT_PERFORMED",
    recovery_actions=(),
    mutation="NOT_STARTED",
    extra=None,
):
    """Construct a structured write receipt adhering to the unified contract."""
    canonical = {
        "operationId": operation_id,
        "workspaceKey": workspace_key,
        "sourceMode": source_mode,
        "objectIdentity": object_identity if object_identity is not None else {},
        "beforeHash": before_hash,
        "afterHash": after_hash,
        "localWrite": local_write,
        "receiptStatus": receipt_status,
        "dispatchStatus": dispatch_status,
        "platformResult": platform_result,
        "readbackStatus": readback_status,
        "recoveryActions": _normalize_recovery_actions(recovery_actions),
        "mutation": normalize_mutation_state(mutation),
    }
    if extra:
        return {**extra, **canonical}
    return canonical


def _infer_object_identity(record):
    if isinstance(record.get("objectIdentity"), dict) and record["objectIdentity"]:
        return dict(record["objectIdentity"])
    identity = {}
    for key in (
        "path",
        "paths",
        "sourcePath",
        "sourceId",
        "recordId",
        "sourceTable",
        "procedureId",
        "funId",
        "dataSourceId",
        "pkid",
        "endpoint",
        "method",
        "planId",
        "leaseId",
    ):
        if key in record and record[key] not in (None, ""):
            identity[key] = record[key]
    return identity


def _infer_statuses(record):
    raw_stage = str(record.get("stage") or record.get("phase") or record.get("state") or "").upper()
    kind = str(record.get("kind") or record.get("action") or "").lower()
    is_platform = kind in {
        "upload",
        "module-upload",
        "database-structure",
        "create-function",
        "platform-request",
        "page-lifecycle",
    }

    local_write = record.get("localWrite")
    receipt_status = record.get("receiptStatus")
    dispatch_status = record.get("dispatchStatus")
    platform_result = record.get("platformResult")
    readback_status = record.get("readbackStatus")
    mutation = record.get("mutation")

    if raw_stage in {"VERIFIED", "LOCAL_WRITE_VERIFIED", "SUCCEEDED", "APPLIED", "MERGED"}:
        local_write = local_write or ("NOT_APPLICABLE" if is_platform else "VERIFIED")
        receipt_status = receipt_status or "VERIFIED"
        dispatch_status = dispatch_status or ("ACKNOWLEDGED" if is_platform else "NOT_APPLICABLE")
        platform_result = platform_result or ("VERIFIED" if is_platform else "NOT_PERFORMED")
        readback_status = readback_status or "VERIFIED"
        mutation = mutation or "WRITE_STARTED"
    elif raw_stage == "REMOTE_READBACK_VERIFIED":
        local_write = local_write or "VERIFIED"
        receipt_status = receipt_status or "VERIFIED"
        dispatch_status = dispatch_status or "ACKNOWLEDGED"
        platform_result = platform_result or "VERIFIED"
        readback_status = readback_status or "VERIFIED"
        mutation = mutation or "WRITE_STARTED"
    elif raw_stage == "REMOTE_VERIFIED_LOCAL_CONFLICT":
        local_write = local_write or "CONFLICT"
        receipt_status = receipt_status or "CONFLICT"
        dispatch_status = dispatch_status or "ACKNOWLEDGED"
        platform_result = platform_result or "VERIFIED"
        readback_status = readback_status or "VERIFIED"
        mutation = mutation or "WRITE_STARTED"
    elif raw_stage == "PLATFORM_ACKNOWLEDGED":
        local_write = local_write or "NOT_APPLICABLE"
        receipt_status = receipt_status or "ACKNOWLEDGED"
        dispatch_status = dispatch_status or "ACKNOWLEDGED"
        platform_result = platform_result or "ACKNOWLEDGED"
        readback_status = readback_status or "NOT_PERFORMED"
        mutation = mutation or "WRITE_STARTED"
    elif raw_stage in {"REMOTE_ACKNOWLEDGED"}:
        local_write = local_write or "PENDING"
        receipt_status = receipt_status or "PENDING"
        dispatch_status = dispatch_status or "ACKNOWLEDGED"
        platform_result = platform_result or "ACKNOWLEDGED"
        readback_status = readback_status or "PENDING"
        mutation = mutation or "WRITE_STARTED"
    elif raw_stage in {"REMOTE_REQUEST_STARTED", "DISPATCHING", "SAVE_REQUEST_STARTED", "CHECKOUT_REQUEST_STARTED"}:
        local_write = local_write or "NOT_STARTED"
        receipt_status = receipt_status or "PENDING"
        dispatch_status = dispatch_status or "DISPATCHED"
        platform_result = platform_result or "UNKNOWN"
        readback_status = readback_status or "PENDING"
        mutation = mutation or "WRITE_STARTED"
    elif raw_stage in {"PREPARED", "PENDING", "REMOTE_REQUEST_PREPARED", "PRECHECK"}:
        local_write = local_write or "NOT_STARTED"
        receipt_status = receipt_status or "PENDING"
        dispatch_status = dispatch_status or ("PREPARED" if is_platform else "NOT_APPLICABLE")
        platform_result = platform_result or "NOT_PERFORMED"
        readback_status = readback_status or "NOT_PERFORMED"
        mutation = mutation or "PREPARED"
    elif raw_stage in {"REJECTED", "REJECTED_BEFORE_WRITE", "REMOTE_REJECTED"}:
        local_write = local_write or ("NOT_STARTED" if is_platform else "REJECTED")
        receipt_status = receipt_status or "REJECTED"
        dispatch_status = dispatch_status or ("REJECTED" if is_platform else "NOT_APPLICABLE")
        platform_result = platform_result or ("REJECTED" if raw_stage == "REMOTE_REJECTED" else "NOT_PERFORMED")
        readback_status = readback_status or "NOT_PERFORMED"
        mutation = mutation or "REJECTED"
    elif raw_stage in {"LOCAL_WRITTEN", "INDEX_PARTIAL", "INDEX_FAILED"}:
        local_write = local_write or "VERIFIED"
        receipt_status = receipt_status or "PARTIAL"
        dispatch_status = dispatch_status or "NOT_APPLICABLE"
        platform_result = platform_result or "NOT_PERFORMED"
        readback_status = readback_status or "VERIFIED"
        mutation = mutation or "WRITE_STARTED"
    elif raw_stage in {"ROLLED_BACK", "LOCAL_WRITE_ROLLED_BACK"}:
        local_write = local_write or "ROLLED_BACK"
        receipt_status = receipt_status or "ROLLED_BACK"
        dispatch_status = dispatch_status or "NOT_APPLICABLE"
        platform_result = platform_result or "NOT_PERFORMED"
        readback_status = readback_status or "VERIFIED"
        mutation = mutation or "WRITE_STARTED"
    elif raw_stage in {"ROLLBACK_INCOMPLETE", "RECOVERY_REQUIRED", "VERIFY_FAILED"}:
        local_write = local_write or "FAILED"
        receipt_status = receipt_status or "FAILED"
        dispatch_status = dispatch_status or "NOT_APPLICABLE"
        platform_result = platform_result or "NOT_PERFORMED"
        readback_status = readback_status or "MISMATCH"
        mutation = mutation or "WRITE_STARTED"
    elif raw_stage in {"UNKNOWN", "WRITE_UNKNOWN"}:
        local_write = local_write or ("UNKNOWN" if not is_platform else "NOT_STARTED")
        receipt_status = receipt_status or "UNKNOWN"
        dispatch_status = dispatch_status or ("UNKNOWN" if is_platform else "NOT_APPLICABLE")
        platform_result = platform_result or ("UNKNOWN" if is_platform else "NOT_PERFORMED")
        readback_status = readback_status or "UNKNOWN"
        mutation = mutation or "WRITE_STARTED"
    elif raw_stage == "PARTIAL":
        results = record.get("results") if isinstance(record.get("results"), list) else []
        stages = {item.get("stage") for item in results if isinstance(item, dict)}
        if "REMOTE_VERIFIED_LOCAL_CONFLICT" in stages and "UNKNOWN" not in stages:
            local_write = local_write or "CONFLICT"
            receipt_status = receipt_status or "CONFLICT"
            dispatch_status = dispatch_status or "ACKNOWLEDGED"
            platform_result = platform_result or "VERIFIED"
            readback_status = readback_status or "VERIFIED"
            mutation = mutation or "WRITE_STARTED"
        elif "UNKNOWN" in stages:
            local_write = local_write or "UNKNOWN"
            receipt_status = receipt_status or "UNKNOWN"
            dispatch_status = dispatch_status or "UNKNOWN"
            platform_result = platform_result or "UNKNOWN"
            readback_status = readback_status or "UNKNOWN"
            mutation = mutation or "WRITE_STARTED"
        else:
            local_write = local_write or "PARTIAL"
            receipt_status = receipt_status or "PARTIAL"
            dispatch_status = dispatch_status or ("ACKNOWLEDGED" if is_platform else "NOT_APPLICABLE")
            platform_result = platform_result or ("PARTIAL" if is_platform else "NOT_PERFORMED")
            readback_status = readback_status or "PARTIAL"
            mutation = mutation or "WRITE_STARTED"
    elif raw_stage in {"FAILED"}:
        local_write = local_write or ("NOT_STARTED" if is_platform else "FAILED")
        receipt_status = receipt_status or "FAILED"
        dispatch_status = dispatch_status or ("FAILED" if is_platform else "NOT_APPLICABLE")
        platform_result = platform_result or ("FAILED" if is_platform else "NOT_PERFORMED")
        readback_status = readback_status or "FAILED"
        mutation = mutation or "NOT_STARTED"
    else:
        local_write = local_write or "NOT_STARTED"
        receipt_status = receipt_status or "PENDING"
        dispatch_status = dispatch_status or ("NOT_DISPATCHED" if is_platform else "NOT_APPLICABLE")
        platform_result = platform_result or "NOT_PERFORMED"
        readback_status = readback_status or "NOT_PERFORMED"
        mutation = mutation or "NOT_STARTED"

    return {
        "localWrite": local_write,
        "receiptStatus": receipt_status,
        "dispatchStatus": dispatch_status,
        "platformResult": platform_result,
        "readbackStatus": readback_status,
        "mutation": normalize_mutation_state(mutation),
    }


def normalize_write_receipt(
    record,
    *,
    source_mode=None,
    workspace_key=None,
    default_mutation="NOT_STARTED",
    recovery_actions=None,
):
    """Normalize an existing receipt dict additively without dropping legacy fields."""
    if not isinstance(record, dict):
        raise ValueError("write receipt must be a dict")
    inferred = _infer_statuses(record)
    mutation_raw = record.get("mutation")
    mutation = (
        normalize_mutation_state(mutation_raw, default=default_mutation)
        if mutation_raw is not None
        else inferred["mutation"]
    )
    actions = (
        _normalize_recovery_actions(recovery_actions)
        if recovery_actions is not None
        else _normalize_recovery_actions(record.get("recoveryActions"))
    )
    after_hash = record.get("afterHash")
    if after_hash is None:
        after_hash = record.get("remoteHash") or record.get("submittedHash")
    return build_write_receipt(
        operation_id=record.get("operationId"),
        workspace_key=workspace_key if workspace_key is not None else record.get("workspaceKey"),
        source_mode=source_mode if source_mode is not None else record.get("sourceMode", "unknown"),
        object_identity=_infer_object_identity(record),
        before_hash=record.get("beforeHash"),
        after_hash=after_hash,
        local_write=inferred["localWrite"],
        receipt_status=inferred["receiptStatus"],
        dispatch_status=inferred["dispatchStatus"],
        platform_result=inferred["platformResult"],
        readback_status=inferred["readbackStatus"],
        recovery_actions=actions,
        mutation=mutation,
        extra=record,
    )
