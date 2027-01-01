"""Owner-reported local and platform mutation facts attached to failed requests."""
from contextlib import contextmanager

from common.write_receipts import normalize_mutation_state, recovery_action

LOCAL_WRITE_TOOLS = {
    "write_document": ("document", ("leaseId", "previewId")),
    "apply_source_batch": ("source-batch", ("planId", "planHash")),
    "recover_source_batch": ("source-batch", ("operationId",)),
}

PLATFORM_WRITE_TOOLS = {
    "upload_sources": ("upload", ("operationId", "paths")),
    "create_procedure_function": ("create-function", ("procedureId", "funId", "dataSourceId", "idempotencyKey")),
    "sync_database_structure": ("database-structure", ("path", "idempotencyKey")),
    "platform_request": ("platform-request", ("path", "method", "idempotencyKey")),
    "apply_page_lifecycle": ("page-lifecycle", ("editToken", "candidateHash", "idempotencyKey")),
    "upload_module_parameters": ("module-upload", ("planId", "planHash")),
}

TRACKED_WRITE_TOOLS = frozenset(LOCAL_WRITE_TOOLS) | frozenset(PLATFORM_WRITE_TOOLS)


def attempt_metadata(workspace_key, kind, *, scope="LOCAL_SOURCE", **identity):
    return {
        "scope": scope,
        "state": "NOT_STARTED",
        "workspaceKey": workspace_key,
        "kind": kind,
        **identity,
    }


@contextmanager
def local_mutation(workspace_key, kind, *, scope="LOCAL_SOURCE", **identity):
    attempt = attempt_metadata(workspace_key, kind, scope=scope, **identity)
    try:
        yield attempt
    except (Exception, SystemExit) as error:
        if getattr(error, "mutation", None) is None:
            error.mutation = dict(attempt)
        raise


@contextmanager
def platform_mutation(workspace_key, kind, **identity):
    with local_mutation(workspace_key, kind, scope="PLATFORM", **identity) as attempt:
        yield attempt


def invocation_attempt(action, arguments):
    """Identify the rejected write invocation before calling its workspace owner."""
    arguments = arguments if isinstance(arguments, dict) else {}
    if action in LOCAL_WRITE_TOOLS:
        kind, fields = LOCAL_WRITE_TOOLS[action]
        scope = "LOCAL_SOURCE"
    elif action in PLATFORM_WRITE_TOOLS:
        kind, fields = PLATFORM_WRITE_TOOLS[action]
        scope = "PLATFORM"
    else:
        raise KeyError(action)
    return attempt_metadata(
        arguments.get("workspaceKey"),
        kind,
        scope=scope,
        **{field: arguments[field] for field in fields if field in arguments},
    )


