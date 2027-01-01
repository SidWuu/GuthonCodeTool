"""Consume one Guard PreToolUse grant at the native MCP provider boundary."""
from __future__ import annotations

import hashlib
import hmac
import json
import os
from pathlib import Path
import re
import stat
import tempfile
import time
import uuid

from common.runtime_paths import workspace_root


WRITES = {
    "api": {"write_document", "apply_source_batch", "resume_document_operation", "recover_source_batch"},
    "svn": {"update_procedure", "update_page_structure", "update_page_nodes", "insert_page_field",
            "update_page_field", "resume_procedure_operation", "resume_page_operation"},
    "database": {"create_workcopy", "save_workcopy"},
}
MESSAGE = ("GUTHON901 本次保存缺少有效的 Guard 写前许可，未执行写入。请更新并重新信任 guthon-guard，"
           "检查 SessionStart、PreToolUse 和宿主会话标识，重开会话后重新预览。可继续只读查询。")


class GateDenied(ValueError):
    code = "GUTHON901"


def _identity(meta, codebuddy_call=None):
    if not isinstance(meta, dict):
        raise GateDenied(MESSAGE)
    if codebuddy_call is not None:
        # The Hook provides a reference for this invocation. A message ID alone
        # is not the Hook's tool_use_id, and must never serve as its substitute.
        session = meta.get("workbuddy.ai/conversationId")
        turn = meta.get("workbuddy.ai/requestId")
        if (any(k in meta for k in ("sessionId", "threadId", "turnId", "callId", "x-codex-turn-metadata"))
                or not all(isinstance(x, str) and x for x in (session, turn, meta.get("workbuddy.ai/messageId")))):
            raise GateDenied(MESSAGE)
        return [session, turn, {"codebuddy": codebuddy_call}]
    if any(k in meta for k in ("workbuddy.ai/conversationId", "workbuddy.ai/requestId", "workbuddy.ai/messageId")):
        raise GateDenied(MESSAGE)
    turn = meta.get("x-codex-turn-metadata", {})
    if not isinstance(turn, dict):
        raise GateDenied(MESSAGE)
    session = turn.get("session_id", meta.get("sessionId"))
    turn_id = turn.get("turn_id", meta.get("turnId"))
    call = meta.get("callId")
    if (not all(isinstance(x, str) and x for x in (session, turn_id, call))
            or meta.get("sessionId", session) != session or meta.get("turnId", turn_id) != turn_id
            or meta.get("threadId", session) != turn.get("thread_id", session)):
        raise GateDenied(MESSAGE)
    return [session, turn_id, call]


def _consume(root, mode, action, arguments, meta, codebuddy_call):
    # The workspace holds only a MAC. Its single-use key lives outside the
    # checkout. Claim it before reading, so concurrent servers cannot both win.
    identity = [str(root), *_identity(meta, codebuddy_call), mode, action, arguments]
    encoded = json.dumps(identity, sort_keys=True, separators=(",", ":")).encode()
    ticket = hashlib.sha256(encoded).hexdigest()
    directory = Path(tempfile.gettempdir()) / f"guthon-pretool-{getattr(os, 'getuid', lambda: 'user')()}"
    info = directory.lstat()
    if (not stat.S_ISDIR(info.st_mode) or directory.resolve().is_relative_to(root)
            or os.name != "nt" and (info.st_uid != os.getuid() or info.st_mode & 0o077)):
        raise GateDenied(MESSAGE)
    claim = directory / uuid.uuid4().hex
    (directory / ticket).rename(claim)
    try:
        if not stat.S_ISREG(claim.lstat().st_mode) or claim.stat().st_size != 32:
            raise GateDenied(MESSAGE)
        key = claim.read_bytes()
    finally:
        claim.unlink()
    base = root / ".guthon"
    path = base / "write-gates" / ticket
    if path.resolve() != path or not stat.S_ISREG(path.lstat().st_mode) or path.stat().st_size > 512:
        raise GateDenied(MESSAGE)
    grant = json.loads(path.read_bytes())
    path.unlink()
    if not isinstance(grant, dict) or set(grant) != {"issued", "mac"} or type(grant["issued"]) is not int:
        raise GateDenied(MESSAGE)
    if not 0 <= time.time() - grant["issued"] <= 120:
        raise GateDenied(MESSAGE)
    runtime = json.loads((base / "hook-runtime.json").read_bytes())
    if (not isinstance(runtime, dict) or runtime.get("ready") is not True
            or runtime.get("event") != "SessionStart" or runtime.get("schemaVersion") != 1):
        raise GateDenied(MESSAGE)
    installed = [hashlib.sha256((base / name).read_bytes()).hexdigest()
                 for name in ("config.json", "standards-lock.json", "bootstrap-lock.json", "api-index.json")]
    body = [ticket, grant["issued"], runtime["pluginVersion"], installed]
    expected = hmac.digest(key, json.dumps(body, separators=(",", ":")).encode(), "sha256").hex()
    if not hmac.compare_digest(expected, grant["mac"]):
        raise GateDenied(MESSAGE)


def check_write(home, mode, action, arguments, meta, *, validate=None):
    """Validate provider arguments before consuming a grant. Never dispatch transport fields."""
    codebuddy_call = None
    if isinstance(arguments, dict) and "_guthonGuardCall" in arguments:
        arguments = arguments.copy()
        codebuddy_call = arguments.pop("_guthonGuardCall")
        if not isinstance(codebuddy_call, str) or not re.fullmatch(r"[a-f0-9]{64}", codebuddy_call):
            raise GateDenied(MESSAGE)
    if validate is not None:
        validate(arguments)
    if action not in WRITES[mode] or action == "recover_source_batch" and arguments.get("rollback") is not True:
        if codebuddy_call is not None:
            raise GateDenied(MESSAGE)
        return arguments
    try:
        root = workspace_root(home).resolve()
        for marker in (root / ".guthon/config.json", root / "tools/guthon-lint"):
            try:
                info = marker.lstat()
            except FileNotFoundError:
                if codebuddy_call is not None:
                    raise GateDenied(MESSAGE)
                return arguments
            if not stat.S_ISREG(info.st_mode):
                raise GateDenied(MESSAGE)
        _consume(root, mode, action, arguments, meta, codebuddy_call)
        return arguments
    except (OSError, KeyError, TypeError, ValueError, RuntimeError) as error:
        raise GateDenied(MESSAGE) from error
