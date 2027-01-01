"""Delegate online actions to the owning Nexus session, without credentials."""
import hashlib
import http.client
from importlib.resources import files
import json
import re
from urllib.parse import urlsplit
from .client import ApiError
from .editor_state import _live as _pid_alive
from .local_mutation import invocation_attempt
from common.runtime_paths import tool_home, workspace_root
from common.write_receipts import recovery_action


SOURCE_UPLOAD_ACTIONS = ("upload-reviewed", "verify-upload")
NEXUS_ACTIONS = ("session", "platform-request", *SOURCE_UPLOAD_ACTIONS)
_PLATFORM_WRITES = {
    "platform-request": "platform_request",
    "sync-database": "sync_database_structure",
    "create-function": "create_procedure_function",
}
_UPLOAD_TIMEOUTS = {
    action: metadata["timeoutMs"] / 1000
    for action, metadata in json.loads(files("common").joinpath("command_metadata.json").read_text(encoding="utf-8"))["apiActions"].items()
    if action in SOURCE_UPLOAD_ACTIONS
}
_UPLOAD_TIMEOUTS["platform-request"] = 120


def execute_nexus_action(workspace, action, payload):
    """Share session verification, reviewed upload and recovery between CLI and MCP."""
    if workspace.get("sourceMode", "api") != "api":
        raise ApiError("API_SOURCE_MODE_REQUIRED", "Nexus 会话委派需要 API 工作区")
    if action not in NEXUS_ACTIONS:
        raise ApiError("API_INPUT_INVALID", "不支持通过此入口委派该动作")
    if not isinstance(payload, dict):
        raise ApiError("API_INPUT_INVALID", "输入必须是 JSON 对象")
    if action == "session" and payload:
        raise ApiError("API_INPUT_INVALID", "核验 Nexus 登录状态无需输入参数")
    if action == "upload-reviewed":
        from .sync import existing_reviewed_upload

        existing = existing_reviewed_upload(workspace, payload)
        if existing is not None:
            return existing
    return execute(tool_home(), workspace["workspaceKey"], action, payload)


def descriptor_path(home, workspace_key):
    name = 'session-' + hashlib.sha256(workspace_key.encode()).hexdigest() + '.json'
    return workspace_root(home) / 'nexus' / 'mcp' / name


def _stale_owner_error(workspace_key, owner_pid, action, payload):
    actions = [
        recovery_action(
            "refresh-nexus-session",
            "重新打开或刷新对应 Nexus 项目窗口以重建会话登记（未派发或重放写入）",
            "api_get_nexus_session",
            {"workspaceKey": workspace_key},
            safe_to_retry=True,
        )
    ]
    if action == "upload-reviewed" and isinstance(payload, dict) and payload.get("operationId"):
        actions.append(
            recovery_action(
                "inspect-operation",
                "核对本地上传操作记录（未发送平台请求）",
                "source_status",
                {"workspaceKey": workspace_key, "action": "get_api_operation", "args": {"operationId": payload["operationId"]}},
                safe_to_retry=True,
            )
        )
    return ApiError(
        "API_MCP_SESSION_STALE_OWNER",
        f"登记的 Nexus 会话宿主进程（PID {owner_pid}）已退出，会话已失效；请刷新对应 Nexus 项目窗口",
        details={
            "stalePid": True,
            "pid": owner_pid,
            "workspaceKey": workspace_key,
            "dispatched": False,
            "outcomeKnown": True,
            "recoveryActions": actions,
        },
    )


