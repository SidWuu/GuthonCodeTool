"""Local conflict review. Only confirmation advances a checkout and its common ancestor."""
from contextlib import closing
import hashlib
import json
import sqlite3
import stat
import uuid

from common.persistence import atomic_bytes, atomic_text, file_lock
from . import baseline, publication
from .change_bundle import IDENTITY
from .client import ApiError
from .content import validate_candidate
from .editor_state import assert_writable
from .page_source import BATCH_EXPORT, ORIGIN
from .store import digest, merge_incoming
from .upload_review import fingerprint


def _draft_path(store, path, review):
    directory = store.directory / "conflicts" / "drafts" / digest(path)
    if not directory.resolve().is_relative_to(store.directory.resolve()):
        raise ApiError("API_SOURCE_PATH_INVALID", "合并草稿目录越界")
    return directory / (review + ".txt")


def _draft(store, path, review):
    target = _draft_path(store, path, review)
    try:
        info = target.lstat()
    except FileNotFoundError:
        return None, None
    if not stat.S_ISREG(info.st_mode) or info.st_size > 8 * 1024 * 1024:
        raise ApiError("API_SOURCE_CHANGED", "合并草稿文件无效，请核对已有草稿")
    raw = target.read_bytes()
    try:
        return raw.decode("utf-8"), hashlib.sha256(raw).hexdigest()
    except UnicodeDecodeError as error:
        raise ApiError("API_SOURCE_CHANGED", "合并草稿内容损坏，请核对已有草稿") from error


def _validate_record(workspace, item, record):
    # An editable candidate is either re-derived from the approved inputs or
    # loaded from a separate draft. Never take it verbatim from the snapshot.
    if (not isinstance(record, dict) or record.get("path") != item["path"]
            or "base" not in record or record["base"] is not None and not isinstance(record["base"], str)
            or type(record.get("readonly", False)) is not bool or "candidate" in record
            or not isinstance(record.get("remote"), str) or digest(record["remote"]) != record.get("remoteHash")
            or not isinstance(record.get("metadata"), dict)):
        raise ApiError("API_SOURCE_CHANGED", "冲突记录与平台原文不一致，请重新同步")
    metadata = record["metadata"]
    if (any(str(metadata.get(key, "")) != str(item["metadata"].get(key, "")) for key in (*IDENTITY, "configId"))
            or metadata.get("remoteHash", record["remoteHash"]) != record["remoteHash"]):
        raise ApiError("API_IDENTITY_MISMATCH", "冲突记录与当前对象身份不一致，请重新同步")
    if "uploadReview" in record:
        review = record["uploadReview"]
        if (not isinstance(review, dict) or review.get("workspaceKey") != workspace["workspaceKey"]
                or not isinstance(record["base"], str) or review.get("baseHash") != digest(record["base"])
                or not isinstance(review.get("sourceHash"), str)
                or review.get("candidateHash") is not None and not isinstance(review["candidateHash"], str)):
            raise ApiError("API_SOURCE_CHANGED", "冲突记录与上传审阅的来源不一致，请重新同步")


def inspect(store, path, *, include_candidate=True):
    item = store.read(path)
    try:
        raw = store._conflict_path(path).read_bytes()
    except FileNotFoundError as error:
        raise ApiError("API_CONFLICT_NOT_FOUND", "此源码没有待解决的API冲突") from error
    try:
        record = json.loads(raw)
    except ValueError as error:
        raise ApiError("API_SOURCE_CHANGED", "冲突记录无法读取，请核对原文并重新同步") from error
    _validate_record(store.workspace, item, record)
    conflict_hash = hashlib.sha256(raw).hexdigest()
    review_hash = digest(fingerprint(store.workspace, item) + conflict_hash)
    draft, draft_hash = _draft(store, path, review_hash)
    review = record.get("uploadReview")
    if include_candidate:
        if draft is not None:
            record["candidate"] = draft
        elif (review and review.get("candidateHash") and review["sourceHash"] == item["sourceHash"]
                and review["baseHash"] == item["baseHash"]):
            candidate = merge_incoming(path, record["base"], item["content"], record["remote"],
                                       item["metadata"], record["metadata"])
            if candidate is None or digest(candidate) != review["candidateHash"]:
                raise ApiError("API_SOURCE_CHANGED", "自动合并候选已变化，请重新同步")
            record["candidate"] = candidate
    return {**record, "local": item["content"], "sourceHash": item["sourceHash"],
            "reviewHash": review_hash, "baseHash": item["baseHash"], "draftHash": draft_hash,
            "conflictHash": conflict_hash, "baseKnown": record["base"] is not None,
            "ancestorHash": digest(record["base"]) if record["base"] is not None else None}


def merge_page(store, path, offset, limit):
    if type(offset) is not int or offset < 0 or type(limit) is not int or not 1 <= limit <= 50000:
        raise ApiError("API_INPUT_INVALID", "合并审阅分页无效")
    record = inspect(store, path)
    fields = {"base": record["base"] or "", "local": record["local"], "remote": record["remote"],
              "candidate": record.get("candidate", record["local"])}
    lengths = {key: len(value) for key, value in fields.items()}
    end = offset + limit
    return {key: record[key] for key in ("path", "sourceHash", "remoteHash", "reviewHash", "baseHash",
                                        "baseKnown", "ancestorHash", "draftHash")} | {
        "lengths": lengths, "offset": offset, "nextOffset": end if end < max(lengths.values()) else None,
        **{key: value[offset:end] for key, value in fields.items()},
    }