def error_recovery_actions(tool_name, arguments, error, mutation=None):
    """Build structured, non-replaying recovery actions for a failed write tool."""
    arguments = arguments if isinstance(arguments, dict) else {}
    workspace_key = (
        (mutation or {}).get("workspaceKey")
        or arguments.get("workspaceKey")
        or ""
    )
    code = getattr(error, "code", "") or ""
    details = getattr(error, "details", None)
    if isinstance(details, dict) and isinstance(details.get("recoveryActions"), list) and details["recoveryActions"]:
        return list(details["recoveryActions"])

    state = normalize_mutation_state(mutation, default="NOT_STARTED")
    op_id = (mutation or {}).get("operationId") or arguments.get("operationId")
    idem_key = (mutation or {}).get("idempotencyKey") or arguments.get("idempotencyKey")
    actions = []

    if code in {"API_MCP_SESSION_REQUIRED", "API_MCP_SESSION_STALE_OWNER", "API_MCP_SESSION_INVALID"}:
        actions.append(
            recovery_action(
                "check-nexus-session",
                "刷新对应 Nexus 项目窗口并重新核验会话状态",
                "api_get_nexus_session",
                {"workspaceKey": workspace_key},
                safe_to_retry=True,
            )
        )
        return actions

    if tool_name == "upload_sources":
        if state == "WRITE_STARTED" or code in {"API_MCP_SESSION_DISCONNECTED", "API_REMOTE_RESULT_UNKNOWN"}:
            if op_id:
                actions.append(
                    recovery_action(
                        "verify-upload",
                        "按原操作编号回读核验平台上传结果（不重发写入）",
                        "api_verify_source_upload",
                        {"workspaceKey": workspace_key, "operationId": op_id},
                        safe_to_retry=True,
                    )
                )
                actions.append(
                    recovery_action(
                        "inspect-operation",
                        "查看原上传操作回执",
                        "source_status",
                        {"workspaceKey": workspace_key, "action": "get_api_operation", "args": {"operationId": op_id}},
                        safe_to_retry=True,
                    )
                )
        else:
            actions.append(
                recovery_action(
                    "inspect-status",
                    "核对本地源码状态后重新审阅上传",
                    "source_status",
                    {"workspaceKey": workspace_key, "action": "get_api_status"},
                    safe_to_retry=True,
                )
            )
        return actions

    if tool_name in {"create_procedure_function", "sync_database_structure", "platform_request"}:
        if op_id or idem_key:
            lookup = {}
            if op_id:
                lookup["operationId"] = op_id
            elif idem_key:
                lookup["idempotencyKey"] = idem_key
            actions.append(
                recovery_action(
                    "inspect-operation",
                    "只读查询原操作回执，核实平台状态前禁止重放",
                    "source_status",
                    {"workspaceKey": workspace_key, "action": "get_api_operation", "args": lookup},
                    safe_to_retry=True,
                )
            )
        else:
            actions.append(
                recovery_action(
                    "inspect-history",
                    "查看近期 API 操作记录以确认是否已落盘",
                    "source_status",
                    {"workspaceKey": workspace_key, "action": "get_api_history", "args": {"limit": 20}},
                    safe_to_retry=True,
                )
            )
        return actions

    if tool_name == "apply_page_lifecycle":
        lookup = {}
        if op_id:
            lookup["operationId"] = op_id
        elif idem_key:
            lookup["idempotencyKey"] = idem_key
        actions.append(
            recovery_action(
                "inspect-page-lifecycle",
                "查询整页原操作回执，未知状态禁止重放",
                "platform_query",
                {"workspaceKey": workspace_key, "action": "get_page_lifecycle_operation", "args": lookup},
                safe_to_retry=True,
            )
        )
        if op_id:
            actions.append(
                recovery_action(
                    "resume-page-lifecycle",
                    "恢复查询整页平台回执（不重发写入）",
                    "platform_prepare",
                    {"workspaceKey": workspace_key, "action": "resume_page_lifecycle_operation", "args": {"operationId": op_id}},
                    safe_to_retry=True,
                )
            )
        return actions

    if tool_name == "upload_module_parameters":
        plan_id = op_id or arguments.get("planId")
        if plan_id and state == "WRITE_STARTED":
            actions.append(
                recovery_action(
                    "verify-module-upload",
                    "只读回读核对模块参数上传结果（不重发保存）",
                    "platform_prepare",
                    {"workspaceKey": workspace_key, "action": "verify_module_parameter_upload", "args": {"operationId": plan_id}},
                    safe_to_retry=True,
                )
            )
        else:
            actions.append(
                recovery_action(
                    "inspect-history",
                    "核对模块参数上传记录与预览状态",
                    "source_status",
                    {"workspaceKey": workspace_key, "action": "get_api_history", "args": {"limit": 20}},
                    safe_to_retry=True,
                )
            )
        return actions

    if tool_name == "write_document":
        if op_id:
            actions.append(
                recovery_action(
                    "verify-document",
                    "核对磁盘文件与原文档操作回执",
                    "api_verify_document_operation",
                    {"workspaceKey": workspace_key, "operationId": op_id},
                    safe_to_retry=True,
                )
            )
        elif idem_key:
            actions.append(
                recovery_action(
                    "find-document-operation",
                    "按原幂等键只读查找文档操作",
                    "api_find_document_operation",
                    {"workspaceKey": workspace_key, "idempotencyKey": idem_key},
                    safe_to_retry=True,
                )
            )
        return actions

    if tool_name in {"apply_source_batch", "recover_source_batch"}:
        if op_id:
            actions.append(
                recovery_action(
                    "verify-source-batch",
                    "核对批量写入各文件哈希与状态",
                    "api_verify_source_batch",
                    {"workspaceKey": workspace_key, "operationId": op_id},
                    safe_to_retry=True,
                )
            )
        return actions

    return actions
