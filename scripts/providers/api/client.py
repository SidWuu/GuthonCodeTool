"""Project-scoped official HTTP client. Credentials never enter persisted config."""

from __future__ import annotations
import base64
from contextlib import contextmanager
from contextvars import ContextVar
import hashlib
import json
import ssl
from urllib.error import HTTPError, URLError
from urllib.parse import urlencode, urlsplit
from .progress import request as request_progress


class ApiError(RuntimeError):
    def __init__(self, code, message, *, details=None):
        super().__init__(message)
        self.code = code
        self.details = details


def save_failure_details(error):
    """Classify the transport failure without persisting URLs or response bodies."""
    from http.client import HTTPException, RemoteDisconnected

    cause = error.__cause__
    if isinstance(cause, HTTPError):
        return {"saveError": error.code, "saveHttpStatus": cause.code}
    if isinstance(cause, URLError):
        cause = cause.reason
    for kind, label in (
        (TimeoutError, "等待平台超时"),
        (RemoteDisconnected, "平台未返回应答即断开"),
        (ConnectionResetError, "连接被重置"),
        (ConnectionRefusedError, "连接被拒绝"),
        (HTTPException, "HTTP 应答不完整"),
        (UnicodeError, "应答编码无效"),
        (ValueError, "应答不是有效 JSON"),
    ):
        if isinstance(cause, kind):
            return {"saveError": error.code, "saveFailure": label}
    return {"saveError": error.code}


def server_url(value):
    if not isinstance(value, str):
        raise ApiError("API_CONFIG_INVALID", "项目地址必须是字符串")
    parts = urlsplit(value.strip())
    if (
        parts.scheme not in {"http", "https"}
        or not parts.hostname
        or parts.username
        or parts.password
        or parts.query
        or parts.fragment
    ):
        raise ApiError(
            "API_CONFIG_INVALID", "项目地址必须是无账号、查询参数或片段的 HTTP(S) 地址"
        )
    return value.strip().rstrip("/")


READ_ENDPOINTS = {
    "/develop/vscode/source/download/" + name + ".htm"
    for name in (
        "getModulePages", "getModulePage", "getProcedures", "getProcFun",
        "getTables", "getTable", "getViews", "getView", "getSystemScripts",
        "getSystemScript", "getModuleTree", "getOtherConfig", "getSkills", "getNextPage",
    )
} | {
    "/develop/login/isLogin.htm",
    "/develop/procedure/admin/getFunInfo.htm",
    "/develop/procedure/admin/getProcTree.htm",
    "/develop/procedure/admin/getFunList.htm",
    "/develop/systems/apps/developSystemList.htm",
    "/develop/systems/datasource/list.htm",
    "/develop/dev/models/config/getConfigs.htm",
    "/develop/dev/models/config/getConfig.htm",
    "/develop/dev/models/config/version/getCheckOutList.htm",
    "/develop/dev/pages/getPageModuleXml.htm",
    "/develop/dev/pages/getPageBaseInfo.htm",
}

_DEFAULT_HTTP_TIMEOUT = 120
_SOURCE_PULL_TIMEOUT = 300
_UNSPECIFIED_TIMEOUT = object()
_pulling_source = ContextVar("api_pulling_source", default=False)
_fixed_source_session = ContextVar("api_fixed_source_session", default=False)
_batch = ContextVar("api_procedure_batch", default=None)


@contextmanager
def procedure_batch(client, count):
    """One serial connection slot per upload, never shared with other jobs or logins."""
    if count < 2 or not isinstance(client, ApiClient):
        yield
        return
    slot = _ProcedureConnection(client)
    token = _batch.set(slot)
    try:
        yield
    finally:
        _batch.reset(token)
        slot.close()


