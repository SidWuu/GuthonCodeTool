"""Single API checkout, private common ancestor, guarded writes and durable receipts."""

from __future__ import annotations
from contextlib import closing, contextmanager
import difflib
import hashlib
import heapq
import json
import os
from pathlib import Path, PurePosixPath
import sqlite3
import stat
import sys
import uuid
from common.persistence import atomic_bytes, atomic_text, file_lock
from common.source_merge import merge_text as merge
from . import baseline, publication
from .client import ApiError
from .content import BATCH_EXPORT, has_editable_baseline, source_name
from .workspace import in_scope, settings, active_scope
from .editor_state import assert_writable
from .progress import changed_bytes, emit as emit_progress, show_local_progress


def digest(content):
    return hashlib.sha256(content.encode("utf-8")).hexdigest()


def merge_incoming(path, base, local, remote, previous, metadata):
    if has_editable_baseline(previous) and has_editable_baseline(metadata):
        from .page_source import merge_checkout

        return merge_checkout(base, local, remote, path, metadata)
    return merge(base, local, remote)


class ApiStore:
    def __init__(self, workspace):
        self.workspace = workspace
        self.root = Path(workspace["providerSourceRoot"]).resolve()
        self.directory = workspace["contextDir"] / "api"
        self.path = self.directory / "baseline.db"
        self._verify_binding()

    def recover_publication(self):
        if self.path.is_file():
            with file_lock(self.directory / "source.lock"), closing(sqlite3.connect(self.path)) as conn:
                publication.recover(self, conn)

    @contextmanager
    def for_index(self):
        """Hold the checkout stable while preparing and publishing its index."""
        with file_lock(self.directory / "source.lock"):
            if self.path.is_file():
                with closing(sqlite3.connect(self.path)) as conn:
                    publication.recover(self, conn)
                    baseline.prepare(conn)
            yield self

    def _verify_binding(self, *, create=False):
        identity_path = self.directory / "identity.json"
        expected = {
            "workspaceKey": self.workspace["workspaceKey"],
            "serverUrl": settings(self.workspace)["serverUrl"],
        }
        if identity_path.is_file():
            if json.loads(identity_path.read_text(encoding="utf-8")) != expected:
                raise ApiError(
                    "API_PROJECT_IDENTITY_MISMATCH",
                    "checkout基线不属于当前平台地址，未继续读取或写入",
                )
        elif self.path.exists():
            raise ApiError(
                "API_PROJECT_IDENTITY_MISSING",
                "已有基线缺少平台身份记录，请使用明确迁移材料重新建立",
            )
        elif create:
            if not expected["serverUrl"]:
                raise ApiError("API_CONFIG_REQUIRED", "请先配置当前项目平台地址")
            atomic_text(identity_path, json.dumps(expected, ensure_ascii=False) + "\n")

    def _path(self, path):
        if (
            not isinstance(path, str)
            or "\\" in path
            or ":" in path
            or any(ord(c) < 32 for c in path)
            or any(p in {"", ".", ".."} for p in path.split("/"))
            or PurePosixPath(path).is_absolute()
        ):
            raise ApiError("API_SOURCE_PATH_INVALID", "无效的checkout相对路径")
        target = self.root / path
        if not target.resolve().is_relative_to(self.root):
            raise ApiError("API_SOURCE_PATH_INVALID", "checkout路径越界")
        return target

    def _rows(self):
        self._verify_binding()
        if not self.path.is_file():
            return []
        with closing(sqlite3.connect(self.path)) as conn:
            return [
                {
                    "path": p,
                    "baseContent": baseline.decode(text),
                    "metadata": json.loads(meta),
                    "readonly": bool(ro),
                }
                for p, text, meta, ro in conn.execute(
                    "SELECT path,content,metadata,readonly FROM source ORDER BY path"
                )
            ]

    def _record(self, path, *, require_scope=True):
        self._verify_binding()
        self._path(path)
        if not self.path.is_file():
            raise ApiError("API_SOURCE_NOT_FOUND", "源码不在API受管目录中：" + path)
        with closing(sqlite3.connect(self.path)) as conn:
            row = conn.execute(
                "SELECT path,content,metadata,readonly FROM source WHERE path=?",
                (path,),
            ).fetchone()
        if row is None:
            raise ApiError("API_SOURCE_NOT_FOUND", "源码不在API受管目录中：" + path)
        item = {
            "path": row[0],
            "baseContent": baseline.decode(row[1]),
            "metadata": json.loads(row[2]),
            "readonly": bool(row[3]),
        }
        if require_scope and not in_scope(self.workspace, path, item["metadata"]):
            raise ApiError(
                "API_SOURCE_OUT_OF_SCOPE", "对象不在当前子系统/共享数据源范围内"
            )
        return item

    def paths(self):
        """Authorized registered paths only; no checkout body reads."""
        self._verify_binding()
        if not self.path.is_file():
            return []
        with closing(sqlite3.connect(self.path)) as conn:
            rows = conn.execute(
                "SELECT path,metadata FROM source ORDER BY path"
            ).fetchall()
        scope = active_scope(self.workspace)
        result = []
        for path, raw in rows:
            meta = json.loads(raw)
            if not meta.get("remoteDeleted") and in_scope(self.workspace, path, meta, scope=scope):
                result.append(path)
        return result

    def registered_paths(self, paths):
        """Select exact registered paths in the current scope, including missing files."""
        if not isinstance(paths, list) or any(not isinstance(path, str) for path in paths):
            raise ApiError("API_INPUT_INVALID", "paths 必须是源码路径数组")
        valid = list(dict.fromkeys(path for path in paths if path and "\\" not in path
            and ":" not in path and not any(ord(c) < 32 or ord(c) == 127 for c in path)
            and all(part not in {"", ".", ".."} for part in path.split("/"))))
        if not valid or not self.path.is_file():
            return []
        self._verify_binding()
        scope = active_scope(self.workspace)
        found = set()
        with closing(sqlite3.connect(self.path)) as conn:
            for start in range(0, len(valid), 500):
                batch = valid[start:start + 500]
                placeholders = ",".join("?" for _ in batch)
                for path, raw in conn.execute(f"SELECT path,metadata FROM source WHERE path IN ({placeholders})", batch):
                    if in_scope(self.workspace, path, json.loads(raw), scope=scope):
                        try:
                            self._path(path)
                        except ApiError as error:
                            if error.code != "API_SOURCE_PATH_INVALID":
                                raise
                        else:
                            found.add(path)
        return [path for path in valid if path in found]

    def registered_count(self):
        """Count registered sources from metadata without opening checkout files."""
        self._verify_binding()
        if not self.path.is_file():
            return 0
        scope = active_scope(self.workspace)
        with closing(sqlite3.connect(self.path)) as conn:
            rows = conn.execute("""SELECT path, CASE
                WHEN substr(path,1,8)='systems/' OR substr(path,1,12)='datasources/'
                THEN NULL ELSE metadata END FROM source""")
            # Module parameter directories are selected by system, independently
            # of project files. Use the checkout scan's scope rules for both.
            return sum(in_scope(self.workspace, path, json.loads(raw) if raw is not None else {}, scope=scope)
                       for path, raw in rows)

    def related(self, kind, metadata, identity_keys):
        """Resolve an inherited companion from metadata without scanning source bodies."""
        self._verify_binding()
        if not self.path.is_file():
            return []
        with closing(sqlite3.connect(self.path)) as conn:
            rows = conn.execute("SELECT path,metadata,readonly FROM source").fetchall()
        result = []
        for path, raw, readonly in rows:
            candidate = json.loads(raw)
            if (
                candidate.get("sourceType") == kind
                and not candidate.get("remoteDeleted")
                and all(
                    candidate.get(key) == metadata.get(key) for key in identity_keys
                )
                and in_scope(self.workspace, path, candidate)
            ):
                result.append(
                    {"path": path, "metadata": candidate, "readonly": bool(readonly)}
                )
        return result

    def objects(self):
        result = []
        for item in self._rows():
            if (
                not item["metadata"].get("remoteDeleted")
                and in_scope(self.workspace, item["path"], item["metadata"])
                and self._path(item["path"]).is_file()
            ):
                current = self.read(item["path"])
                result.append({**current, "baseContent": item["baseContent"]})
        return result

    def read(self, path, *, include_base=False, for_upload=False):
        item = self._record(path)
        content, source_hash, _ = self._read_source(path)
        result = {
            "path": path,
            "sourcePath": path,
            "name": source_name(item["metadata"]),
            "content": content,
            "sourceHash": source_hash,
            "metadata": item["metadata"],
            "readonly": item["readonly"],
            "baseHash": digest(item["baseContent"]),
            **({"baseContent": item["baseContent"]} if include_base else {}),
        }
        if for_upload:
            from .upload_review import fingerprint
            result["reviewHash"] = fingerprint(self.workspace, result)
            if result["metadata"].get("sourceType") == "procedure":
                from .procedure_save import unversioned
                result["initialProcedure"] = unversioned(result["metadata"])
        return result

    def _read_source(self, path):
        target = self._path(path)
        if not target.is_file():
            raise ApiError("API_SOURCE_MISSING", "本地源码文件已不存在")
        raw = target.read_bytes()
        try:
            content = raw.decode("utf-8")
        except UnicodeDecodeError as error:
            raise ApiError("API_SOURCE_ENCODING", "API源码必须保留UTF-8编码") from error
        return content, hashlib.sha256(raw).hexdigest(), len(raw)

    def index_inputs(self, scope, *, paths=None, check_baseline=True):
        """Stream one locked generation, without reopening the baseline per file.

        A registered but missing file keeps its identity and diagnostic only.
        Deleted and unauthorized records are absent from this iterator.
        """
        self._verify_binding()
        if not self.path.is_file():
            return
        with closing(sqlite3.connect(self.path)) as conn:
            # A single pass over the baseline runs alongside the index writer.
            # Keep only a small read window instead of a second full page cache.
            conn.execute("PRAGMA cache_size=-256")
            column = "content" if check_baseline else "NULL"
            query = f"SELECT path,metadata,readonly,{column} FROM source"
            if paths is None:
                rows = conn.execute(query + " ORDER BY path")
            else:
                rows = (row for path in paths for row in conn.execute(query + " WHERE path=?", (path,)))
            for path, raw_meta, readonly, stored in rows:
                meta = json.loads(raw_meta)
                if meta.get("remoteDeleted") or not in_scope(self.workspace, path, meta, scope=scope):
                    continue
                if check_baseline:
                    baseline.decode(stored)
                try:
                    content, source_hash, size = self._read_source(path)
                except ApiError as error:
                    if error.code != "API_SOURCE_MISSING":
                        raise
                    content, source_hash, size = None, "", 0
                yield {"path": path, "metadata": meta, "readonly": bool(readonly),
                       "content": content, "sourceHash": source_hash, "sourceBytes": size}
                del content

    def status(self, *, use_cache=False):
        self._verify_binding()
        if not self.path.is_file():
            return []
        with closing(sqlite3.connect(self.path)) as conn:
            rows = conn.execute("SELECT path,metadata,readonly FROM source ORDER BY path").fetchall()
        scope = active_scope(self.workspace)
        # Cache only file fingerprints and hashes. Baseline metadata, scope and
        # conflicts remain authoritative and are read afresh on every scan.
        cache = None
        cached = {}
        if use_cache:
            self.directory.mkdir(parents=True, exist_ok=True)
            cache = sqlite3.connect(self.directory / "status-hashes.db", timeout=30)
            cache.execute("""CREATE TABLE IF NOT EXISTS hashes(
                path TEXT PRIMARY KEY, device TEXT, inode TEXT, size INTEGER,
                mtime_ns INTEGER, ctime_ns INTEGER, source_hash TEXT NOT NULL)""")
            cached = {row[0]: tuple(row[1:]) for row in cache.execute(
                "SELECT path,device,inode,size,mtime_ns,ctime_ns,source_hash FROM hashes")}
        directory_cache = {"": str(self.root)}
        root_path = str(self.root)

        def directory_for(parts):
            parent = ""
            for part in parts:
                relative = parent + "/" + part if parent else part
                if relative not in directory_cache:
                    previous = directory_cache[parent]
                    if previous is None:
                        directory_cache[relative] = None
                    else:
                        candidate = os.path.join(previous, part)
                        try:
                            info = os.lstat(candidate)
                        except (FileNotFoundError, NotADirectoryError):
                            directory_cache[relative] = None
                        else:
                            if stat.S_ISLNK(info.st_mode):
                                candidate = os.path.realpath(candidate)
                                if os.path.commonpath((root_path, candidate)) != root_path:
                                    raise ApiError("API_SOURCE_PATH_INVALID", "checkout路径越界")
                                if not os.path.isdir(candidate):
                                    candidate = None
                            elif not stat.S_ISDIR(info.st_mode):
                                candidate = None
                            directory_cache[relative] = candidate
                parent = relative
            return directory_cache[parent]

        def fingerprint(info):
            return (str(info.st_dev), str(info.st_ino), info.st_size, info.st_mtime_ns, info.st_ctime_ns)

        conflicts_dir = self.directory / "conflicts"
        try:
            with os.scandir(conflicts_dir) as entries:
                conflicts = {entry.name for entry in entries if entry.is_file()}
        except FileNotFoundError:
            conflicts = set()
        result = []
        updates = []
        try:
            for path, raw_meta, readonly in rows:
                meta = json.loads(raw_meta)
                if (not isinstance(path, str) or "\\" in path or ":" in path
                        or any(ord(c) < 32 for c in path)
                        or any(part in {"", ".", ".."} for part in path.split("/"))):
                    raise ApiError("API_SOURCE_PATH_INVALID", "无效的checkout相对路径")
                parts = path.split("/")
                parent = directory_for(parts[:-1])
                target = os.path.join(parent, parts[-1]) if parent is not None else None
                info = None
                if target is not None:
                    try:
                        info = os.lstat(target)
                        if stat.S_ISLNK(info.st_mode):
                            target = os.path.realpath(target)
                            if os.path.commonpath((root_path, target)) != root_path:
                                raise ApiError("API_SOURCE_PATH_INVALID", "checkout路径越界")
                            info = os.stat(target)
                    except (FileNotFoundError, NotADirectoryError):
                        info = None
                current_hash = body = None
                if info is not None and stat.S_ISREG(info.st_mode):
                    marker = fingerprint(info)
                    entry = cached.get(path)
                    if entry is not None and entry[:5] == marker:
                        current_hash = entry[5]
                    else:
                        try:
                            with open(target, "rb") as handle:
                                opened = fingerprint(os.fstat(handle.fileno()))
                                raw = handle.read()
                                closed = fingerprint(os.fstat(handle.fileno()))
                            observed = fingerprint(os.lstat(target))
                        except (FileNotFoundError, NotADirectoryError) as error:
                            emit_progress("状态扫描文件信息不一致 · 路径已消失")
                            raise ApiError("API_SOURCE_STALE", "状态扫描期间源码已变化，请重试") from error
                        # Windows path stats can report creation time as ctime while fstat reports change time.
                        # Compare ctime only within the same API, while still detecting path replacement.
                        checks = ((marker, observed), (opened, closed), (marker[:4], opened[:4]))
                        if any(before != after for before, after in checks):
                            fields = ("st_dev", "st_ino", "st_size", "st_mtime_ns", "st_ctime_ns")
                            changed = [field for i, field in enumerate(fields)
                                       if any(i < len(before) and before[i] != after[i] for before, after in checks)]
                            emit_progress(
                                f"状态扫描文件信息不一致 · 字段 {', '.join(changed)} · "
                                f"Python {sys.version.split()[0]}"
                            )
                            raise ApiError("API_SOURCE_STALE", "状态扫描期间源码已变化，请重试")
                        body = raw.decode("utf-8")
                        current_hash = hashlib.sha256(raw).hexdigest()
                        updates.append((path, *marker, current_hash))
                base_hash = meta.get("remoteHash") or digest(self.baseline(path))
                active = in_scope(self.workspace, path, meta, scope=scope)
                state = ("CONFLICT" if digest(path) + ".json" in conflicts else
                         "REMOTE_DELETED" if meta.get("remoteDeleted") else
                         "MISSING" if current_hash is None else
                         "CLEAN" if current_hash == base_hash else "MODIFIED")
                if state == "MODIFIED" and active and not readonly and has_editable_baseline(meta):
                    from .page_source import checkout_matches

                    if body is None:
                        body, observed_hash, _ = self._read_source(path)
                        if current_hash != observed_hash:
                            raise ApiError("API_SOURCE_STALE", "状态扫描期间源码已变化，请重试")
                    original = self.baseline(path)
                    if digest(original) != base_hash:
                        raise ApiError("API_SOURCE_STALE", "状态扫描期间源码基线已变化，请重试")
                    if checkout_matches(original, body, meta["pageId"]):
                        state = "CLEAN"
                result.append({"path": path, "metadata": meta, "readonly": bool(readonly),
                               "sourceType": meta["sourceType"], "state": state, "status": state,
                               "inScope": active, "sourceHash": current_hash, "baseHash": base_hash})
            if cache is not None:
                cache.executemany("INSERT OR REPLACE INTO hashes VALUES(?,?,?,?,?,?,?)", updates)
                cache.commit()
        finally:
            if cache is not None:
                cache.close()
        return result

    def baseline(self, path):
        return self._record(path)["baseContent"]

    def _conflict_path(self, path):
        return self.directory / "conflicts" / (digest(path) + ".json")

    def record_conflict(self, item, ancestor, metadata, *, review=None):
        record = {
            "path": item.path, "base": ancestor, "remote": item.content,
            "metadata": metadata, "remoteHash": digest(item.content), "readonly": item.readonly,
        }
        if review is not None:
            record["uploadReview"] = review
        atomic_text(self._conflict_path(item.path), json.dumps(record, ensure_ascii=False) + "\n")

    def conflict(self, path, *, include_candidate=True):
        from .conflict_review import inspect

        return inspect(self, path, include_candidate=include_candidate)

    def resolve_conflict(self, path, choice, expected_hash, content=None, *, expected_remote_hash=None,
                         editor_token=None, expected_review_hash=None, expected_candidate_hash=None,
                         expected_draft_hash=None):
        from .conflict_review import resolve

        return resolve(self, path, choice, expected_hash, content, expected_remote_hash=expected_remote_hash,
                       editor_token=editor_token, expected_review_hash=expected_review_hash,
                       expected_candidate_hash=expected_candidate_hash, expected_draft_hash=expected_draft_hash)

    def _receipt(self, record):
        from .upload_history import interrupted_summary

        # In-flight batches retain the exact recovery target. Keep the same
        # atomic JSON contract without re-indenting every preceding result.
        upload = record.get("kind") in {"upload", "module-upload"}
        if upload and record.get("stage") == "PREPARED":
            if record["kind"] == "upload":
                record = interrupted_summary(record)
            body = json.dumps(record, ensure_ascii=False, separators=(",", ":"))
        else:
            # Keep final receipts readable without repeating spaces at each depth.
            body = json.dumps(record, ensure_ascii=False, indent="\t" if upload else 2)
        atomic_text(self.directory / "operations" / record["operationId"] / "record.json", body + "\n")

        from .progress import receipt

        receipt(record)

    def prepare_write(self, path, content, expected_hash, *, editor_token=None):
        if not isinstance(content, str) or len(content.encode()) > 8 * 1024 * 1024:
            raise ApiError("API_INPUT_INVALID", "源码内容无效或超出编辑预算")
        current = self.read(path)
        assert_writable(self.workspace, [path], editor_token)
        if current["readonly"]:
            raise ApiError("API_SOURCE_READONLY", "继承/受管资料不可修改")
        if current["sourceHash"] != expected_hash:
            raise ApiError("API_SOURCE_STALE", "源码已变化，未应用旧编辑")
        from .content import validate_candidate
        validate_candidate(path, current["metadata"], self.baseline(path), content)
        return current

    def write(self, path, content, expected_hash, *, editor_token=None, operation_id=None):
        with file_lock(self.directory / "source.lock"):
            self.recover_publication()
            current = self.prepare_write(path, content, expected_hash, editor_token=editor_token)
            identifier = operation_id or uuid.uuid4().hex
            if not isinstance(identifier, str) or len(identifier) != 32 or any(char not in "0123456789abcdef" for char in identifier):
                raise ApiError("API_INPUT_INVALID", "本地写入操作编号无效")
            if (self.directory / "operations" / identifier / "record.json").exists():
                raise ApiError("API_OPERATION_EXISTS", "本地写入操作已存在，请核对原记录")
            operation = {
                "operationId": identifier,
                "kind": "local-write",
                "path": path,
                "beforeHash": expected_hash,
                "afterHash": digest(content),
                "stage": "PREPARED",
            }
            directory = self.directory / "operations" / operation["operationId"]
            atomic_text(directory / "before.txt", current["content"])
            atomic_text(directory / "after.txt", content)
            self._receipt(operation)
            if self.read(path)["sourceHash"] != expected_hash:
                raise ApiError("API_SOURCE_STALE", "发布前源码已变化")
            atomic_bytes(self._path(path), content.encode())
            operation["stage"] = "LOCAL_WRITE_VERIFIED"
            self._receipt(operation)
            return {**self.read(path), "operationId": operation["operationId"]}

    def revert(self, path, expected_hash, *, editor_token=None):
        return self.write(
            path, self.baseline(path), expected_hash, editor_token=editor_token
        )

    def diff(self, path):
        item = self.read(path)
        base = self.baseline(path)
        return {
            "path": path,
            "before": base,
            "after": item["content"],
            "sourceHash": item["sourceHash"],
            "baseHash": digest(base),
            "diff": "".join(
                difflib.unified_diff(
                    base.splitlines(keepends=True),
                    item["content"].splitlines(keepends=True),
                    fromfile="remote-baseline",
                    tofile="checkout",
                )
            ),
        }

    def history(self, limit=20):
        from .sync import operation_summary
        from .upload_history import pending_paths, receipts, unreadable

        if type(limit) is not int or not 1 <= limit <= 100:
            raise ApiError("API_INPUT_INVALID", "历史条数必须在1至100之间")
        recent = heapq.nsmallest(limit, receipts(self.directory / "operations"),
                                 key=lambda row: (-row[2].st_mtime_ns, row[0]))
        result = []
        for identifier, filename, _ in recent:
            if filename is None:
                result.append(unreadable(identifier))
                continue
            try:
                record = self._read_operation(Path(filename))
                pending_paths(record, identifier, self.workspace["workspaceKey"], directory=self.directory)
                result.append(operation_summary(self.workspace, record))
            except (ApiError, OSError, ValueError, KeyError, AttributeError, TypeError):
                result.append(unreadable(identifier))
        return result

    def operation(self, identifier):
        if not isinstance(identifier, str) or not identifier.replace("-", "").replace("_", "").isalnum():
            raise ApiError("API_INPUT_INVALID", "操作编号无效")
        path = self.directory / "operations" / identifier / "record.json"
        try:
            record = self._read_operation(path)
        except FileNotFoundError as error:
            from .upload_history import has_submission
            if not has_submission(path.parent):
                raise
            raise ApiError("API_OPERATION_INVALID", "原上传回执缺失，已保留提交快照，请人工核对，切勿重发") from error
        except (ValueError, AttributeError, TypeError) as error:
            raise ApiError("API_OPERATION_INVALID", "操作回执不完整，请人工核对，切勿重发") from error
        if record.get("operationId") != identifier:
            raise ApiError("API_OPERATION_INVALID", "操作编号与回执不一致，请人工核对，切勿重发")
        return record

    def _read_operation(self, path):
        record = json.loads(path.read_text(encoding="utf-8"))
        if record.get("kind") == "scope-apply" and record.get("stage") == "CLEANUP":
            from .scope_selection import interrupted_cleanup

            return interrupted_cleanup(self, path.parent, record)
        if record.get("kind") != "refresh" or record.get("stage") != "PREPARED":
            return record
        try:
            journal = path.with_name("publication.jsonl").open("rb")
        except FileNotFoundError:
            return record
        with journal:
            for line in journal:
                if not line.endswith(b"\n"):
                    # An active or interrupted writer may leave an incomplete final entry.
                    break
                event = json.loads(line)
                if "applied" in event:
                    record["applied"].append(event["applied"])
                    record["current"] = None
                elif "conflict" in event:
                    record["conflicts"].append(event["conflict"])
                else:
                    record["current"] = event["current"]
        return record

    def publish(self, files, *, scope=None, authoritative=False, uploaded_content=None,
                authoritative_source_types=None, skip_unchanged=False, locked_scope=None):
        self._verify_binding(create=True)
        self.directory.mkdir(parents=True, exist_ok=True)
        paths = [x.path for x in files]
        if len({p.casefold() for p in paths}) != len(paths):
            raise ApiError("API_IDENTITY_AMBIGUOUS", "源码映射到重复路径")
        assert_writable(self.workspace, paths)
        operation = {
            "operationId": uuid.uuid4().hex,
            "kind": "refresh",
            "stage": "PREPARED",
            "paths": paths,
            "applied": [],
            "conflicts": [],
        }
        self._receipt(operation)
        updated = []
        preserved = []
        deleted = []
        journal_path = self.directory / "operations" / operation["operationId"] / "publication.jsonl"
        file_count = len(files)
        report_progress = show_local_progress()
        progress_interval = max(100, (file_count + 99) // 100)
        with file_lock(self.directory / "source.lock"):
            with closing(sqlite3.connect(self.path)) as conn, journal_path.open("ab") as journal:
                publication.recover(self, conn)
                baseline.prepare(conn)

                def append_event(event, *, durable=True):
                    journal.write((json.dumps(event, ensure_ascii=False) + "\n").encode("utf-8"))
                    if durable:
                        journal.flush()
                        os.fsync(journal.fileno())

                for processed, item in enumerate(files):
                    if report_progress and processed % progress_interval == 0:
                        emit_progress(f"本地源码更新 · 已处理 {processed}/{file_count} 个文件")
                    target = self._path(item.path)
                    meta = {
                        **item.metadata,
                        "sourceType": item.kind,
                        "remoteHash": digest(item.content),
                    }
                    if not in_scope(self.workspace, item.path, meta, scope=locked_scope):
                        raise ApiError(
                            "API_SOURCE_OUT_OF_SCOPE", "远程响应含超出当前范围的对象"
                        )
                    row = conn.execute(
                        "SELECT content,metadata,readonly FROM source WHERE path=?", (item.path,)
                    ).fetchone()
                    if row is not None:
                        row = (baseline.decode(row[0]), row[1], row[2])
                    previous_meta = json.loads(row[1]) if row else {}
                    incoming_export = meta.get("pageSource") == BATCH_EXPORT
                    page_representation_changed = incoming_export != (previous_meta.get("pageSource") == BATCH_EXPORT)
                    local = (
                        target.read_bytes().decode("utf-8")
                        if target.is_file()
                        else None
                    )
                    # A verified upload has accepted the submitted text. Server
                    # normalization must merge against that text, preserving any
                    # local edits made while the request was in flight.
                    ancestor = (
                        uploaded_content[item.path]
                        if uploaded_content and item.path in uploaded_content
                        else row[0] if row else None
                    )
                    if local is None or local == item.content:
                        candidate = item.content
                    elif not row:
                        candidate = None
                    elif item.readonly:
                        candidate = merge(ancestor, local, item.content)
                    else:
                        candidate = merge_incoming(item.path, ancestor, local, item.content, previous_meta, meta)
                    unknown_ancestor = previous_meta.get("untrackedConflict")
                    if (
                        candidate is None
                        or unknown_ancestor
                        and local != item.content
                        or (item.readonly or page_representation_changed)
                        and row
                        and local not in (None, row[0], item.content)
                    ):
                        self.record_conflict(item, ancestor, meta)
                        if row is None:
                            conn.execute(
                                "INSERT INTO source VALUES(?,?,?,?)",
                                (
                                    item.path,
                                    baseline.encode(item.content),
                                    json.dumps(
                                        {**meta, "untrackedConflict": True},
                                        ensure_ascii=False,
                                    ),
                                    int(item.readonly),
                                ),
                            )
                            conn.commit()
                        conflict = {
                            "path": item.path,
                            "reason": "批量下载取得的是 PAGE 导出 XML，请更新指定页面以核对原生源码"
                            if incoming_export else "本地和远端冲突，保留本地及共同基线",
                        }
                        operation["conflicts"].append(conflict)
                        append_event({"conflict": conflict})
                        continue
                    current = (
                        target.read_bytes().decode("utf-8")
                        if target.is_file()
                        else None
                    )
                    if current != local:
                        raise ApiError("API_SOURCE_STALE", "更新发布前源码已变化")
                    encoded_meta = json.dumps(meta, ensure_ascii=False)
                    conflict_path = self._conflict_path(item.path)
                    if (skip_unchanged and local == item.content
                            and row == (item.content, encoded_meta, int(item.readonly))
                            and not conflict_path.is_file()):
                        assert_writable(self.workspace, [item.path])
                        preserved.append(item.path)
                        operation["applied"].append(item.path)
                        operation["current"] = None
                        append_event({"applied": item.path}, durable=False)
                        continue
                    before = (
                        self.directory
                        / "operations"
                        / operation["operationId"]
                        / (
                            "before-"
                            + hashlib.sha256(item.path.encode()).hexdigest()
                            + ".txt"
                        )
                    )
                    if local is not None and candidate != local:
                        atomic_text(before, local)
                    operation["current"] = {
                        "path": item.path,
                        "beforeHash": digest(local) if local is not None else None,
                        "afterHash": digest(candidate),
                        "remoteHash": digest(item.content),
                    }
                    append_event({"current": operation["current"]})
                    assert_writable(self.workspace, [item.path])
                    mode_changed = row is not None and bool(row[2]) != item.readonly
                    changes_checkout = candidate != local or mode_changed
                    clears_conflict = conflict_path.is_file()
                    transaction = publication.change(
                        self, conn, operation["operationId"], item.path, local, candidate,
                        clear_conflict=clears_conflict,
                    ) if changes_checkout or clears_conflict else conn
                    with transaction:
                        if candidate != local:
                            if target.exists() and (item.readonly or row and row[2]):
                                target.chmod(0o600)
                            content = candidate.encode()
                            atomic_bytes(target, content)
                            changed_bytes(len(content))
                            del content
                            if item.readonly:
                                target.chmod(0o400)
                            updated.append(item.path)
                        else:
                            if mode_changed:
                                mode = stat.S_IMODE(target.stat().st_mode)
                                target.chmod(0o400 if item.readonly else mode | stat.S_IWUSR)
                            preserved.append(item.path)
                        conn.execute(
                            "INSERT OR REPLACE INTO source VALUES(?,?,?,?)",
                            (item.path, baseline.encode(item.content), encoded_meta, int(item.readonly)),
                        )
                    operation["applied"].append(item.path)
                    operation["current"] = None
                    append_event({"applied": item.path})
                if report_progress and files:
                    emit_progress(f"本地源码更新 · 已处理 {file_count}/{file_count} 个文件")
                if authoritative:
                    incoming = set(paths)
                    prefixes = tuple(prefix + "/" for prefix in scope["prefixes"]) if scope and "prefixes" in scope else None
                    for path, text, rawmeta, ro in conn.execute(
                        "SELECT path,content,metadata,readonly FROM source"
                    ).fetchall():
                        if prefixes is not None and not path.startswith(prefixes):
                            continue
                        meta = json.loads(rawmeta)
                        if authoritative_source_types is not None and meta.get("sourceType") not in authoritative_source_types:
                            continue
                        if path in incoming or not in_scope(self.workspace, path, meta, scope=locked_scope):
                            continue
                        target = self._path(path)
                        local = (
                            target.read_bytes().decode("utf-8")
                            if target.is_file()
                            else None
                        )
                        assert_writable(self.workspace, [path])
                        if local is not None and local != baseline.decode(text):
                            meta["remoteDeleted"] = True
                            conn.execute(
                                "UPDATE source SET metadata=? WHERE path=?",
                                (json.dumps(meta, ensure_ascii=False), path),
                            )
                            conn.commit()
                            operation["conflicts"].append(
                                {
                                    "path": path,
                                    "reason": "远端已删除且本地有改动，未删除本地",
                                }
                            )
                            continue
                        if local is not None:
                            atomic_text(
                                self.directory
                                / "operations"
                                / operation["operationId"]
                                / (
                                    "deleted-"
                                    + hashlib.sha256(path.encode()).hexdigest()
                                    + ".txt"
                                ),
                                local,
                            )
                        transaction = publication.change(
                            self, conn, operation["operationId"], path, local, None
                        ) if local is not None else conn
                        with transaction:
                            if local is not None:
                                if os.name == "nt" and ro:
                                    target.chmod(0o600)
                                target.unlink()
                            conn.execute("DELETE FROM source WHERE path=?", (path,))
                        deleted.append(path)
        operation["stage"] = (
            "CONFLICT" if operation["conflicts"] else "LOCAL_REFRESH_VERIFIED"
        )
        self._receipt(operation)
        return {
            "updated": updated,
            "preserved": preserved,
            "deleted": deleted,
            "conflicts": operation["conflicts"],
            "complete": not operation["conflicts"],
            "operationId": operation["operationId"],
            "scope": scope,
            "uploadState": "NOT_PERFORMED",
        }
