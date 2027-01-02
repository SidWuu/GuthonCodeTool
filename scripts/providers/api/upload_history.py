"""Discover pending saves from authoritative receipts, independent of the history page."""

from collections import OrderedDict
import json
import os
from pathlib import Path
import struct
import sys
from threading import Lock

from common.write_receipts import normalize_write_receipt
from .client import ApiError, READ_ENDPOINTS


UNVERIFIED = frozenset({
    "UNKNOWN", "REMOTE_REQUEST_STARTED", "REMOTE_ACKNOWLEDGED", "SAVE_REQUEST_STARTED",
    "CHECKOUT_REQUEST_STARTED", "REMOTE_VERIFIED_LOCAL_PENDING",
})


UPLOAD_KINDS = {"upload", "module-upload", "module-parameter-upload"}
PLATFORM_KINDS = {"platform-request", "database-structure", "create-function"}
RESOLVED_UPLOADS = {"FIRST_SAVE_READY", "CONFIRMED_NOT_SAVED"}
_SUBMISSION_PREFIXES = ("submitted-", "accepted-")
_REMOTE_DONE = {"REMOTE_READBACK_VERIFIED", "REMOTE_VERIFIED_LOCAL_CONFLICT"}
_SUCCESS = {"REMOTE_READBACK_VERIFIED", "ALREADY_REMOTE", "UNCHANGED"}
_IN_FLIGHT = ("UNKNOWN", "REMOTE_REQUEST_STARTED", "CHECKOUT_REQUEST_STARTED",
              "SAVE_REQUEST_STARTED", "REMOTE_ACKNOWLEDGED")
_NO_VERIFY = frozenset(RESOLVED_UPLOADS | {
    "PRECHECK", "REMOTE_REQUEST_PREPARED", "NOT_PERFORMED", "REJECTED_BEFORE_WRITE",
    "UNCHANGED", "ALREADY_REMOTE", "REMOTE_READBACK_VERIFIED", "REMOTE_VERIFIED_LOCAL_CONFLICT",
    "FAILED", "REMOTE_REJECTED", "CHECKOUT_REJECTED", "CHECKOUT_VERIFIED_SAVE_NOT_PERFORMED",
    "CHECKOUT_ABSENT_SAVE_NOT_PERFORMED", "CHECKED_OUT_BY_OTHER_SAVE_NOT_PERFORMED",
})


def _pending(stage, kind):
    if stage == "PREPARED":
        return kind != "upload"
    if stage in UNVERIFIED:
        return True
    if stage not in _NO_VERIFY:
        raise ValueError("Unrecognized upload stage")
    return False


def interrupted_summary(record):
    """Show durable item evidence even if the process stopped before batch finalization."""
    if record.get("kind") not in UPLOAD_KINDS or record.get("stage") not in {"PREPARED", "PARTIAL"}:
        return record
    rows = record.get("results") or []
    phases = {row["stage"] for row in rows}
    # A request may have left this process without an acknowledgement.
    phase = next((name for name in _IN_FLIGHT if name in phases), None)
    if ("REMOTE_VERIFIED_LOCAL_PENDING" in phases and not phase
            and (record["stage"] == "PREPARED" or
                 len(rows) == len(record.get("paths", [])) and phases <= _SUCCESS | {"REMOTE_VERIFIED_LOCAL_PENDING"})):
        return {**record, "mutation": "WRITE_STARTED", "dispatchStatus": "ACKNOWLEDGED",
                "platformResult": "VERIFIED", "readbackStatus": "VERIFIED",
                "localWrite": "PENDING", "receiptStatus": "PENDING"}
    if record["stage"] != "PREPARED":
        return record
    if not phase:
        if phases.isdisjoint(_REMOTE_DONE):
            return record
        complete = len(rows) == len(record.get("paths", [])) and phases <= _SUCCESS
        phase = "REMOTE_READBACK_VERIFIED" if complete else "PARTIAL"
    state = normalize_write_receipt({"kind": "upload", "stage": phase, "results": rows})
    fields = ("mutation", "dispatchStatus", "platformResult", "readbackStatus", "localWrite")
    return {**record, **{key: state[key] for key in fields}, "receiptStatus": "PENDING"}