class _ProcedureConnection:
    def __init__(self, client):
        self.client = client
        self.root = client.root_url
        self.connection = None

    def close(self):
        if self.connection is not None:
            self.connection.close()
            self.connection = None

    def open(self, request, context):
        from http.client import HTTPConnection, HTTPSConnection, RemoteDisconnected

        # Only a GET may use a previous response's socket. A POST always starts
        # fresh, and its response can supply the socket for the verified readback.
        if request.get_method() != "GET":
            self.close()
        reused = self.connection is not None and self.connection.sock is not None
        if not reused:
            self.connection = (HTTPSConnection(request.host, timeout=request.timeout, context=context)
                               if request.type == "https" else HTTPConnection(request.host, timeout=request.timeout))
        try:
            headers = {name.title(): value for name, value in request.header_items()}
            self.connection.request(request.get_method(), request.selector, request.data, headers)
            response = self.connection.getresponse()
        except (RemoteDisconnected, BrokenPipeError, ConnectionResetError):
            self.close()
            if reused:
                return None  # urllib opens a fresh connection for this read only
            raise
        response.url = request.full_url
        response.msg = response.reason
        if response.status != 200 or response.will_close:
            self.close()
        return response


def _batch_handler(context):
    from urllib.request import BaseHandler

    class BatchHandler(BaseHandler):
        # After proxy handling, before the standard HTTP(S) transport. Cookie,
        # redirect and HTTP error processing stay with the original opener.
        handler_order = 490

        def http_open(self, request):
            slot = getattr(request, "_procedure_slot", None)
            if slot is None:
                return None
            if request.has_proxy() or getattr(request, "_tunnel_host", None):
                slot.close()
                return None
            return slot.open(request, context)

        https_open = http_open

    return BatchHandler()


@contextmanager
def source_pull_timeout():
    token = _pulling_source.set(True)
    try:
        yield
    finally:
        _pulling_source.reset(token)


@contextmanager
def fixed_source_session():
    """Keep a download batch on one login while its pagination cursors are active."""
    token = _fixed_source_session.set(True)
    try:
        yield
    finally:
        _fixed_source_session.reset(token)