def _check(store, path, record, editor_token):
    from common.workspace_registry import require_workspace_binding

    if store.workspace.get("workspaceBinding"):
        require_workspace_binding(store.workspace, store.workspace["workspaceBinding"])
    latest = inspect(store, path, include_candidate=False)
    if record["reviewHash"] != latest["reviewHash"] or record["draftHash"] != latest["draftHash"]:
        raise ApiError("API_SOURCE_STALE", "合并期间源码、基线、冲突或草稿已变化，请重新比较")
    assert_writable(store.workspace, [path], editor_token)


def resolve(store, path, choice, expected_hash, content=None, *, expected_remote_hash=None, editor_token=None,
            expected_review_hash=None, expected_candidate_hash=None, expected_draft_hash=None):
    with file_lock(store.directory / "source.lock"):
        store.recover_publication()
        record = inspect(store, path)
        current = store.read(path, include_base=True)
        assert_writable(store.workspace, [path], editor_token)
        if record["metadata"].get("pageSource") == BATCH_EXPORT:
            raise ApiError("API_PAGE_NATIVE_BASE_REQUIRED", "请先更新这个 PAGE，取得原生模型后再处理冲突")
        if (current["readonly"] or record.get("readonly")) and choice != "remote":
            raise ApiError("API_SOURCE_READONLY", "继承内容只能明确恢复远端原文")
        if current["sourceHash"] != expected_hash or record["sourceHash"] != expected_hash:
            raise ApiError("API_SOURCE_STALE", "冲突选择后本地源码变化")
        if expected_remote_hash is not None and record["remoteHash"] != expected_remote_hash:
            raise ApiError("API_SOURCE_STALE", "冲突选择后平台源码变化，请重新比较")
        if expected_review_hash is not None or choice in {"draft", "candidate"}:
            if (record["reviewHash"] != expected_review_hash or record["draftHash"] != expected_draft_hash
                    or record["remoteHash"] != expected_remote_hash or not expected_candidate_hash):
                raise ApiError("API_SOURCE_STALE", "冲突版本或已保存的草稿已变化，请重新比较")
        if choice == "local":
            candidate = current["content"]
        elif choice == "remote":
            candidate = record["remote"]
        elif choice == "candidate" and "candidate" in record:
            candidate = record["candidate"]
        elif choice in {"manual", "draft"} and isinstance(content, str):
            candidate = content
        else:
            raise ApiError("API_INPUT_INVALID", "请选择有效的本地、平台或合并候选内容")
        if expected_candidate_hash is not None and digest(candidate) != expected_candidate_hash:
            raise ApiError("API_SOURCE_STALE", "合并候选与确认的版本不一致，请重新核对")
        if choice == "draft":
            if current["metadata"].get("sourceType") == "module-parameter" or len(candidate.encode()) > 8 * 1024 * 1024:
                raise ApiError("API_INPUT_INVALID", "此文件不支持文本合并草稿或已超出编辑预算")
            _check(store, path, record, editor_token)
            target = _draft_path(store, path, record["reviewHash"])
            atomic_text(target, candidate)
            if publication.file_hash(target) != expected_candidate_hash:
                raise ApiError("API_SOURCE_STALE", "保存后的合并草稿已变化，请重新读取")
            return {"path": path, "reviewHash": record["reviewHash"], "draftHash": expected_candidate_hash,
                    "stage": "DRAFT_SAVED", "uploadState": "NOT_PERFORMED"}
        if choice == "remote" or (current["metadata"].get("pageSource") == BATCH_EXPORT
                                  and record["metadata"].get("pageSource") == ORIGIN):
            validate_candidate(path, record["metadata"], record["remote"], candidate)
        else:
            validate_candidate(path, current["metadata"], current["baseContent"], candidate)
        readonly = record.get("readonly", current["readonly"])
        identifier = uuid.uuid4().hex
        operation = {"operationId": identifier, "kind": "resolve-conflict", "path": path, "stage": "PREPARED",
                     "beforeHash": expected_hash, "afterHash": digest(candidate), "remoteHash": record["remoteHash"],
                     "reviewHash": record["reviewHash"], "uploadState": "NOT_PERFORMED"}
        backup = store.directory / "operations" / identifier / ("before-" + digest(path) + ".txt")
        atomic_text(backup, current["content"])
        store._receipt(operation)
        with closing(sqlite3.connect(store.path)) as conn:
            baseline.prepare(conn)
            _check(store, path, record, editor_token)
            with publication.change(store, conn, identifier, path, current["content"], candidate,
                                    clear_conflict=True, expected_conflict_hash=record["conflictHash"]):
                target = store._path(path)
                if candidate != current["content"]:
                    if current["readonly"]:
                        target.chmod(0o600)
                    atomic_bytes(target, candidate.encode())
                if readonly:
                    target.chmod(0o400)
                elif current["readonly"]:
                    target.chmod(stat.S_IMODE(target.stat().st_mode) | stat.S_IWUSR)
                if publication.file_hash(target) != operation["afterHash"]:
                    raise ApiError("API_SOURCE_STALE", "合并写入期间本地源码已变化，请核对原操作")
                changed = conn.execute(
                    "UPDATE source SET content=?,metadata=?,readonly=? WHERE path=?",
                    (baseline.encode(record["remote"]), json.dumps(record["metadata"], ensure_ascii=False),
                     int(readonly), path),
                )
                if changed.rowcount != 1:
                    raise ApiError("API_SOURCE_STALE", "合并基线已变化，请重新比较")
        operation["stage"] = "LOCAL_WRITE_VERIFIED"
        store._receipt(operation)
        if record["draftHash"] == operation["afterHash"]:
            target = _draft_path(store, path, record["reviewHash"])
            try:
                if publication.file_hash(target) == record["draftHash"]:
                    target.unlink(missing_ok=True)
            except OSError:
                operation["draftRetained"] = True
                store._receipt(operation)
        return {**store.read(path), **operation}
