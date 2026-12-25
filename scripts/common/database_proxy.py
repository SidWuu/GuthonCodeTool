"""Project-scoped SOCKS5 transport for database drivers. No process-wide socket changes."""
from contextlib import contextmanager, nullcontext
import hashlib
import ipaddress
import json
import select
import socket
import threading
import uuid

from common import config_store, database_readonly
from common.persistence import file_lock

SERVICE = "GuthonCodeTool.SOCKS5"


class ProxyError(ValueError):
    pass


def _receive(sock, size):
    data = bytearray()
    while len(data) < size:
        block = sock.recv(size - len(data))
        if not block:
            raise ProxyError("SOCKS5 代理提前断开连接")
        data.extend(block)
    return bytes(data)


def _field(text):
    value = text.encode("utf-8")
    if not 1 <= len(value) <= 255:
        raise ProxyError("SOCKS5 认证字段或目标域名长度须为 1 至 255 字节")
    return bytes([len(value)]) + value


def _address(host):
    try:
        ip = ipaddress.ip_address(host)
    except ValueError:
        return b'\x03' + _field(host.encode('idna').decode('ascii'))
    return bytes([1 if ip.version == 4 else 4]) + ip.packed


def open_socket(profile, host=None, port=None, timeout=10):
    """Without a destination just negotiate and authenticate the selected profile."""
    username = profile.get("username", "")
    password = database_readonly.get_password(profile["credentialRef"], service=SERVICE) if username else ""
    sock = None
    phase = "代理连接"
    try:
        sock = socket.create_connection((profile["host"], profile["port"]), timeout)
        method = 2 if username else 0
        sock.sendall(bytes([5, 1, method]))
        if _receive(sock, 2) != bytes([5, method]):
            raise ProxyError("SOCKS5 代理不支持所选认证方式，请检查端口和账号设置")
        if username:
            sock.sendall(b'\x01' + _field(username) + _field(password))
            if _receive(sock, 2) != b'\x01\x00':
                raise ProxyError("SOCKS5 代理认证失败，请检查用户名和密码")
        if host is not None:
            phase = "转发到数据库"
            sock.sendall(b'\x05\x01\x00' + _address(host) + int(port).to_bytes(2, "big"))
            version, code, reserved, kind = _receive(sock, 4)
            if version != 5 or reserved or kind not in (1, 3, 4):
                raise ProxyError("SOCKS5 代理返回无效响应")
            if code:
                reason = {2:"策略拒绝", 3:"网络不可达", 4:"主机不可达", 5:"连接被拒绝", 6:"连接超时"}
                raise ProxyError("SOCKS5 转发到数据库失败，" + reason.get(code, f"代理错误 {code}"))
            size = _receive(sock, 1)[0] if kind == 3 else (4 if kind == 1 else 16)
            _receive(sock, size + 2)
        result, sock = sock, None
        return result
    except OSError as error:
        reason = "超时" if isinstance(error, TimeoutError) else "失败"
        raise ProxyError(f"SOCKS5 {phase}{reason}，请检查代理服务、网络或端口映射") from error
    finally:
        if sock is not None:
            sock.close()


def mysql_connect(driver, profile, **options):
    if profile is None:
        return driver.connect(**options)
    connection = driver.connect(defer_connect=True, **options)
    sock = open_socket(profile, options["host"], options["port"], options.get("connect_timeout", 10))
    try:
        connection.connect(sock=sock)
        return connection
    except BaseException:
        sock.close()
        raise


def _relay(listener, remote, accepted):
    # libpq and Oracle Thin require a TCP endpoint. Accept just one local client.
    try:
        with listener:
            client, _ = listener.accept()
            accepted.set()
        with client, remote:
            remote.settimeout(None)
            while True:
                ready, _, _ = select.select([client, remote], [], [])
                for source in ready:
                    data = source.recv(65536)
                    if not data:
                        return
                    (remote if source is client else client).sendall(data)
    except OSError:
        pass  # EOF on the other end is reported by the driver.
    finally:
        remote.close()


@contextmanager
def driver_endpoint(profile, options, timeout, *, postgres=False):
    if profile is None:
        yield options
        return
    remote = open_socket(profile, options["host"], options["port"], timeout)
    try:
        with socket.socket() as listener:
            listener.bind(("127.0.0.1", 0))
            listener.listen(1)
            listener.settimeout(timeout)
            local = {**options, "port": listener.getsockname()[1]}
            local["hostaddr" if postgres else "host"] = "127.0.0.1"
            accepted = threading.Event()
            threading.Thread(target=_relay, args=(listener, remote, accepted), daemon=True).start()
            yield local
            if not accepted.wait(timeout):
                raise ProxyError("SOCKS5 数据库驱动未连接转发端口")
    except BaseException:
        remote.close()
        raise