class ApiClient:
    def __init__(self, root_url, *, opener=None, timeout=_UNSPECIFIED_TIMEOUT):
        self.root_url = server_url(root_url)
        if opener is None:
            import http.cookiejar
            from urllib.request import HTTPCookieProcessor, HTTPSHandler, build_opener

            context = ssl.create_default_context()
            try:
                import certifi
            except ModuleNotFoundError as error:
                # A standalone checkout can use the interpreter's default trust store.
                if error.name != "certifi":
                    raise
            else:
                context.load_verify_locations(cafile=certifi.where())
            self.opener = build_opener(
                _batch_handler(context),
                HTTPCookieProcessor(http.cookiejar.CookieJar()),
                HTTPSHandler(context=context),
            )
        else:
            self.opener = opener
        if timeout is _UNSPECIFIED_TIMEOUT:
            self.timeout = _DEFAULT_HTTP_TIMEOUT
            self._source_pull_timeout = _SOURCE_PULL_TIMEOUT
        else:
            self.timeout = self._source_pull_timeout = timeout
        self.session = None
        self.access_token = None
        self.user = None
        self._session_auth = None

    def _connection_error(self, error, url):
        reason = error.reason if isinstance(error, URLError) else error
        target = (
            "当前项目平台"
            if urlsplit(url).netloc == urlsplit(self.root_url).netloc
            else "谷神登录服务"
        )
        if isinstance(reason, ssl.SSLCertVerificationError):
            return ApiError(
                "API_TLS_CERTIFICATE_ERROR",
                target + "的证书校验失败，请更新后端或检查系统受信任证书",
            )
        return ApiError(
            "API_CONNECTION_FAILED", "无法连接" + target + "，请核对地址和网络"
        )

    @property
    def has_session_credentials(self):
        return self._session_auth is not None

    def clear_session(self):
        self.session = None
        self.access_token = None
        self.user = None
        self._session_auth = None

    def logout(self):
        from urllib.request import HTTPCookieProcessor

        self.clear_session()
        for handler in getattr(self.opener, "handlers", ()):
            if isinstance(handler, HTTPCookieProcessor):
                handler.cookiejar.clear()

    def request(self, path, params=None, *, form=None, root=None):
        fixed_session = _fixed_source_session.get()
        if fixed_session and self.session is None:
            raise ApiError("API_LOGIN_REQUIRED", "源码下载期间平台登录已失效")
        # Only known reads may recover and repeat after an explicit login-expired response.
        safe_read = path in READ_ENDPOINTS
        try:
            return self._request_once(path, params, form=form, root=root)
        except ApiError as error:
            if (
                error.code != "API_LOGIN_REQUIRED"
                or not safe_read
                or root is not None
                or fixed_session
                or not self._session_auth
            ):
                raise
            user_id, password_hash = self._session_auth
            self._session_auth = None
            self._authenticate(user_id, password_hash)
            try:
                return self._request_once(path, params, form=form, root=root)
            except ApiError as repeated:
                if repeated.code == "API_LOGIN_REQUIRED":
                    self._session_auth = None
                raise

    def _request_once(self, path, params=None, *, form=None, root=None):
        from http.client import HTTPException
        from urllib.request import Request

        with request_progress(path, params=params, form=form):
            url = (root or self.root_url) + path
            if params:
                url += "?" + urlencode(params)
            body = urlencode(form).encode() if form is not None else None
            request = Request(
                url,
                data=body,
                headers={
                    "Accept": "application/json",
                    "plugin-version": "1.0.10",
                    **(
                        {"Content-Type": "application/x-www-form-urlencoded"}
                        if body is not None
                        else {}
                    ),
                },
            )
            timeout = self._source_pull_timeout if _pulling_source.get() else self.timeout
            slot = _batch.get()
            if slot is not None and slot.client is self:
                read = body is None and path == "/develop/vscode/source/download/getProcFun.htm"
                save = body is not None and path == "/develop/vscode/source/upload/commitProcFun.htm"
                if root is None and self.root_url == slot.root and (read or save):
                    request._procedure_slot = slot
                else:
                    slot.close()
            try:
                try:
                    with self.opener.open(request, timeout=timeout) as response:
                        result = json.loads(response.read().decode("utf-8"))
                except Exception:
                    if slot is not None and slot.client is self:
                        slot.close()
                    raise
            except HTTPError as error:
                raise ApiError(
                    "API_HTTP_ERROR", f"平台请求失败，HTTP {error.code}"
                ) from error
            except (URLError, TimeoutError, OSError) as error:
                raise self._connection_error(error, url) from error
            except HTTPException as error:
                # A truncated reply does not establish whether a save happened.
                # The upload code will read it back without repeating the POST.
                raise ApiError("API_RESPONSE_INVALID", "平台 HTTP 应答不完整或格式无效") from error
            except (ValueError, UnicodeError) as error:
                raise ApiError("API_RESPONSE_INVALID", "平台未返回有效 JSON") from error
            if not isinstance(result, dict) or type(result.get("code")) is not int:
                raise ApiError("API_RESPONSE_INVALID", "平台应答缺少 code")
            if result["code"] != 0:
                if result["code"] == 2:
                    self.session = None
                    self.access_token = None
                    self.user = None
                raise ApiError(
                    "API_LOGIN_REQUIRED" if result["code"] == 2 else "API_REQUEST_FAILED",
                    str(result.get("message") or "平台请求失败"),
                )
            return result.get("data")

    def login(self, user_id, password, rand_code=""):
        self.clear_session()
        if (
            not isinstance(user_id, str)
            or not user_id.strip()
            or not isinstance(password, str)
            or not password
        ):
            raise ApiError("API_LOGIN_INVALID", "必须提供账号和密码，密码仅通过 stdin 传递")
        return self._authenticate(user_id, hashlib.md5(password.encode()).hexdigest().upper(), rand_code)

    def _login_service(self):
        init = self.request("/develop/login/getSystemInitVar.htm")
        if init is not None and not isinstance(init, dict):
            raise ApiError("API_RESPONSE_INVALID", "登录初始化应答格式无效")
        return server_url((init or {}).get("cloudpath") or "https://dev.guthon.com")

    def _authenticate(self, user_id, password_hash, rand_code=""):
        self.session = None
        self.access_token = None
        self.user = None
        cloud = self._login_service()
        sign = self.request("/develop/login/getTranSign.htm")
        if not isinstance(sign, dict):
            raise ApiError("API_RESPONSE_INVALID", "登录参数格式无效")
        signed = {
            **sign,
            "userId": user_id,
            "randCode": rand_code,
            "pwd": password_hash,
        }
        remote = self.request("/open/remote-login/doLogin.htm", form=signed, root=cloud)
        if not isinstance(remote, dict):
            raise ApiError("API_RESPONSE_INVALID", "云端登录应答格式无效")
        logged = self.request("/develop/login/doLoginInit.htm", form=remote)
        user = logged.get("user") if isinstance(logged, dict) else None
        if not isinstance(user, dict) or not user.get("tokenId"):
            raise ApiError("API_RESPONSE_INVALID", "登录应答缺少用户令牌")
        version = self.request("/develop/login/isLogin.htm")
        try:
            main = tuple(
                (list(int(x) for x in version["mainVersion"].split(".")) + [0, 0, 0])[
                    :3
                ]
            )
            date = int(version["dateVersion"])
        except (KeyError, ValueError, TypeError, AttributeError) as error:
            raise ApiError("API_VERSION_UNSUPPORTED", "平台未提供可核验版本") from error
        if main < (2, 0, 0) or date < 202611101305:
            raise ApiError(
                "API_VERSION_UNSUPPORTED",
                "源码 API 需要谷神 2.0.0 且日期版本不早于 202611101305",
            )
        self.access_token = user["tokenId"]
        self.user = {
            key: user[key] for key in ("userId", "userName", "loginId") if key in user
        }
        self.session = {
            "userId": user.get("userId"),
            "loginId": user_id,
            "userName": user.get("userName"),
            "mainVersion": version["mainVersion"],
            "dateVersion": str(version["dateVersion"]),
        }
        self._session_auth = (user_id, password_hash)
        return dict(self.session)

    def ensure_login(self):
        if self.session is None and self._session_auth:
            user_id, password_hash = self._session_auth
            self._session_auth = None
            self._authenticate(user_id, password_hash)
        if self.session is None:
            raise ApiError(
                "API_LOGIN_REQUIRED",
                "请在当前 Nexus 会话登录；独立 CLI 拉取可通过 stdin 同时提供账号密码",
            )

    def validate_session(self):
        self.ensure_login()
        version = self.request("/develop/login/isLogin.htm")
        if (
            not isinstance(version, dict)
            or not version.get("mainVersion")
            or not version.get("dateVersion")
        ):
            raise ApiError("API_RESPONSE_INVALID", "登录状态应答缺少平台版本")
        return dict(self.session)

    def captcha(self):
        from http.client import HTTPException
        from urllib.request import Request

        cloud = self._login_service()
        request = Request(
            cloud + "/authimg.img?width=120&height=38",
            headers={"Accept": "image/png,image/jpeg,image/gif,image/webp"},
        )
        try:
            with self.opener.open(request, timeout=self.timeout) as response:
                kind = response.headers.get_content_type()
                if kind not in {"image/png", "image/jpeg", "image/gif", "image/webp"}:
                    raise ApiError("API_CAPTCHA_INVALID", "验证码返回了不支持的图像")
                data = response.read(512 * 1024 + 1)
                if len(data) > 512 * 1024:
                    raise ApiError("API_CAPTCHA_INVALID", "验证码图像过大")
                # A sized read may return a short body without raising IncompleteRead.
                remaining = getattr(response, "length", None)
                if not data or isinstance(remaining, int) and remaining > 0:
                    raise ApiError("API_CAPTCHA_INVALID", "验证码图像未接收完整，请重新获取")
        except (HTTPError, URLError, TimeoutError, OSError) as error:
            raise self._connection_error(error, request.full_url) from error
        except HTTPException as error:
            raise ApiError("API_CAPTCHA_INVALID", "验证码应答不完整或格式无效，请重新获取") from error
        return {"image": "data:" + kind + ";base64," + base64.b64encode(data).decode()}

    def designer_context(self):
        self.ensure_login()
        return {
            "rootUrl": self.root_url,
            "accessToken": self.access_token,
            "user": self.user,
            **{key: self.session[key] for key in ("mainVersion", "dateVersion")},
        }