def _short_batch(record):
    return (record["kind"] in UPLOAD_KINDS and record["stage"] in {"PARTIAL", "PREPARED"}
            and len(record.get("results", [])) < len(record.get("paths", [])))


def _check_missing_results(directory, record, missing, workspace_key):
    """Only a short batch needs to consult evidence outside record.json."""
    from .store import digest

    identifier = record["operationId"]
    hashes = {digest(path) for path in missing}
    try:
        with os.scandir(directory / "operations" / identifier) as entries:
            for entry in entries:
                if (entry.name.startswith(_SUBMISSION_PREFIXES)
                        and entry.name.rsplit("-", 1)[-1].partition(".")[0] in hashes):
                    raise ValueError("Submission without a result")
        if record["kind"] != "upload":
            for path_hash in hashes:
                marker = directory / "module-upload-pending" / (path_hash + ".json")
                if module_marker(marker, workspace_key) == identifier:
                    raise ValueError("Reserved module without a result")
    except (OSError, ApiError) as error:
        raise ValueError("Cannot verify interrupted batch") from error


def _needs_readback(record, *, response_only=False):
    # A PREPARED batch may already contain a dispatched item. Older receipts
    # also used receiptStatus=PENDING before the first request, on its own.
    return (record.get("dispatchStatus") in ("DISPATCHED", "UNKNOWN")
            or record.get("platformResult") == "UNKNOWN"
            or (not response_only and record.get("platformResult") == "ACKNOWLEDGED")
            or record.get("readbackStatus") in ("PENDING", "UNKNOWN")
            or record.get("localWrite") in ("PENDING", "UNKNOWN")
            or record.get("receiptStatus") == "UNKNOWN")


def pending_paths(record, identifier, workspace_key, *, directory=None):
    """Classify before caching, including receipts recovered from older releases."""
    kind = record.get("kind")
    if not isinstance(kind, str) or not kind:
        raise ValueError("Missing receipt kind")
    if kind not in UPLOAD_KINDS:
        # Standalone platform operations have their own recovery flow. A
        # damaged kind must not hide a batch of submitted source objects.
        if "results" in record and "paths" in record and (
                _needs_readback(record) or any(isinstance(row, dict) and "submittedHash" in row
                                              for row in record["results"])):
            raise ValueError("Upload evidence without an upload kind")
        return None
    if record.get("workspaceKey", workspace_key) != workspace_key or record.get("operationId") != identifier:
        raise ValueError("Receipt identity mismatch")
    rows = record.get("results", [])
    paths = record.get("paths", [])
    stage = record.get("stage")
    if (not isinstance(stage, str) or not stage or not isinstance(rows, list)
            or stage == "PARTIAL" and not rows or not isinstance(paths, list)
            or "index" in record and not isinstance(record["index"], dict)
            or any(not isinstance(path, str) or not path for path in paths)):
        raise ValueError("Incomplete receipt")
    pending = []
    seen = set()
    selected = set(paths)
    if len(paths) != len(selected):
        raise ValueError("Duplicate upload path")
    # A batch can stop on the first failure. Unattempted paths have no row.
    operation_pending = stage != "PARTIAL" and _pending(stage, kind)
    has_unverified_item = False
    for row in rows:
        if not isinstance(row, dict) or not isinstance(row.get("stage"), str) or not row["stage"]:
            raise ValueError("Missing result stage")
        if row["stage"] in RESOLVED_UPLOADS:
            proof = row.get("resolution")
            original = proof.get("original") if isinstance(proof, dict) else None
            if (kind != "upload" or not isinstance(original, dict) or original.get("stage") != "UNKNOWN"
                    or original.get("code") != "API_REMOTE_RESULT_UNKNOWN"
                    or any(original.get(k) != row.get(k) for k in ("path", "beforeHash", "submittedHash"))
                    or proof.get("remoteHash") != row.get("beforeHash") or not proof.get("remoteHash")
                    or not row.get("submittedHash") or not proof.get("reviewHash")
                    or proof.get("decision") != row["stage"] or not proof.get("checkedAt")
                    or row.get("receiptStatus") != "RESOLVED" or row.get("platformResult") != "UNCONFIRMED"
                    or any(k in row or k in original for k in ("acceptedHash", "acceptedVersion", "nativeAcceptedVersion",
                                                               "saveAcknowledged", "pageProtocol", "remoteHash"))
                    or row["stage"] == "FIRST_SAVE_READY" and proof.get("version") not in (None, "")
                    or row["stage"] == "CONFIRMED_NOT_SAVED" and not (proof.get("evidence") and proof.get("version"))):
                raise ValueError("Incomplete local upload resolution")
        if stage == "REMOTE_READBACK_VERIFIED" and row["stage"] not in _SUCCESS:
            raise ValueError("Completed upload has a non-successful result")
        if stage == "REJECTED_BEFORE_WRITE" and (row["stage"] in UNVERIFIED or row["stage"] in _REMOTE_DONE):
            raise ValueError("Rejected upload contains a dispatched item")
        if row["stage"] in UNVERIFIED:
            has_unverified_item = True
        elif _needs_readback(row):
            raise ValueError("Unresolved result marked as final")
        unresolved = _pending(row["stage"], kind) or (stage == "PREPARED" and row["stage"] in _REMOTE_DONE)
        path = row.get("path")
        if unresolved or paths or path is not None:
            if not isinstance(path, str) or not path or path in seen or (paths and path not in selected):
                raise ValueError("Missing or inconsistent result path")
            seen.add(path)
        if unresolved:
            pending.append(path)
    if stage == "REMOTE_READBACK_VERIFIED" and (pending or paths and len(seen) != len(paths)):
        raise ValueError("Inconsistent completed receipt")
    # A prior verified item can still be waiting for the index. It cannot
    # account for an outstanding remote write on another item.
    if not has_unverified_item and stage not in UNVERIFIED and _needs_readback(record):
        raise ValueError("Unresolved batch without a matching item")
    if directory is not None and _short_batch(record):
        _check_missing_results(directory, record, (path for path in paths if path not in seen), workspace_key)
    if not pending and not operation_pending:
        return None
    return pending or paths


