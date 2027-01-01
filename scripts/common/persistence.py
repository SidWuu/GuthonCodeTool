"""Serialize local read/modify/write operations across threads and processes."""

from __future__ import annotations

import errno
import os
import tempfile
import threading
import time
from contextlib import contextmanager
from pathlib import Path

try:
    import fcntl
except ImportError:
    import msvcrt
    fcntl = None

_guard = threading.Lock()
_locks = {}
_held = threading.local()


@contextmanager
def _thread_lock(lock, timeout):
    if not lock.acquire(timeout=timeout):
        raise TimeoutError("Timed out waiting for configuration lock in this process")
    try:
        yield
    finally:
        lock.release()


@contextmanager
def file_lock(path: Path, timeout=30):
    if timeout <= 0:
        raise ValueError("Lock timeout must be positive")
    deadline = time.monotonic() + timeout
    path = Path(path).resolve()
    with _guard:
        lock = _locks.setdefault(str(path), threading.RLock())
    with _thread_lock(lock, timeout):
        held = getattr(_held, "paths", set())
        if str(path) in held:
            yield
            return
        path.parent.mkdir(parents=True, exist_ok=True)
        path.touch(exist_ok=True)
        with path.open("r+b") as handle:
            while True:
                try:
                    handle.seek(0)
                    if fcntl:
                        fcntl.flock(handle.fileno(), fcntl.LOCK_EX | fcntl.LOCK_NB)
                    else:
                        # Windows can lock past EOF. Reading the lock byte first
                        # would fail while another process holds it.
                        msvcrt.locking(handle.fileno(), msvcrt.LK_NBLCK, 1)
                    break
                except OSError as error:
                    if time.monotonic() >= deadline:
                        raise TimeoutError(f"Timed out waiting for configuration lock: {path.name}") from error
                    time.sleep(0.05)
            _held.paths = held | {str(path)}
            try:
                yield
            finally:
                _held.paths = held
                handle.seek(0)
                if fcntl:
                    fcntl.flock(handle.fileno(), fcntl.LOCK_UN)
                else:
                    msvcrt.locking(handle.fileno(), msvcrt.LK_UNLCK, 1)


def atomic_text(path: Path, text: str):
    """Persist UTF-8 text without host-dependent newline translation."""
    atomic_bytes(path, text.encode('utf-8'))


def atomic_bytes(path: Path, data: bytes):
    path.parent.mkdir(parents=True, exist_ok=True)
    # A valid long target (for example, a draft keyed by its review hash)
    # may have no room for a random suffix when its whole name is repeated.
    fd, name = tempfile.mkstemp(prefix=".guthon-", suffix=".tmp", dir=path.parent)
    try:
        with os.fdopen(fd, "wb") as handle:
            handle.write(data)
            handle.flush()
            os.fsync(handle.fileno())
        replace_with_retry(name, path)
    finally:
        Path(name).unlink(missing_ok=True)


def replace_with_retry(source, target, *, operation=None):
    """Retry only the atomic rename, never the surrounding transaction."""
    return retry_windows_file(lambda: os.replace(source, target), source, operation, target)


def windows_file_error(error):
    code = getattr(error, "winerror", None)
    if code in (5, 32, 33):
        return f"WinError {code}"
    # Windows CRT opens can report EACCES without preserving GetLastError.
    if os.name == "nt" and code is None and error.errno == errno.EACCES:
        return f"Errno {error.errno}"
    return None


def retry_windows_file(action, path, operation, destination=None):
    # Keep the short budget for generic atomic configuration saves.
    delays = (0.05, 0.1, 0.2, 0.4)
    if operation:
        delays += (0.8, 1.6)
    for attempt in range(len(delays) + 1):
        try:
            return action()
        except OSError as error:
            label = windows_file_error(error)
            if not label:
                raise
            if attempt < len(delays):
                time.sleep(delays[attempt])
                continue
            if not operation:
                raise
            from common.windows_file_use import file_users

            reason = {
                32: "共享冲突，其他进程正在使用文件或目录",
                33: "锁定冲突，其他进程锁定了文件的一部分",
            }.get(getattr(error, "winerror", None), "拒绝访问，可能存在文件占用、权限不足或安全软件拦截")
            users = file_users(Path(path))
            detail = ("检测到正在使用该文件的程序：" + "、".join(users[:5]) + "。") if users else ""
            location = f"{path} → {destination}" if destination else str(path)
            raise PermissionError(
                f"{operation}失败（{label}，已重试 {attempt} 次）：{reason}。"
                f"{detail}请保存修改并关闭占用程序，检查目录修改权限和安全软件拦截记录后重试。"
                f"请勿删除事务备份。路径：{location}"
            ) from error
