"""Record API progress with allowlisted source sync parameters."""

from contextlib import contextmanager
from contextvars import ContextVar
import json
import re
import sys
import time
from urllib.error import HTTPError, URLError

_current = ContextVar("api_progress", default=None)
_output = ContextVar("api_progress_output", default=None)
_ACTIONS = {
    "pull": "更新源码", "scope-apply": "更新源码范围", "refresh": "更新指定源码",
    "upload": "上传源码", "verify-upload": "回读核对上传", "create-function": "创建过程函数",
    "module-parameters-sync": "同步模块参数清单", "module-parameter-load": "读取模块参数详情", "module-upload": "上传模块参数",
}
_SYNC_REQUEST_FIELDS = {
    f"/develop/vscode/source/download/{name}.htm": fields
    for name, fields in {
        "getModulePages": ("systemId",),
        "getNextPage": ("guid",),
        "getSystemScripts": (),
        "getProcedures": ("dataSourceId",),
        "getTables": ("dataSourceId",),
        "getViews": ("dataSourceId",),
        "getOtherConfig": (),
        "getSkills": (),
        "getModuleTree": (),
        "getModulePage": ("pageId",),
        "getProcFun": ("procedureId", "funId"),
        "getTable": ("tableId", "dataSourceId"),
        "getView": ("viewId", "dataSourceId"),
        "getSystemScript": ("systemId", "scriptType"),
    }.items()
}
_SYNC_REQUEST_FIELDS.update({
    "/develop/systems/apps/developSystemList.htm": (),
    "/develop/systems/datasource/list.htm": (),
    "/develop/dev/models/config/getConfigs.htm": ("systemId", "tempId", "flName"),
    "/develop/dev/models/config/getConfig.htm": ("systemId", "configId"),
    "/develop/dev/pages/getPageModuleXml.htm": ("pageId",),
    "/develop/dev/pages/getPageBaseInfo.htm": ("pageId",),
})


@contextmanager
def output_to(write):
    token = _output.set(write)
    try:
        yield
    finally:
        _output.reset(token)


def emit(message):
    if _current.get() is None:
        return
    line = "[谷神 API] " + message
    write = _output.get()
    if write is None:
        print(line, file=sys.stderr, flush=True)
    else:
        write(line)


@contextmanager
def operation(workspace_key, action):
    label = _ACTIONS.get(action)
    if label is None and action != "status":
        yield
        return
    token = _current.set({"seen": set()})
    started = time.monotonic()
    try:
        if label:
            emit(f"开始{label} · {workspace_key}")
        yield
    except Exception as error:
        if label:
            code = getattr(error, "code", "API_OPERATION_FAILED")
            emit(f"处理失败 · {code if re.fullmatch(r'[A-Z][A-Z0-9_]{2,63}', str(code)) else 'API_OPERATION_FAILED'}")
        raise
    finally:
        if label:
            emit(f"处理结束 · 耗时 {round((time.monotonic() - started) * 1000)} ms")
        _current.reset(token)


@contextmanager
def phase(label):
    started = time.monotonic()
    emit(f"开始{label}")
    try:
        yield
    finally:
        emit(f"{label}结束 · 耗时 {round((time.monotonic() - started) * 1000)} ms")


@contextmanager
def request(path, *, params=None, form=None):
    # Log only the fields used by approved source reads, never raw query or form data.
    native_page = path in {"/develop/dev/pages/getPageModuleXml.htm", "/develop/dev/pages/getPageBaseInfo.htm", "/develop/dev/models/savePageModuleXml.htm"}
    if _current.get() is None or not (native_page or re.fullmatch(r"/develop/(?:vscode/source/(?:download|upload)/|procedure/admin/|systems/(?:apps|datasource)/|dev/models/config/(?:version/)?)[A-Za-z]+\.htm", path)):
        yield
        return
    started = time.monotonic()
    fields = _SYNC_REQUEST_FIELDS.get(path)
    if fields is None:
        emit("发起平台请求 · " + path)
    else:
        method = "GET" if form is None else "POST"
        sent = (params if form is None else form) or {}
        details = {field: sent[field] for field in fields if type(sent.get(field)) in (str, int)}
        encoded = json.dumps(details, ensure_ascii=False, separators=(",", ":"))
        emit(f"发起平台请求 · {method} {path} · {encoded}")
    try:
        yield
    except Exception as error:
        code = getattr(error, "code", "API_REQUEST_FAILED")
        details = [path, code if re.fullmatch(r"[A-Z][A-Z0-9_]{2,63}", str(code)) else "API_REQUEST_FAILED"]
        cause = error.__cause__
        if isinstance(cause, HTTPError):
            details.append(f"HTTP {cause.code}")
        else:
            reason = cause.reason if isinstance(cause, URLError) else cause
            if isinstance(reason, OSError):
                details.append(type(reason).__name__)
                for field in ("errno", "winerror", "verify_code"):
                    value = getattr(reason, field, None)
                    if type(value) is int:
                        details.append(f"{field}={value}")
        details.append(f"耗时 {round((time.monotonic() - started) * 1000)} ms")
        emit("平台请求未完成 · " + " · ".join(details))
        raise
    else:
        emit(f"收到平台成功应答 · {path} · {round((time.monotonic() - started) * 1000)} ms")


def receipt(record):
    state = _current.get()
    if state is None:
        return
    operation_id = record.get("operationId", "")
    if not re.fullmatch(r"[a-zA-Z0-9_-]{1,64}", operation_id):
        return
    rows = [("", record.get("stage"))] + [
        (row.get("path", ""), row.get("stage")) for row in record.get("results", [])
    ]
    for path, stage in rows:
        if not isinstance(stage, str) or not re.fullmatch(r"[A-Z_]{1,64}", stage):
            continue
        event = (operation_id, path, stage)
        if event not in state["seen"]:
            state["seen"].add(event)
            emit(f"已记录阶段 · {operation_id} · {stage}" + (" · " + json.dumps(path, ensure_ascii=False) if path else ""))
