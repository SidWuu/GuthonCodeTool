"""Per-operation timings. Never log source text, credentials, paths or parameter values."""

from contextlib import contextmanager
from contextvars import ContextVar
import re
import sys
from threading import Lock
import time
from urllib.error import HTTPError, URLError
from common.operation_control import OperationCancelled

_current = ContextVar("api_progress", default=None)
_output = ContextVar("api_progress_output", default=None)
_ACTIONS = {
    "pull": "更新源码", "scope-apply": "更新源码范围", "refresh": "更新指定源码",
    "upload": "上传源码", "upload-reviewed": "上传已审阅源码", "verify-upload": "回读核对上传",
    "create-function": "创建过程函数", "module-parameters-sync": "同步模块参数清单",
    "module-parameter-load": "读取模块参数详情", "module-upload": "上传模块参数",
    "index": "重建索引", "index-repair": "修复索引",
}
_SAVE_ENDPOINTS = {
    "/develop/vscode/source/upload/" + name + ".htm"
    for name in ("commitProcFun", "commitModulePage", "commitTable", "commitView", "commitSystemScript")
} | {
    "/develop/dev/models/savePageModuleXml.htm", "/develop/procedure/admin/saveFunInfo.htm",
    "/develop/procedure/admin/saveFunScript.htm",
    "/develop/dev/models/config/version/checkOut.htm", "/develop/dev/models/config/saveConfigContext.htm",
}


@contextmanager
def output_to(write):
    token = _output.set(write)
    try:
        yield
    finally:
        _output.reset(token)


def emit(message):
    state = _current.get()
    if state is None or state.inline:
        return
    line = "[谷神 API] " + message
    write = _output.get()
    if write is None:
        print(line, file=sys.stderr, flush=True)
    else:
        write(line)


def _code(error, fallback):
    code = getattr(error, "error_code", None) or getattr(error, "code", "")
    return code if isinstance(code, str) and re.fullmatch(r"[A-Z][A-Z0-9_]{2,63}", code) else fallback


class _Timings:
    def __init__(self, action, inline):
        self.action = action
        self.inline = inline
        self.start = self.since = time.monotonic_ns()
        self.current = "准备"
        self.durations = {}
        self.requests = {}
        self.lock = Lock()
        self.identifier = ""
        self.candidates = self.changed_bytes = self.submitted_bytes = 0
        self.index = ""

    def advance(self, label):
        now = time.monotonic_ns()
        self.durations[self.current] = self.durations.get(self.current, 0) + now - self.since
        self.current, self.since = label, now

    def summary(self):
        self.advance("完成")
        elapsed = (self.since - self.start) // 1000
        fields = [f"{label}{duration // 1000}" for label, duration in self.durations.items()]
        if self.index:
            fields.append(self.index)
        fields.append(f"候选{self.candidates} 写入{self.changed_bytes}B")
        if self.submitted_bytes:
            fields.append(f"提交{self.submitted_bytes}B")
        if self.requests:
            # Requests may overlap. Their sum is not wall time.
            fields.append("请求(次/累计/最长) " + " ".join(
                f"{endpoint}={count}/{total // 1000}/{maximum // 1000}"
                for endpoint, (count, total, maximum) in sorted(self.requests.items())))
        return f"计时 {self.identifier or self.action} 总{elapsed}μs " + " ".join(fields)


@contextmanager
def operation(workspace_key, action, *, response=None):
    label = _ACTIONS.get(action)
    if label is None and action != "status":
        yield
        return
    # These commands have no progress stream in older hosts. Keep stderr
    # silent and attach a single volatile measurement to the response only.
    inline = response is not None and action in {"upload-reviewed", "index", "index-repair"}
    state = _Timings(action, inline)
    token = _current.set(state)
    failure = None
    try:
        if label:
            emit(f"开始{label}")
        yield
    except (Exception, SystemExit, OperationCancelled) as error:
        failure = error
        if label:
            emit("处理失败 · " + _code(error, "API_OPERATION_FAILED"))
        raise
    finally:
        try:
            if inline:
                summary = state.summary()
                if failure is None:
                    response["timing"] = summary
                elif isinstance(getattr(failure, "details", None), (dict, type(None))):
                    failure.details = {**(getattr(failure, "details", None) or {}), "timing": summary}
            elif label:
                emit(state.summary())
        finally:
            _current.reset(token)


def stage(label):
    state = _current.get()
    if state is not None:
        state.advance(label)


@contextmanager
def phase(label):
    stage(label)
    try:
        yield
    finally:
        stage("其他")


def index_route(route, *, default=False):
    state = _current.get()
    if state is not None and (not default or not state.index):
        state.index = route


def changed_bytes(count):
    state = _current.get()
    if state is not None:
        state.changed_bytes += count


def submitted_bytes(count):
    state = _current.get()
    if state is not None:
        state.submitted_bytes += count


def show_local_progress():
    state = _current.get()
    return state is not None and state.action in {"pull", "refresh", "scope-apply"}


def receipt(record):
    state = _current.get()
    if state is None:
        return
    identifier = record.get("operationId")
    if state.identifier and identifier != state.identifier:
        return
    if isinstance(identifier, str) and re.fullmatch(r"[a-f0-9]{32}", identifier):
        state.identifier = identifier
        paths = record.get("paths")
        if isinstance(paths, list):
            state.candidates = len(paths)
        elif type(record.get("downloadedFiles")) is int:
            state.candidates = record["downloadedFiles"]


@contextmanager
def request(path, *, params=None, form=None):
    from .client import READ_ENDPOINTS

    state = _current.get()
    if state is None or (path not in _SAVE_ENDPOINTS and
                         (path not in READ_ENDPOINTS or path.startswith("/develop/login/"))):
        yield
        return
    method = "GET" if form is None else "POST"
    endpoint = method + "/" + path.rsplit("/", 1)[-1].removesuffix(".htm")
    started = time.monotonic_ns()
    try:
        yield
    except Exception as error:
        details = [path, _code(error, "API_REQUEST_FAILED")]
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
        details.append(f"耗时 {round((time.monotonic_ns() - started) / 1_000_000)} ms")
        emit("平台请求未完成 · " + " · ".join(details))
        raise
    finally:
        duration = time.monotonic_ns() - started
        # Parallel download workers share this operation's counters.
        with state.lock:
            count, total, maximum = state.requests.get(endpoint, (0, 0, 0))
            state.requests[endpoint] = count + 1, total + duration, max(maximum, duration)