def validate_receipt(record, identifier, workspace_key, *, directory=None):
    try:
        pending_paths(record, identifier, workspace_key, directory=directory)
    except (ValueError, AttributeError, TypeError) as error:
        raise ApiError("API_OPERATION_INVALID", "操作回执缺少有效明细，请人工核对，切勿重发") from error


def require_verifiable(record, identifier, workspace_key, *, directory):
    validate_receipt(record, identifier, workspace_key, directory=directory)
    try:
        if not isinstance(record.get("paths"), list) or not isinstance(record.get("results"), list):
            raise ValueError("Missing result list")
        if any(item.get("path") not in record["paths"] for item in record["results"]):
            raise ValueError("Inconsistent result path")
        if record.get("kind") == "module-upload":
            for item in record["results"]:
                if item["stage"] not in UNVERIFIED and item["stage"] != "PREPARED":
                    continue
                attempted = item.get("saveAttempted")
                if type(attempted) is not bool or (
                        item["stage"] in {"SAVE_REQUEST_STARTED", "REMOTE_ACKNOWLEDGED"} and not attempted
                        or item["stage"] in {"PREPARED", "CHECKOUT_REQUEST_STARTED"} and attempted):
                    raise ValueError("Missing or inconsistent dispatch status")
    except (ValueError, AttributeError, TypeError) as error:
        raise ApiError("API_OPERATION_INVALID", "原上传回执缺少有效明细，请人工核对，不能重发") from error


def submitted_text(store, operation, result):
    """Read the originally reviewed UTF-8 bytes, preserving Windows newlines."""
    from .store import digest

    module = operation["kind"] == "module-upload"
    code = "API_MODULE_OPERATION_INVALID" if module else "API_OPERATION_INVALID"
    folder = store.directory / "operations" / operation["operationId"]
    path = folder / ("submitted-" + digest(result["path"]) + (".json" if module else ".txt"))
    try:
        text = path.read_bytes().decode("utf-8")
    except (OSError, UnicodeDecodeError) as error:
        raise ApiError(code, "原操作提交快照不可读，请人工核对，切勿重发") from error
    if digest(text) != result.get("submittedHash"):
        message = "提交快照哈希与原操作不一致" if module else "提交记录正文与哈希不一致"
        raise ApiError(code, message + "，请人工核对，切勿重发")
    return text


def unreadable(identifier):
    return {"operationId": identifier, "stage": "RECEIPT_UNREADABLE", "kind": "unreadable",
            "message": "操作回执不完整或身份不一致，请核对原记录，不能据此重发"}