def execute(home, workspace_key, action, payload):
    path = descriptor_path(home, workspace_key)
    try:
        descriptor = json.loads(path.read_text(encoding='utf-8'))
    except FileNotFoundError as error:
        raise ApiError(
            "API_MCP_SESSION_REQUIRED",
            "找不到项目的 Nexus 会话登记，请核对本地数据目录和项目，并在对应 Nexus 窗口刷新项目状态",
        ) from error
    except (ValueError, OSError) as error:
        raise ApiError('API_MCP_SESSION_INVALID', 'Nexus 会话登记无法读取，请刷新对应 Nexus 项目') from error
    url = urlsplit(descriptor.get('url', ''))
    if (descriptor.get('schemaVersion') != 1 or descriptor.get('workspaceKey') != workspace_key
            or url.scheme != 'http' or url.hostname != '127.0.0.1' or not url.port
            or url.path != '/mcp-api' or url.username or url.password or url.query or url.fragment
            or not isinstance(descriptor.get('token'), str) or len(descriptor['token']) != 64):
        raise ApiError('API_MCP_SESSION_INVALID', 'Nexus 会话身份或地址无效，请刷新对应 Nexus 项目')
    if 'pid' in descriptor and descriptor['pid'] is not None:
        owner_pid = descriptor['pid']
        if type(owner_pid) is not int or owner_pid <= 0:
            raise ApiError('API_MCP_SESSION_INVALID', 'Nexus 会话宿主进程号无效，请刷新对应 Nexus 项目')
        if not _pid_alive(owner_pid):
            raise _stale_owner_error(workspace_key, owner_pid, action, payload)
    advertised_actions = descriptor.get('actions')
    if advertised_actions is not None:
        if not isinstance(advertised_actions, list) or any(not isinstance(item, str) for item in advertised_actions):
            raise ApiError('API_MCP_SESSION_INVALID', 'Nexus 会话能力声明无效，请刷新对应 Nexus 项目')
        if action not in advertised_actions:
            owner_pid = descriptor.get('pid')
            pid_hint = f'（PID {owner_pid}）' if isinstance(owner_pid, int) else ''
            raise ApiError(
                'API_MCP_SESSION_FAILED',
                f'当前登记的 Nexus 会话{pid_hint}不支持动作 {action}，请升级该窗口的 Nexus 扩展或在已更新的 Nexus 窗口刷新项目状态',
            )
    connection = http.client.HTTPConnection('127.0.0.1', url.port, timeout=_UPLOAD_TIMEOUTS.get(action, 120))
    try:
        connection.request('POST', '/mcp-api', json.dumps({'workspaceKey': workspace_key, 'action': action, 'input': payload}),
                           {'Content-Type': 'application/json', 'Authorization': 'Bearer ' + descriptor['token']})
        response = connection.getresponse()
        raw = response.read(2_097_153)
        if len(raw) > 2_097_152:
            raise ApiError('API_MCP_RESULT_TOO_LARGE', '在线结果过大，请缩小范围；请求未重放')
        result = json.loads(raw)
        if 'error' in result:
            code = result['error'].get('code', 'API_MCP_SESSION_FAILED')
            message = result['error'].get('message', 'MCP 在线操作失败')
            if code == 'API_MCP_SESSION_FAILED' and message == 'MCP 项目、动作或参数无效' and action in NEXUS_ACTIONS:
                owner_pid = descriptor.get('pid')
                pid_hint = f'（PID {owner_pid}）' if isinstance(owner_pid, int) else ''
                message = f'{message}；当前会话由其他或旧版 Nexus 窗口{pid_hint}登记，可能不支持 {action}，请升级该 IDE 的 Nexus 扩展或在新版 Nexus 窗口刷新项目状态'
            error = ApiError(code, message)
            if action in _PLATFORM_WRITES:
                evidence = result["error"]
                operation_id = evidence.get("operationId")
                if not isinstance(operation_id, str) or not re.fullmatch(r"[0-9a-f]{32}", operation_id):
                    operation_id = None
                # Older hosts only forwarded code and message. A received error
                # can still mean the platform did not return a usable response.
                if evidence.get("dispatched") is not False and (
                    operation_id or evidence.get("outcomeKnown") is False or code in {
                        "API_CONNECTION_FAILED", "API_RESPONSE_INVALID", "API_HTTP_ERROR",
                        "TOOLHOST_EXIT", "TOOLHOST_REQUEST_TIMEOUT",
                    }
                ):
                    error.mutation = invocation_attempt(_PLATFORM_WRITES[action], {**payload, "workspaceKey": workspace_key})
                    error.mutation["state"] = "WRITE_STARTED"
                    if operation_id:
                        error.mutation["operationId"] = operation_id
                    error.details = {"outcomeKnown": False}
            raise error
        if response.status != 200 or 'result' not in result:
            raise ApiError('API_MCP_SESSION_INVALID', 'MCP 在线操作未返回有效回执，请核对原操作')
        output = result['result']
        if action == 'session' and isinstance(output, dict):
            meta = {}
            for field in ('ideName', 'loadedVersion', 'buildId'):
                if field in output:
                    meta[field] = output[field]
                elif field in descriptor and isinstance(descriptor[field], (str, int, float, bool)):
                    meta[field] = descriptor[field]
            if 'authenticated' in output:
                meta['authenticated'] = bool(output['authenticated'])
            elif 'authenticated' in descriptor and isinstance(descriptor['authenticated'], bool):
                meta['authenticated'] = descriptor['authenticated']
            output = {**output, **meta}
        return output
    except (OSError, http.client.HTTPException, ValueError) as error:
        if action == "session":
            raise ApiError(
                "API_MCP_SESSION_DISCONNECTED", "Nexus 会话连接中断，请确认对应窗口仍打开并刷新项目状态",
            ) from error
        disconnected = ApiError('API_MCP_SESSION_DISCONNECTED', 'Nexus 会话连接中断；在线操作结果可能未知，请核对原操作，不直接重试')
        disconnected.mutation = {
            "scope": "PLATFORM",
            "state": "WRITE_STARTED",
            "workspaceKey": workspace_key,
            "kind": "upload" if action == "upload-reviewed" else action,
            **({"operationId": payload["operationId"]} if isinstance(payload, dict) and payload.get("operationId") else {}),
        }
        raise disconnected from error
    finally:
        connection.close()
