"""Single API checkout, private common ancestor, guarded writes and durable receipts."""

from __future__ import annotations
from contextlib import closing, contextmanager
import difflib
import hashlib
import json
import os
from pathlib import Path, PurePosixPath
import sqlite3
import stat
import sys
import uuid
from common.persistence import atomic_bytes, atomic_text, file_lock
from common.source_merge import merge_text as merge
from . import baseline, page_source, publication
from .client import ApiError
from .content import source_name
from .workspace import in_scope, settings, active_scope
from .editor_state import assert_writable
from .page_source import BATCH_EXPORT, ORIGIN
from .progress import emit as emit_progress


def digest(content):
    return hashlib.sha256(content.encode("utf-8")).hexdigest()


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
            count = 0
            for path, raw in rows:
                kind, separator, tail = path.partition("/")
                if separator and kind == "systems":
                    count += tail.partition("/")[0] in scope["systemIds"]
                elif separator and kind == "datasources":
                    count += tail.partition("/")[0] in scope["dataSourceIds"]
                elif scope["includeProjectFiles"]:
                    count += json.loads(raw).get("sourceType") in {"skill", "public", "config"}
            return count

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

    def read(self, path):
        item = self._record(path)
        content, source_hash = self._read_source(path)
        return {
            "path": path,
            "sourcePath": path,
            "name": source_name(item["metadata"]),
            "content": content,
            "sourceHash": source_hash,
            "metadata": item["metadata"],
            "readonly": item["readonly"],
            "baseHash": digest(item["baseContent"]),
        }

    def _read_source(self, path):
        target = self._path(path)
        if not target.is_file():
            raise ApiError("API_SOURCE_MISSING", "本地源码文件已不存在")
        raw = target.read_bytes()
        try:
            content = raw.decode("utf-8")
        except UnicodeDecodeError as error:
            raise ApiError("API_SOURCE_ENCODING", "API源码必须保留UTF-8编码") from error
        return content, hashlib.sha256(raw).hexdigest()

    def index_inputs(self):
        """Read the active source metadata once, closing SQLite before reading files."""
        self._verify_binding()
        scope = active_scope(self.workspace)
        with closing(sqlite3.connect(self.path)) as conn:
            rows = conn.execute("SELECT path,metadata,readonly FROM source ORDER BY path").fetchall()
        for path, raw_meta, readonly in rows:
            meta = json.loads(raw_meta)
            if not meta.get("remoteDeleted") and in_scope(self.workspace, path, meta, scope=scope):
                _content, source_hash = self._read_source(path)
                yield path, json.dumps(meta, ensure_ascii=False), bool(readonly), source_hash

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
                            emit_progress(f"状态扫描文件信息不一致 · {self.workspace['workspaceKey']} · {json.dumps(path, ensure_ascii=False)} · 路径已消失")
                            raise ApiError("API_SOURCE_STALE", "状态扫描期间源码已变化，请重试") from error
                        # Windows path stats can report creation time as ctime while fstat reports change time.
                        # Compare ctime only within the same API, while still detecting path replacement.
                        checks = ((marker, observed), (opened, closed), (marker[:4], opened[:4]))
                        if any(before != after for before, after in checks):
                            fields = ("st_dev", "st_ino", "st_size", "st_mtime_ns", "st_ctime_ns")
                            changed = [field for i, field in enumerate(fields)
                                       if any(i < len(before) and before[i] != after[i] for before, after in checks)]
                            emit_progress(
                                f"状态扫描文件信息不一致 · {self.workspace['workspaceKey']} · "
                                f"{json.dumps(path, ensure_ascii=False)} · 字段 {', '.join(changed)} · "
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
                if state == "MODIFIED" and active and not readonly and page_source.has_editable_baseline(meta):
                    if body is None:
                        body, observed_hash = self._read_source(path)
                        if current_hash != observed_hash:
                            raise ApiError("API_SOURCE_STALE", "状态扫描期间源码已变化，请重试")
                    original = self.baseline(path)
                    if digest(original) != base_hash:
                        raise ApiError("API_SOURCE_STALE", "状态扫描期间源码基线已变化，请重试")
                    if page_source.checkout_matches(original, body, meta["pageId"]):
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

    def conflict(self, path):
        item = self.read(path)
        try:
            record = json.loads(self._conflict_path(path).read_text(encoding="utf-8"))
        except FileNotFoundError as error:
            raise ApiError(
                "API_CONFLICT_NOT_FOUND", "此源码没有待解决的API冲突"
            ) from error
        return {**record, "local": item["content"], "sourceHash": item["sourceHash"]}

    def resolve_conflict(
        self, path, choice, expected_hash, content=None, *, expected_remote_hash=None, editor_token=None
    ):
        with file_lock(self.directory / "source.lock"):
            self.recover_publication()
            record = self.conflict(path)
            current = self.read(path)
            assert_writable(self.workspace, [path], editor_token)
            if record["metadata"].get("pageSource") == BATCH_EXPORT:
                raise ApiError("API_PAGE_NATIVE_BASE_REQUIRED", "请先更新这个 PAGE，取得原生模型后再处理冲突")
            if (current["readonly"] or record.get("readonly")) and choice != "remote":
                raise ApiError("API_SOURCE_READONLY", "继承内容只能明确恢复远端原文")
            if current["sourceHash"] != expected_hash:
                raise ApiError("API_SOURCE_STALE", "冲突选择后本地源码变化")
            if expected_remote_hash is not None and record["remoteHash"] != expected_remote_hash:
                raise ApiError("API_SOURCE_STALE", "冲突选择后平台源码变化，请重新比较")
            if choice == "local":
                candidate = current["content"]
            elif choice == "remote":
                candidate = record["remote"]
            elif choice == "manual" and isinstance(content, str):
                candidate = content
            else:
                raise ApiError("API_INPUT_INVALID", "冲突选择必须是local/remote/manual")
            from .content import validate_candidate

            if choice == "remote" or (current["metadata"].get("pageSource") == BATCH_EXPORT and record["metadata"].get("pageSource") == ORIGIN):
                validate_candidate(path, record["metadata"], record["remote"], candidate)
            else:
                validate_candidate(path, current["metadata"], self.baseline(path), candidate)
            readonly = record.get("readonly", current["readonly"])
            operation = {
                "operationId": uuid.uuid4().hex,
                "kind": "resolve-conflict",
                "path": path,
                "stage": "PREPARED",
                "beforeHash": expected_hash,
                "afterHash": digest(candidate),
            }
            atomic_text(
                self.directory / "operations" / operation["operationId"] / "before.txt",
                current["content"],
            )
            self._receipt(operation)
            if current["readonly"]:
                self._path(path).chmod(0o600)
            atomic_bytes(self._path(path), candidate.encode())
            if readonly:
                self._path(path).chmod(0o400)
            with closing(sqlite3.connect(self.path)) as conn:
                conn.execute(
                    "UPDATE source SET content=?,metadata=?,readonly=? WHERE path=?",
                    (
                        record["remote"] if baseline.version(conn) == baseline.LEGACY else baseline.encode(record["remote"]),
                        json.dumps(record["metadata"], ensure_ascii=False),
                        int(readonly),
                        path,
                    ),
                )
                conn.commit()
            self._conflict_path(path).unlink()
            operation["stage"] = "LOCAL_WRITE_VERIFIED"
            self._receipt(operation)
            return {
                **self.read(path),
                "operationId": operation["operationId"],
                "uploadState": "NOT_PERFORMED",
            }

    def _receipt(self, record):
        atomic_text(
            self.directory / "operations" / record["operationId"] / "record.json",
            json.dumps(record, ensure_ascii=False, indent=2) + "\n",
        )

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
        if type(limit) is not int or not 1 <= limit <= 100:
            raise ApiError("API_INPUT_INVALID", "历史条数必须在1至100之间")
        root = self.directory / "operations"
        if not root.is_dir():
            return []
        files = sorted(
            root.glob("*/record.json"), key=lambda p: p.stat().st_mtime_ns, reverse=True
        )
        return [self._read_operation(path) for path in files[:limit]]

    def operation(self, identifier):
        if not isinstance(identifier, str) or not identifier.isalnum():
            raise ApiError("API_INPUT_INVALID", "操作编号无效")
        return self._read_operation(self.directory / "operations" / identifier / "record.json")

    @staticmethod
    def _read_operation(path):
        record = json.loads(path.read_text(encoding="utf-8"))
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
                authoritative_source_types=None, skip_unchanged=False):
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
                    if processed % progress_interval == 0:
                        emit_progress(f"本地源码更新 · 已处理 {processed}/{file_count} 个文件")
                    target = self._path(item.path)
                    meta = {
                        **item.metadata,
                        "sourceType": item.kind,
                        "remoteHash": digest(item.content),
                    }
                    if not in_scope(self.workspace, item.path, meta):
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
                    elif (not item.readonly and page_source.has_editable_baseline(previous_meta)
                          and page_source.has_editable_baseline(meta)):
                        candidate = page_source.merge_checkout(ancestor, local, item.content, item.path, meta)
                    else:
                        candidate = merge(ancestor, local, item.content)
                    unknown_ancestor = previous_meta.get("untrackedConflict")
                    if (
                        candidate is None
                        or unknown_ancestor
                        and local != item.content
                        or (item.readonly or page_representation_changed)
                        and row
                        and local not in (None, row[0], item.content)
                    ):
                        atomic_text(
                            self._conflict_path(item.path),
                            json.dumps(
                                {
                                    "path": item.path,
                                    "base": ancestor,
                                    "remote": item.content,
                                    "metadata": meta,
                                    "remoteHash": digest(item.content),
                                    "readonly": item.readonly,
                                },
                                ensure_ascii=False,
                            )
                            + "\n",
                        )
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
                            atomic_bytes(target, candidate.encode())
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
                if files:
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
                        if path in incoming or not in_scope(self.workspace, path, meta):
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