def module_marker(path, workspace_key):
    try:
        record = json.loads(path.read_bytes())
        identifier = record["operationId"]
        if (not isinstance(identifier, str) or not identifier.replace("-", "").replace("_", "").isalnum()
                or record.get("workspaceKey", workspace_key) != workspace_key):
            raise ValueError("Invalid module save marker")
        return identifier
    except FileNotFoundError:
        return None
    except (ValueError, KeyError, TypeError, OSError) as error:
        raise ApiError("API_OPERATION_INVALID", "模块参数上传标记不完整，请核对原操作，不能重发") from error


def orphan_markers(directory, workspace_key, known):
    """Include surviving reservation files even if a receipt was lost."""
    try:
        entries = os.scandir(directory / "module-upload-pending")
    except FileNotFoundError:
        return
    with entries:
        for entry in entries:
            if not entry.name.endswith(".json"):
                continue
            path = Path(entry.path)
            try:
                identifier = module_marker(path, workspace_key)
            except ApiError:
                identifier = path.stem
            if identifier and identifier not in known:
                known.add(identifier)
                yield {**unreadable(identifier), "latchFile": entry.name}


def has_submission(directory):
    # A local edit may leave a before-image. A submitted snapshot or a
    # platform reply is evidence of an upload even if the other file was lost.
    try:
        with os.scandir(directory) as entries:
            return any(entry.name.startswith(_SUBMISSION_PREFIXES) for entry in entries)
    except FileNotFoundError:
        return False


_HEALTH_TERMINAL = {
    "REMOTE_READBACK_VERIFIED",
    "UNCHANGED",
    "ALREADY_REMOTE",
    "REJECTED_BEFORE_WRITE",
    "FAILED",
    "REMOTE_REJECTED",
}
_HEALTH_PENDING = {
    "UNKNOWN",
    "REMOTE_REQUEST_STARTED",
    "REMOTE_ACKNOWLEDGED",
    "REMOTE_VERIFIED_LOCAL_CONFLICT",
}


def platform_record(record):
    """Some older platform receipts retained dispatch defaults after the final response."""
    if (record.get("kind") in PLATFORM_KINDS
            and record.get("stage") in {"PLATFORM_ACKNOWLEDGED", "REMOTE_READBACK_VERIFIED", "UNKNOWN", "FAILED"}
            and record.get("dispatchStatus") == "DISPATCHED" and record.get("receiptStatus") == "PENDING"):
        return {k: v for k, v in record.items() if k not in {
            "platformResult", "readbackStatus", "receiptStatus", "dispatchStatus", "localWrite",
        }}
    return record


def _health_paths(record):
    """Project health also reports local conflicts and pending platform operations."""
    kind = record.get("kind")
    if (kind == "platform-request" and record.get("method") in ("GET", "POST")
            and record.get("endpoint") in READ_ENDPOINTS):
        return None
    if kind not in UPLOAD_KINDS and kind not in PLATFORM_KINDS:
        return None
    rows = record.get("results")
    pending = [row.get("path", "") for row in rows if isinstance(row, dict)
               and row.get("stage") in _HEALTH_PENDING] if isinstance(rows, list) else []
    stage = record.get("stage")
    if not pending:
        if stage == "PARTIAL" or stage in _HEALTH_TERMINAL:
            return None
        # pending_paths already checked item-level dispatches and missing
        # snapshots. Merely preparing an upload does not call the platform.
        if kind == "upload" and stage in {"PREPARED", "PRECHECK", "REMOTE_REQUEST_PREPARED"}:
            return None
        # These operations end at the platform response. An acknowledgement
        # is history, not a verified source save or a request to read it back.
        if kind in PLATFORM_KINDS and stage == "PLATFORM_ACKNOWLEDGED" and not _needs_readback(
                platform_record(record), response_only=True):
            return None
    return pending or (record["paths"] if isinstance(record.get("paths"), list) else [])


_FILE_IDENTITY = struct.Struct("!QQQqq")


def _stamp(stat):
    try:
        return _FILE_IDENTITY.pack(stat.st_dev, stat.st_ino, stat.st_size, stat.st_mtime_ns, stat.st_ctime_ns)
    except struct.error:
        # For example, a Windows filesystem may expose a 128-bit file ID.
        return None


