"""Best-effort diagnosis for a single local file. Never close another process."""
import os


def file_users(path):
    if os.name != "nt":
        return []
    try:
        if path.is_file():
            return _restart_manager_users(str(path))
    except (OSError, AttributeError, ValueError):
        # Windows editions without Restart Manager still report the native file error.
        pass
    return []


def _restart_manager_users(filename):
    import ctypes as c
    from ctypes import wintypes as w

    class UniqueProcess(c.Structure):
        _fields_ = [("pid", w.DWORD), ("started", w.FILETIME)]

    class ProcessInfo(c.Structure):
        _fields_ = [
            ("process", UniqueProcess), ("app", w.WCHAR * 256), ("service", w.WCHAR * 64),
            ("type", w.DWORD), ("status", w.DWORD), ("session", w.DWORD), ("restartable", w.BOOL),
        ]

    rm = c.WinDLL("rstrtmgr.dll")
    handle = w.DWORD()
    key = c.create_unicode_buffer(33)
    if rm.RmStartSession(c.byref(handle), 0, key):
        return []
    try:
        files = (w.LPCWSTR * 1)(filename)
        if rm.RmRegisterResources(handle, 1, files, 0, None, 0, None):
            return []
        processes = (ProcessInfo * 64)()
        count, needed, reasons = w.UINT(len(processes)), w.UINT(), w.DWORD()
        if rm.RmGetList(handle, c.byref(needed), c.byref(count), processes, c.byref(reasons)):
            return []
        return [f"{item.app or item.service or '进程'} (PID {item.process.pid})"
                for item in processes[:count.value] if item.process.pid]
    finally:
        rm.RmEndSession(handle)
