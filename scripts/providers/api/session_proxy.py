"""Delegate online actions to the owning Nexus session, without credentials."""
import hashlib
import http.client
from importlib.resources import files
import json
from urllib.parse import urlsplit
from .client import ApiError
from common.runtime_paths import tool_home, workspace_root


SOURCE_UPLOAD_ACTIONS = ("upload-reviewed", "verify-upload")
_UPLOAD_TIMEOUTS = {
    action: metadata["timeoutMs"] / 1000
    for action, metadata in json.loads(files("common").joinpath("command_metadata.json").read_text(encoding="utf-8"))["apiActions"].items()
    if action in SOURCE_UPLOAD_ACTIONS
}


def execute_source_upload(workspace, action, payload):
    """Share the reviewed upload and recovery route between CLI and MCP."""
    from .sync import existing_reviewed_upload

    if workspace.get("sourceMode", "api") != "api":
        raise ApiError("API_SOURCE_MODE_REQUIRED", "Nexus 会话上传需要 API 工作区")
    if not isinstance(payload, dict):
        raise ApiError("API_INPUT_INVALID", "输入必须是 JSON 对象")
    if action == "upload-reviewed":
        existing = existing_reviewed_upload(workspace, payload)
        if existing is not None:
            return existing
    return execute(tool_home(), workspace["workspaceKey"], action, payload)


def descriptor_path(home, workspace_key):
    name = 'session-' + hashlib.sha256(workspace_key.encode()).hexdigest() + '.json'
    return workspace_root(home) / 'nexus' / 'mcp' / name


def execute(home, workspace_key, action, payload):
    path = descriptor_path(home, workspace_key)
    try:
        descriptor = json.loads(path.read_text(encoding='utf-8'))
    except FileNotFoundError as error:
        raise ApiError('API_MCP_SESSION_REQUIRED', '请使用同一本地数据目录打开对应项目的 Nexus 窗口并登录') from error
    except (ValueError, OSError) as error:
        raise ApiError('API_MCP_SESSION_INVALID', 'Nexus 会话登记无法读取，请刷新对应 Nexus 项目') from error
    url = urlsplit(descriptor.get('url', ''))
    if (descriptor.get('schemaVersion') != 1 or descriptor.get('workspaceKey') != workspace_key
            or url.scheme != 'http' or url.hostname != '127.0.0.1' or not url.port
            or url.path != '/mcp-api' or url.username or url.password or url.query or url.fragment
            or not isinstance(descriptor.get('token'), str) or len(descriptor['token']) != 64):
        raise ApiError('API_MCP_SESSION_INVALID', 'Nexus 会话身份或地址无效，请刷新对应 Nexus 项目')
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
            raise ApiError(result['error'].get('code', 'API_MCP_SESSION_FAILED'), result['error'].get('message', 'MCP 在线操作失败'))
        if response.status != 200 or 'result' not in result:
            raise ApiError('API_MCP_SESSION_INVALID', 'MCP 在线操作未返回有效回执，请核对原操作')
        return result['result']
    except (OSError, http.client.HTTPException, ValueError) as error:
        raise ApiError('API_MCP_SESSION_DISCONNECTED', 'Nexus 会话连接中断；在线操作结果可能未知，请核对原操作，不直接重试') from error
    finally:
        connection.close()