class _ProjectReceipts(OrderedDict):
    __slots__ = ("reader",)


_RETIRED = object()


class _TerminalReceipts:
    """Remember only receipts clear for both upload status and project health.

    A file LRU can re-read the whole directory when new IDs sort ahead of
    cached rows. Admit new rows up to a shared byte budget, evict inactive
    projects first and always parse uncached or changed receipts.
    """

    def __init__(self, budget=1536 * 1024):
        self._budget = budget
        self._projects = OrderedDict()
        self._used = 0
        self._lock = Lock()

    def project(self, scope, reader=None):
        with self._lock:
            found = self._projects.get(scope)
            if found is None:
                entries = _ProjectReceipts()
            else:
                self._projects.move_to_end(scope)
                entries = found[0]
            entries.reader = reader
            return entries

    def matches(self, entries, reader, identifier, stamp):
        with self._lock:
            if entries.get(identifier) != stamp:
                return False
            if entries.reader is reader:
                entries.move_to_end(identifier)
            return True

    @staticmethod
    def _charge(identifier, stamp):
        # Include the ordered map's hash slots and links as well as its payload.
        return sys.getsizeof(identifier) + sys.getsizeof(stamp) + 112

    def _retire(self, scope):
        entries, size = self._projects.pop(scope)
        if not self._projects:
            self._projects.clear()
        entries.reader = _RETIRED
        entries.clear()
        self._used -= size

    def remember(self, scope, entries, identifier, stamp, reader=None):
        with self._lock:
            known, size = self._projects.get(scope, (entries, 0))
            if known is not entries or entries.reader is not reader:
                return False
            if identifier in entries:
                charge = sys.getsizeof(stamp) - sys.getsizeof(entries[identifier])
            else:
                charge = self._charge(identifier, stamp)
            if not size:
                # Scope and value tuples, map headers, first allocation and reader.
                charge += sum(map(sys.getsizeof, scope)) + 896
            if size + charge > self._budget:
                return False
            while self._used + charge > self._budget:
                oldest = next(iter(self._projects))
                if oldest == scope:
                    return False
                self._retire(oldest)
            entries[identifier] = stamp
            entries.move_to_end(identifier)
            self._used += charge
            self._projects[scope] = (entries, size + charge)
            return True

    def finish(self, scope, entries, reader, retained):
        # Only a complete, uninterrupted scan can identify the unused prefix.
        # There is no second directory walk or per-scan set of file names.
        with self._lock:
            if entries.reader is not reader or retained >= len(entries):
                return
            size = self._projects[scope][1]
            while len(entries) > retained:
                identifier, stamp = entries.popitem(last=False)
                size -= self._charge(identifier, stamp)
            if not entries or sys.getsizeof(entries) > 384 + 112 * retained:
                # A large archive can leave a sparse hash table at its old capacity.
                self._retire(scope)
            else:
                self._used -= self._projects[scope][1] - size
                self._projects[scope] = (entries, size)


_terminal_receipts = _TerminalReceipts()


def receipts(root):
    try:
        entries = os.scandir(root)
    except FileNotFoundError:
        return
    with entries:
        for entry in entries:
            if not entry.is_dir(follow_symlinks=False):
                continue
            filename = os.path.join(entry.path, "record.json")
            try:
                stat = os.stat(filename)
            except FileNotFoundError:
                if not has_submission(entry.path):
                    continue
                filename = None
                stat = entry.stat(follow_symlinks=False)
            except OSError:
                # Keep a locked or otherwise unreadable receipt visible. A
                # stale cache hit must never stand in for its file identity.
                filename = None
                stat = entry.stat(follow_symlinks=False)
            yield entry.name, filename, stat