def selected(config, key):
    section = config.get("datasource", {})
    routes = section.get("proxyByWorkspace", {})
    if key not in routes:
        return None
    profile = section.get("socks5", {}).get(routes[key])
    if profile is None:
        raise ProxyError("SOCKS5 项目绑定的代理不存在，请重新选择数据库代理")
    return profile


def with_proxy(connection, profile):
    return {**connection, "_socks5": profile} if profile else connection


def _summary(section, key):
    profiles = section.get("socks5", {})
    routes = section.get("proxyByWorkspace", {})
    revision = hashlib.sha256(json.dumps([profiles, routes], sort_keys=True).encode()).hexdigest()
    return {"ok": True, "workspaceKey": key, "revision": revision, "selected": routes.get(key, ""),
            "profiles": [{"id": pid, "name": item["name"], "host": item["host"], "port": item["port"],
                          "username": item.get("username", ""), "usage": list(routes.values()).count(pid)}
                         for pid, item in profiles.items()]}


def _text(value, label):
    if not isinstance(value, str) or not value.strip() or not value.isprintable() or "${" in value:
        raise ProxyError(f"SOCKS5 {label}无效")
    return value.strip()


def configure(home, key, payload):
    action = payload["action"]
    with (nullcontext() if action in ("proxy-list", "proxy-test") else file_lock(home / "config/.configuration.lock")):
        doc = config_store.read(home)
        if doc["schemaVersion"] != 3 or (key and key not in doc["workspaces"]) or (not key and action == "proxy-select"):
            raise ProxyError("SOCKS5 需要统一配置和已登记项目")
        section = doc["datasource"]
        current = _summary(section, key)
        if action == "proxy-list":
            return current
        if payload.get("revision") != current["revision"]:
            raise ProxyError("SOCKS5 代理配置已变化，请重新打开")
        profiles = section.setdefault("socks5", {})
        routes = section.setdefault("proxyByWorkspace", {})
        pid = payload.get("id", "")
        if not isinstance(pid, str) or (pid and pid not in profiles) or (action == "proxy-select" and "id" not in payload):
            raise ProxyError("SOCKS5 代理不存在")
        old = profiles.get(pid, {})
        previous = old.get("credentialRef")
        new_secret = None
        if action == "proxy-test" and pid:
            with open_socket(old):
                return {**current, "tested": True}
        if action == "proxy-select":
            if pid:
                routes[key] = pid
            else:
                routes.pop(key, None)
        elif action == "proxy-delete" and pid:
            if pid in routes.values():
                raise ProxyError("SOCKS5 代理仍有项目使用，请先切换这些项目的数据库代理")
            del profiles[pid]
        elif action == "proxy-save":
            item = {field: _text(payload.get(field), label) for field, label in (("name","名称"),("host","主机"))}
            port = payload.get("port")
            if type(port) is not int or not 1 <= port <= 65535:
                raise ProxyError("SOCKS5 端口须为 1 至 65535")
            if any(c.isspace() or c in '/@?#' for c in item["host"]):
                raise ProxyError("SOCKS5 主机只填写 IP 或域名")
            if ":" in item["host"]:
                try:
                    ipaddress.IPv6Address(item["host"])
                except ValueError as error:
                    raise ProxyError("SOCKS5 请单独填写主机与端口") from error
            if any(p["name"] == item["name"] and i != pid for i, p in profiles.items()):
                raise ProxyError("SOCKS5 代理名称已存在")
            item["port"] = port
            username, password = payload.get("username", ""), payload.get("password", "")
            if not isinstance(username, str) or not isinstance(password, str) or (password and not username):
                raise ProxyError("SOCKS5 请同时填写账号与密码")
            if username:
                item["username"] = _text(username, "用户名")
                _field(item["username"])
                if password:
                    _field(password)
                    new_secret = "socks5." + uuid.uuid4().hex
                    item["credentialRef"] = new_secret
                elif previous and all(old.get(k) == item[k] for k in ("host","port","username")):
                    item["credentialRef"] = previous
                else:
                    raise ProxyError("SOCKS5 请输入代理密码")
            pid = pid or uuid.uuid4().hex
            profiles[pid] = item
        else:
            raise ProxyError("SOCKS5 操作无效")
        if new_secret:
            database_readonly.set_password(new_secret, password, service=SERVICE)
        try:
            config_store.write(home, doc)
        except Exception:
            if new_secret:
                database_readonly.delete_password(new_secret, service=SERVICE)
            raise
        if previous and not any(p.get("credentialRef") == previous for p in profiles.values()):
            database_readonly.delete_password(previous, service=SERVICE)
        return _summary(section, key)
