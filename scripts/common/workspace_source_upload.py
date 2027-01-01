"""Workspace upload permission shared by Nexus and the provider entry points."""
import hashlib
import json
from urllib.parse import urlsplit

from common import config_store
from common.command_errors import CommandError


UPLOAD_DISABLED = "当前项目已关闭源码上传，请在「当前项目 → 更多功能 → 源码上传」启用"


def _validate_origin(origin):
    if not isinstance(origin, str) or any(char.isspace() or ord(char) < 32 or char in "\\%" for char in origin):
        raise ValueError("请输入精确的谷神网页地址，仅含协议、主机和端口")
    parsed = urlsplit(origin)
    if (parsed.scheme not in {"http", "https"} or not parsed.hostname
            or parsed.username is not None or parsed.password is not None or parsed.port == 0
            or origin != f"{parsed.scheme}://{parsed.netloc}"):
        raise ValueError("请输入精确的谷神网页地址，仅含协议、主机和端口")
    return origin


def resolve_setting(value, mode, origins):
    if mode == "database" and not isinstance(origins, list):
        raise ValueError("page_origins 必须为谷神网页地址列表")
    if value is None:
        return {"enabled": mode != "database", "origin": ""}
    if not isinstance(value, dict) or set(value) - {"enabled", "origin"} or type(value.get("enabled")) is not bool:
        raise ValueError("sourceUpload 需要布尔值 enabled 和可选的 DATABASE 平台地址")
    origin = _validate_origin(value["origin"]) if "origin" in value else ""
    if origin and mode != "database":
        raise ValueError("仅 DATABASE 项目可指定上传页签地址")
    return {"enabled": value["enabled"] and (mode != "database" or bool(origin and origin in origins)), "origin": origin}


def require_enabled(workspace):
    setting = workspace.get("sourceUpload")
    if not isinstance(setting, dict) or type(setting.get("enabled")) is not bool:
        raise CommandError("SOURCE_UPLOAD_UNAVAILABLE", "上传权限待检查，请刷新项目后重试")
    if not setting["enabled"] or workspace.get("sourceMode") == "database" and not setting.get("origin"):
        raise CommandError("SOURCE_UPLOAD_DISABLED", UPLOAD_DISABLED)


def require_live_upload(workspace):
    """Re-read the registered target and its independent upload switch before dispatch."""
    from common.workspace_registry import require_workspace_binding

    try:
        current = require_workspace_binding(workspace, workspace.get("workspaceBinding"))
    except (ValueError, SystemExit, OSError) as error:
        raise CommandError("WORKSPACE_BINDING_STALE", "项目绑定已变化或不可用，请刷新后重新审阅") from error
    require_enabled(current)
    return current


def configure(home, key, payload, hub):
    action = payload["action"]
    if not config_store.unified(home):
        raise ValueError("请先升级到统一配置，再设置源码上传")

    def summarize(document):
        workspace = hub.resolve_workspace(config_store.resolve_document(home, document), key)
        mode = workspace["sourceMode"]
        origins = workspace["pageOrigins"] if mode == "database" else []
        setting = workspace["sourceUpload"]
        binding = [workspace["workspaceBinding"], document["workspaces"][key].get("sourceUpload"), origins]
        revision = hashlib.sha256(json.dumps(binding, sort_keys=True).encode()).hexdigest()
        return {"ok": True, "workspaceKey": key, "sourceMode": mode, "revision": revision,
                "sourceUpload": setting, "pageOrigins": origins}

    if action == "upload-show":
        return summarize(config_store.read(home))

    def change(document):
        current = summarize(document)
        if payload.get("revision") != current["revision"]:
            raise CommandError("SOURCE_UPLOAD_SETTINGS_STALE", "项目或其上传设置已变化，请重新打开上传开关")
        enabled, origin = payload.get("enabled"), payload.get("origin")
        if type(enabled) is not bool or set(payload) - {"action", "revision", "enabled", "origin"}:
            raise ValueError("需要明确的上传开关")
        registration = document["workspaces"][key]
        setting = {"enabled": enabled}
        if current["sourceMode"] == "database" and enabled:
            origin = _validate_origin(origin)
            origins = current["pageOrigins"]
            if origins and origin not in origins:
                raise ValueError("上传地址必须是当前项目已登记的谷神地址")
            if not origins:
                registration.get("legacyConfig", registration)["page_origins"] = [origin]
            setting["origin"] = origin
        elif "origin" in payload:
            raise ValueError("仅启用 DATABASE 上传时可指定谷神地址")
        elif current["sourceUpload"]["origin"]:
            setting["origin"] = current["sourceUpload"]["origin"]
        registration["sourceUpload"] = setting
        return summarize(document)

    return config_store.mutate(home, change)