def pending_receipts(directory, key, *, health=False, recheck=False, resolutions=None):
    """Only skip an unchanged receipt known to be clear for both status and health."""
    root = os.fspath(directory / "operations")
    scope = (root, key)
    cache = _terminal_receipts
    reader = object()
    completed = cache.project(scope, reader)
    retained = 0
    for identifier, filename, stat in receipts(root):
        if filename is None:
            yield stat.st_mtime_ns, identifier, unreadable(identifier), []
            continue
        try:
            stamp = _stamp(stat)
            if not recheck and stamp is not None and cache.matches(completed, reader, identifier, stamp):
                retained += 1
                continue
            with open(filename, "rb", buffering=0) as handle:
                record = json.load(handle)
            paths = pending_paths(record, identifier, key, directory=directory)
            if resolutions is not None and record["kind"] == "upload":
                for row in record.get("results", []):
                    if row["stage"] in RESOLVED_UPLOADS and row["path"] in resolutions:
                        resolutions[row["path"]].add((row["beforeHash"], row["stage"]))
            if paths is None:
                attention = _health_paths(record)
                # The receipt stamp cannot invalidate a sibling snapshot or reservation.
                if attention is None and stamp is not None and not _short_batch(record):
                    if cache.remember(scope, completed, identifier, stamp, reader):
                        retained += 1
                if not health or attention is None:
                    continue
                paths = attention
        except (OSError, ValueError, TypeError, AttributeError, KeyError):
            record, paths = unreadable(identifier), []
        yield stat.st_mtime_ns, identifier, record, paths
    cache.finish(scope, completed, reader, retained)


def historical_reason(workspace, record, paths):
    """Presentation only. Never used to authorize a write or cached by receipt stamp."""
    if record.get("kind") != "upload" or not paths or not workspace.get("providerSourceRoot"):
        return None
    from .store import ApiStore
    import sqlite3

    reasons = set()
    rows = {row["path"]: row for row in record.get("results", [])}
    try:
        for path in paths:
            row = rows.get(path, {})
            if (row.get("stage") != "UNKNOWN" or not row.get("submittedHash")
                    or not row.get("beforeHash")):
                return None
            store = ApiStore(workspace)
            if not store.path.is_file() or not store.root.is_dir():
                return None
            try:
                current = store.read(path)
            except ApiError as error:
                if (error.code != "API_SOURCE_NOT_FOUND" or store._path(path).exists()
                        or row.get("code") != "API_REMOTE_RESULT_UNKNOWN" or not path.endswith(".gss")):
                    return None
                reasons.add("已不在本地源码中")
                continue
            meta = current["metadata"]
            version = meta.get("versionMac")
            if (row.get("pageProtocol") != "native-json" or not row.get("nativeAcceptedVersion")
                    or row.get("code") != "API_PAGE_NATIVE_READBACK_MISMATCH"
                    or meta.get("pageSource") != "native-editor" or not version
                    or version in (row.get("nativeBeforeVersion"), row["nativeAcceptedVersion"])
                    or current["baseHash"] == row["beforeHash"]
                    or current["baseHash"] != current["sourceHash"] or store._conflict_path(path).exists()):
                return None
            reasons.add("当前页面已同步其他版本")
    except (ApiError, OSError, sqlite3.Error, ValueError, KeyError, TypeError):
        return None
    return "、".join(sorted(reasons)) or None


def pending_uploads(store, *, summaries=False, recheck=False, resolutions=None, historical=None):
    pending = []
    key = store.workspace["workspaceKey"]
    for stamp, identifier, record, paths in pending_receipts(
            store.directory, key, recheck=recheck, resolutions=resolutions):
        if historical is not None and not recheck:
            reason = historical_reason(store.workspace, record, paths)
            if reason:
                historical.append({"operationId": identifier, "paths": paths, "reason": reason})
                continue
        if summaries and record["kind"] != "unreadable":
            record = {"operationId": identifier, "kind": record["kind"], "stage": record["stage"],
                      "paths": paths}
        pending.append((stamp, record))
    pending.sort(key=lambda pair: (-pair[0], pair[1]["operationId"]))
    records = [record for _, record in pending]
    records.extend(orphan_markers(store.directory, key, {row["operationId"] for row in records}))
    return records


def check_pending(store, paths, *, resolutions=None):
    selected = set(paths)
    # File identity is a read-side optimization. An in-place edit can preserve
    # both timestamps on some filesystems, so it cannot authorize a write.
    for record in pending_uploads(store, summaries=True, recheck=True, resolutions=resolutions):
        if record["kind"] == "unreadable" or not record["paths"] or selected.intersection(record["paths"]):
            raise ApiError("API_UPLOAD_PENDING", "有待核对的原操作，请先核对，不能重新上传：" + record["operationId"])
