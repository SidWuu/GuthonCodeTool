"""Bounded local catalog and caller queries for the legacy index."""
import json
import os
from pathlib import Path

from contextlib import nullcontext

from common import legacy_source as hub
from common import database_source_exports as exports
from common.page_comparison import baseline_pointer, same_database_page_value
from common.page_projection import comparable_script, extract_page_fields, extract_page_scripts, normalize_page_script_format
from common.source_format import decode_source

SOURCE_TYPES = ("page", "procedure", "system-script", "table", "view", "skill", "public")
DATABASE_TYPES = ("page", "procedure", *exports.TYPES)
RECORD_COLUMNS = "record_id, source_table, source_id, source_alias_id, fun_id, source_name, source_path, local_path, working_copy_id"
SOURCE_LANGUAGES = {"json": "json", "sql": "sql", "vm": "guthon-gss", "gss": "guthon-gss", "js": "javascript", "css": "css"}


def _source_metadata(target):
    path = target.with_name("meta.json")
    if path.is_file() and path.resolve() == path:
        try:
            value = json.loads(path.read_text(encoding="utf-8"))
            if isinstance(value, dict):
                return value
        except (OSError, ValueError):
            pass
    return {}


def database_workcopy_identity(workspace, row, target=None):
    if workspace["sourceMode"] != "database" or row["source_table"] not in {"page", "procedure"}:
        return {}
    target = target if target is not None else _indexed_file(workspace, row)
    root = workspace["readonlyDir"].resolve()
    if target is None or not target.is_relative_to(root):
        return {}
    return {"recordId": row["record_id"], "sourceId": row["source_id"],
            "sourcePath": target.relative_to(root).as_posix()}


def _record(workspace, row, scope_codes=None):
    target = _indexed_file(workspace, row)
    if not target:
        return None
    result = {"sourceType": row["source_table"], "sourceId": row["source_id"], "funId": row["fun_id"],
              "alias": row["source_alias_id"], "name": row["source_name"], "recordId": row["record_id"],
              "sourcePath": row["source_path"], "workingCopyId": row["working_copy_id"]}
    if workspace["sourceMode"] == "database":
        relative = target.relative_to(workspace["readonlyDir"].resolve()).as_posix()
        groups = _database_groups(relative.split("/")[:-2])
        result.update(sourcePath=relative, groups=groups)
        page = row["source_table"] == "page"
        needs_scope_code = scope_codes is not None and groups and groups[0] not in scope_codes
        metadata = _source_metadata(target) if page or needs_scope_code else {}
        if page:
            page_type = metadata.get("page_type")
            if page_type is None:
                # Existing mirrors predate the cached type.
                try:
                    from common.page_editor import MAX_PAGE_BYTES

                    with target.open("rb") as stream:
                        raw = stream.read(MAX_PAGE_BYTES + 1)
                    if len(raw) <= MAX_PAGE_BYTES:
                        page_type = _page_data(decode_source(raw)[0]).get("pageType")
                except (OSError, ValueError, RecursionError):
                    pass
            if type(page_type) in {str, int} and page_type != "":
                result["pageType"] = str(page_type)
        if scope_codes is not None and groups:
            group = groups[0]
            if needs_scope_code:
                scope_codes[group] = str(metadata.get("system_id" if page else "data_source_id") or "")
            result["scopeCode"] = scope_codes[group]
    return result


def _database_groups(directories):
    if len(directories) > 1 and directories[1] in {"page", "procedure"}:
        return [*directories[:1], *directories[2:]]
    return directories


def _checkout_catalog_branch(workspace, conn, source_type, groups, after, limit):
    root = workspace["readonlyDir"].resolve()
    folder = root.joinpath(*(groups[:1] + [source_type] + groups[1:])) if groups else root
    if not folder.is_dir() or folder.resolve() != folder:
        return {"folders": [], "items": [], "next": None}
    prefixes = [str(folder) + os.sep]
    index_root = hub.ROOT.resolve()
    if folder != index_root and folder.is_relative_to(index_root):
        prefixes.append(str(folder.relative_to(index_root)) + os.sep)
    matches = " OR ".join("substr(local_path,1,length(?))=?" for _ in prefixes)
    rows = conn.execute(
        f"""SELECT {RECORD_COLUMNS}, system_id, data_source_id FROM gusen_source_record
            WHERE scope_id=? AND provider='database' AND source_table=? AND record_id>?
            AND ({matches}) ORDER BY record_id""",
        (workspace["scopeId"], source_type, after, *(prefix for value in prefixes for prefix in (value, value))),
    )
    folders, items = {}, []
    filename = "raw.json" if source_type == "page" else "source.vm"
    next_record = None
    for row in rows:
        indexed = row["local_path"]
        prefix = next(value for value in prefixes if indexed.startswith(value))
        parts = indexed[len(prefix):].split(os.sep)
        if any(part in {"", ".", ".."} for part in parts):
            continue
        directories = parts[:-2] if parts[-1] == filename else parts[:-1]
        if not groups:
            if directories[1:2] != [source_type]:
                continue
            directories = _database_groups(directories)
        if directories:
            if not after:
                name = directories[0]
                if name not in folders:
                    child = folder / name if groups else root / name / source_type
                    code = row["system_id" if source_type == "page" else "data_source_id"]
                    folders[name] = ({"group": name, "scopeCode": code or ""}
                                     if child.is_dir() and child.resolve() == child else None)
            continue
        if next_record is None and (record := _record(workspace, row)):
            if len(items) == limit:
                next_record = items[-1]["recordId"]
            else:
                items.append(record)
    return {"folders": [value for value in folders.values() if value is not None],
            "items": items, "next": next_record}


def catalog(workspace, *, source_type="", after=0, limit=100, config=None, groups=None):
    database = workspace["sourceMode"] == "database"
    if source_type and source_type not in (DATABASE_TYPES if database else SOURCE_TYPES):
        raise ValueError("Unsupported source category")
    if type(after) is not int or after < 0:
        raise ValueError("Invalid catalog cursor")
    if type(limit) is not int or not 1 <= limit <= 500:
        raise ValueError("Catalog page size must be between 1 and 500")
    conditions = "scope_id=? AND provider=?"
    args = [workspace["scopeId"], workspace["sourceMode"]]
    with hub.index_connection(workspace, action="local-catalog") as conn:
        if groups is not None:
            if (not database or not workspace.get("databaseCheckout") or source_type not in {"page", "procedure"}
                    or not isinstance(groups, list) or any(
                        not isinstance(part, str) or not part or part in {".", ".."} or "/" in part or "\\" in part
                        or Path(part).anchor for part in groups)):
                raise ValueError("Invalid DATABASE catalog branch")
            return _checkout_catalog_branch(workspace, conn, source_type, groups, after, limit)
        indexed_exports = database and exports.available(conn)
        if not source_type:
            rows = conn.execute(
                f"SELECT DISTINCT source_table FROM gusen_source_record WHERE {conditions} ORDER BY source_table", args
            )
            categories = {row[0] for row in rows if row[0] in SOURCE_TYPES}
            if indexed_exports:
                categories.update(row[0] for row in conn.execute("SELECT DISTINCT source_type FROM database_source_export"))
            result = {"categories": [category for category in (DATABASE_TYPES if database else SOURCE_TYPES) if category in categories]}
            if database:
                result["exportIndexReady"] = indexed_exports
                result["branchCatalog"] = bool(workspace.get("databaseCheckout"))
                if config is not None:
                    from common.source_tree_order import local_navigation_groups

                    try:
                        scope = hub.resolve_system_scope(None, config, workspace["datasourceName"], workspace, allow_remote=False) or {}
                    except SystemExit:
                        # Navigation can still use explicit mappings when the local name cache is stale.
                        scope = {}
                    result["navigationGroups"] = local_navigation_groups(workspace,
                        scope.get("system_name_by_id", {}), scope.get("system_name_by_data_source_id", {}))
            return result
        if database and source_type in exports.TYPES:
            rows = conn.execute(
                f"SELECT {exports.OBJECT_COLUMNS} FROM database_source_export WHERE source_type=? ORDER BY folder, source_name, export_key LIMIT ? OFFSET ?",
                (source_type, limit + 1, after),
            ).fetchall() if indexed_exports else []
            return {"items": [exports.payload(row) for row in rows[:limit]], "next": after + limit if len(rows) > limit else None}
        rows = conn.execute(
            f"""SELECT {RECORD_COLUMNS}
                FROM gusen_source_record WHERE {conditions} AND source_table=? AND record_id>?
                ORDER BY record_id LIMIT ?""",
            [*args, source_type, after, limit + 1],
        ).fetchall()
    scope_codes={}
    items = [item for row in rows[:limit] if (item := _record(workspace, row,scope_codes))]
    return {"items": items, "next": rows[limit-1]["record_id"] if len(rows) > limit else None}


def locate(workspace, *, source_type, source_id="", alias="", fun_id=""):
    if source_type not in {"page", "procedure"}:
        raise ValueError("Only exact page and procedure targets can be located")
    conditions = ["scope_id=?", "provider=?", "source_table=?"]
    args = [workspace["scopeId"], workspace["sourceMode"], source_type]
    if source_type == "page" and source_id:
        conditions.append("source_id=?")
        args.append(source_id)
    elif source_type == "procedure" and alias and fun_id:
        conditions.extend(["source_alias_id=?", "fun_id=?"])
        args.extend([alias, fun_id])
    else:
        raise ValueError("Source identity is incomplete")
    with hub.index_connection(workspace, action="locate-local-source") as conn:
        rows = conn.execute(
            f"SELECT {RECORD_COLUMNS} FROM gusen_source_record WHERE "
            + " AND ".join(conditions) + " ORDER BY record_id LIMIT 51", args
        ).fetchall()
    if len(rows) > 50:
        raise SystemExit("Too many exact matches; narrow the source scope")
    return {"items": [item for row in rows if (item := _record(workspace, row))]}


def local_changes(workspace, *, include_records=False):
    """Report canonical DATABASE Workcopy changes independently of Git and projections."""
    from common.database_source_publish import same_workcopy_source, workcopy_baseline
    from common.database_workcopy_edit import _bytes, _digest

    readonly = workspace["readonlyDir"].resolve()
    workcopy = workspace["workcopyDir"].resolve()
    if not workcopy.is_dir() or not workspace["indexPath"].is_file():
        return {"items": []}
    items = []
    # Other IDE windows and CLI status reads must not scan a half-published checkout.
    lock = hub.file_lock(workspace["contextDir"] / ".source-write.lock") if workspace.get("databaseCheckout") else nullcontext()
    with lock, hub.index_connection(workspace, action="workcopy-changes") as conn:
        if workspace.get("databaseCheckout"):
            from common.source_store import require_recovered_checkout
            require_recovered_checkout(conn, workspace)
        rows = conn.execute("""SELECT * FROM gusen_source_record
            WHERE scope_id=? AND provider='database' AND source_table IN ('page','procedure') AND local_path<>''""",
                            (workspace["scopeId"],))
        for row in rows:
            filename = "raw.json" if row["source_table"] == "page" else "source.vm"
            source = hub.ROOT / row["local_path"] / filename
            if not source.is_relative_to(readonly):
                continue
            relative = source.relative_to(readonly).as_posix()
            target = workcopy / relative
            if not target.is_file() or target.resolve() != target or source.resolve() != source or not source.is_file():
                continue
            if workspace.get("databaseCheckout"):
                from common.database_checkout import read

                baseline = read(workspace, row)
                current = target.read_bytes()
                outside = row["status"] == "OUT_OF_SCOPE"
                if not outside and baseline is not None and same_workcopy_source(row, baseline.content, current):
                    continue
                item = _record(workspace, row) if include_records else {
                    "sourceType": row["source_table"], "sourcePath": relative,
                }
                if item:
                    trusted = baseline is not None and baseline.version == (row["version_mac"] or "")
                    item.update(trustedBaseline=trusted, needsMerge=not outside and trusted and baseline.ancestor is not None,
                                needsReview=not outside and not trusted)
                    if outside:
                        item["outOfScope"] = True
                    if include_records:
                        item["sourceHash"] = _digest(current)
                    items.append(item)
                continue
            try:
                latest, current = _bytes(source), _bytes(target)
            except FileNotFoundError:
                continue
            except ValueError:
                latest = current = None
            base = None
            trusted = False
            candidate_hash = None
            if current is not None:
                if same_workcopy_source(row, latest, current):
                    continue
                candidate_hash = _digest(current)
                revision, base = workcopy_baseline(workspace, row, relative, candidate_hash, match_candidate=False)
                trusted = revision is not None and revision["candidateHash"] == candidate_hash
                if base is not None and same_workcopy_source(row, current, base):
                    continue
            needs_merge = base is not None and not same_workcopy_source(row, latest, base)
            item = _record(workspace, row) if include_records else {"sourceType": row["source_table"], "sourcePath": relative}
            if not item:
                continue
            if include_records or needs_merge or base is None:
                item.update(trustedBaseline=trusted, needsMerge=needs_merge, needsReview=base is None)
            if include_records and candidate_hash is not None:
                item["sourceHash"] = candidate_hash
            items.append(item)
    return {"items": items}


def _indexed_file(workspace, row):
    paths = [entry["path"].resolve() for entry in workspace["sourceRoots"]
             if entry["role"] != "workcopy"]
    if not row["local_path"]:
        return None
    target = (hub.ROOT / row["local_path"]).resolve()
    if target.is_dir() and workspace["sourceMode"] == "database":
        target = (target / ("raw.json" if row["source_table"] == "page" else "source.vm")).resolve()
    if target.is_file() and any(
        target.is_relative_to(root) and ".svn" not in target.relative_to(root).parts
        for root in paths
    ):
        return target
    return None


def _page_data(text):
    data = json.loads(text)
    data = json.loads(data) if isinstance(data, str) else data
    if not isinstance(data, dict):
        raise ValueError("PAGE 根节点必须为对象")
    return data


def _page_fragments(data):
    fragments = {field.json_pointer: (field.display_name,
                 {"js": "javascript", "sql": "sql"}.get(field.script_type, "guthon-gss"),
                 field.effective_value, any(segment["layer"] == "product" for segment in field.origin_segments))
                 for field in extract_page_scripts(data)}
    for field in extract_page_fields(data, include_buttons=True):
        fragments[field["json_pointer"]] = (field["label"], "json", field["content"], False)
    return fragments


def source_file(workspace, record_id, *, source_id, source_path, export_key):
    with hub.index_connection(workspace, action="locate-local-source-file") as conn:
        if export_key and workspace["sourceMode"] == "database":
            row, target = exports.indexed_file(conn, workspace, export_key)
            relative = row["local_path"]
        else:
            row = conn.execute(
                f"SELECT {RECORD_COLUMNS} FROM gusen_source_record WHERE scope_id=? AND provider=? AND record_id=?",
                (workspace["scopeId"], workspace["sourceMode"], record_id),
            ).fetchone()
            target = _indexed_file(workspace, row) if row and row["source_table"] in SOURCE_TYPES else None
            if not target:
                raise SystemExit("所选源码已移除或超出当前工作区")
            relative = (target.relative_to(workspace["readonlyDir"]).as_posix()
                        if workspace["sourceMode"] == "database" else row["source_path"])
        if row["source_id"] != source_id or relative != source_path:
            raise SystemExit("源码身份已变化，请刷新源码树")
        return {"absolutePath": str(target), "sourcePath": relative}


def _read_workcopy_projection(conn, workspace, record_id, source_id, pointer, export_key, workcopy_path, limit):
    from providers.database.direct_edit import inspect_file

    if workspace["sourceMode"] != "database":
        raise ValueError("工作副本预览需要 DATABASE 工作区")
    if export_key:
        hit = conn.execute("""SELECT w.content, w.source_hash, e.source_type
            FROM database_direct_edit_export_body w JOIN database_source_export e ON e.export_key=w.export_key
            WHERE e.source_type='system-script' AND e.local_path=w.relative_path
              AND w.export_key=? AND w.relative_path=?""", (export_key, workcopy_path)).fetchone()
    else:
        hit = conn.execute("""SELECT w.content, w.source_hash, s.source_table AS source_type
            FROM database_direct_edit_body w JOIN gusen_source_record s
              ON s.local_path=w.local_path AND s.source_id=w.source_id AND s.fun_id=w.fun_id
            WHERE s.scope_id=? AND s.project_id=? AND s.provider='database' AND s.source_table='page' AND s.status='OK'
              AND s.record_id=? AND s.source_id=? AND w.json_pointer=? AND w.relative_path=?""",
            (workspace["scopeId"], workspace["projectId"], record_id, source_id, pointer, workcopy_path)).fetchone()
    target = workspace["workcopyDir"].resolve() / workcopy_path
    if hit is None or inspect_file(workspace, target, refresh=False)["sourceHash"] != hit["source_hash"]:
        raise ValueError("工作副本投影已变化，请重新搜索")
    content = hit["content"]
    return {"content": content[:limit], "truncated": len(content) > limit, "sourceType": hit["source_type"],
            "language": SOURCE_LANGUAGES.get(Path(workcopy_path).suffix[1:], "plaintext")}


def read(workspace, record_id, *, limit=24000, pointer="", fragments=False, export_key="", source_id="", workcopy_path=""):
    with hub.index_connection(workspace, action="read-indexed-source") as conn:
        if workcopy_path:
            return _read_workcopy_projection(conn, workspace, record_id, source_id, pointer, export_key, workcopy_path, limit)
        if export_key and workspace["sourceMode"] == "database":
            result = exports.read(conn, workspace, export_key)
            return {**result, "truncated": len(result["content"]) > limit, "content": result["content"][:limit]}
        if type(record_id) is not int or record_id <= 0:
            raise ValueError("Invalid source record identity")
        row = conn.execute(
            """SELECT * FROM gusen_source_record
               WHERE scope_id=? AND provider=? AND record_id=?""",
            (workspace["scopeId"], workspace["sourceMode"], record_id),
        ).fetchone()
        target = _indexed_file(workspace, row) if row and row["source_table"] in SOURCE_TYPES else None
        if not target or source_id and row["source_id"] != source_id:
            raise SystemExit("Indexed source is outside this workspace or unavailable")
        baseline = target
        if (pointer or fragments) and row["source_table"] == "page" and workspace["sourceMode"] == "database":
            workcopy = workspace["workcopyDir"].resolve() / target.relative_to(workspace["readonlyDir"].resolve())
            if workcopy.is_file() and workcopy.resolve() == workcopy:
                target = workcopy
        with target.open("rb") as source:
            raw = source.read(2 * 1024 * 1024 + 1)
        if len(raw) > 2 * 1024 * 1024:
            raise SystemExit("Source exceeds the local read limit")
        content = decode_source(raw)[0]
    source_type = row["source_table"]
    language = SOURCE_LANGUAGES.get(target.suffix[1:], "plaintext")
    if (pointer or fragments) and source_type == "page" and workspace["sourceMode"] == "database":
        try:
            data = _page_data(content)
        except ValueError as error:
            if fragments:
                return {"fragments": [], "diagnostic": f"PAGE 无法解析：{error}"}
            raise SystemExit(f"PAGE 无法解析：{error}") from error
        scripts = _page_fragments(data)
        if fragments:
            modified = set()
            diagnostic = ""
            checkout = workspace.get("databaseCheckout")
            if checkout or baseline != target:
                try:
                    if checkout:
                        from common.database_checkout import require

                        original = require(workspace, row).content
                    else:
                        with baseline.open("rb") as source:
                            original = source.read(2 * 1024 * 1024 + 1)
                    if len(original) > 2 * 1024 * 1024:
                        raise ValueError("超过本地源码预览上限")
                    if raw != original:
                        base_data = _page_data(decode_source(original)[0])
                        original_scripts = _page_fragments(base_data)
                        for key, value in scripts.items():
                            prior = original_scripts.get(baseline_pointer(base_data, data, key))
                            if prior is not None and prior[1] == value[1]:
                                if value[1] == "json":
                                    left, right = (normalize_page_script_format(json.loads(side[2])) for side in (prior, value))
                                    equal = same_database_page_value(left, right)
                                else:
                                    equal = comparable_script(prior[2]) == comparable_script(value[2])
                                if equal:
                                    continue
                            modified.add(key)
                except (OSError, ValueError) as error:
                    diagnostic = f"无法读取 DATABASE 只读基线：{error}"
            return {"fragments": [{"pointer": key, "label": value[0], "language": value[1], "inherited": value[3]}
                                  for key, value in scripts.items()], "modifiedPointers": sorted(modified),
                    **({"diagnostic": diagnostic} if diagnostic else {})}
        if pointer not in scripts:
            raise SystemExit("PAGE 片段已变化或不属于当前对象")
        _label, language, content, _inherited = scripts[pointer]
    result = {"content": content[:limit], "truncated": len(content) > limit, "sourceType": source_type, "language": language}
    result.update(database_workcopy_identity(workspace, row, baseline))
    if source_type == "procedure" and workspace["sourceMode"] == "database":
        from common.procedure_signature import procedure_signature

        result["procedureSignature"] = procedure_signature(content, {"funId": row["fun_id"]})
        status = _source_metadata(target).get("source_inheritance")
        if isinstance(status, str):
            result["inheritanceStatus"] = status
    return result


def search(workspace, keyword, *, limit=80, offset=0, source_type=""):
    if not isinstance(keyword, str) or not 1 <= len(keyword.strip()) <= 256:
        raise ValueError("请输入 1–256 字符的源码关键词")
    if source_type and source_type not in DATABASE_TYPES:
        raise ValueError("Unsupported source category")
    if not isinstance(offset, int) or offset < 0:
        raise ValueError("offset 必须为非负整数")
    keyword = keyword.strip()
    fetch_limit = min(limit + offset + 1, 2000)
    items = []
    visited = set()
    generation = ""
    excerpt = """CASE WHEN position>0 THEN substr(body,max(1,position-36),length(:keyword)+111) END AS excerpt,
                 CASE WHEN position>0 THEN position-length(replace(substr(body,1,position-1),char(10),'')) END AS line"""
    with hub.index_connection(workspace, action="database-source-search") as conn:
        gen_row = conn.execute(
            "SELECT state_value FROM gusen_sync_state WHERE state_key IN ('generation', 'source_transaction_id') ORDER BY state_key LIMIT 1"
        ).fetchone()
        if gen_row and gen_row[0]:
            generation = str(gen_row[0])
        elif workspace.get("indexPath") and workspace["indexPath"].is_file():
            generation = str(workspace["indexPath"].stat().st_mtime_ns)
        columns = ", ".join(f"s.{column.strip()}" for column in RECORD_COLUMNS.split(","))
        params = {"scope": workspace["scopeId"], "keyword": keyword, "limit": fetch_limit, "source_type": source_type}
        rows = conn.execute(f"""SELECT {columns}, NULL AS pointer, NULL AS excerpt, NULL AS line
            FROM gusen_source_record s WHERE s.scope_id=:scope AND s.provider='database'
            AND (:source_type='' OR s.source_table=:source_type)
            AND instr(lower(s.source_id || ' ' || s.source_alias_id || ' ' || s.fun_id || ' ' || coalesce(s.source_name,'')),lower(:keyword))>0
            ORDER BY s.record_id LIMIT :limit""", params).fetchall()
        bodies = conn.execute(f"""WITH hits AS (
            SELECT {columns}, b.json_pointer AS pointer, b.content AS body,
                   instr(lower(b.content),lower(:keyword)) AS position
            FROM source_body_content b JOIN gusen_source_record s ON s.record_id=b.source_record_id
            WHERE s.scope_id=:scope AND s.provider='database' AND s.status='OK' AND position>0
            AND (:source_type='' OR s.source_table=:source_type)
            ORDER BY b.body_id LIMIT :limit)
            SELECT {RECORD_COLUMNS}, pointer, {excerpt} FROM hits""", params).fetchall() if conn.execute(
            "SELECT 1 FROM sqlite_master WHERE name='source_body_content'").fetchone() else []
        workcopies = conn.execute(f"""WITH hits AS (
            SELECT {columns}, w.json_pointer AS pointer, w.relative_path AS workcopy_path,
                   w.content AS body, w.source_hash AS workcopy_hash,
                   instr(lower(w.content),lower(:keyword)) AS position
            FROM database_direct_edit_body w JOIN gusen_source_record s
              ON s.local_path=w.local_path AND s.source_id=w.source_id AND s.fun_id=w.fun_id
            WHERE s.scope_id=:scope AND s.project_id=:project AND s.provider='database'
              AND s.source_table IN ('page','procedure') AND s.status='OK' AND position>0
              AND (:source_type='' OR s.source_table=:source_type)
            ORDER BY s.record_id LIMIT :limit)
            SELECT {RECORD_COLUMNS}, pointer, workcopy_path, workcopy_hash, {excerpt} FROM hits""",
            {**params, "project": workspace["projectId"]}).fetchall() if conn.execute(
            "SELECT 1 FROM sqlite_master WHERE name='database_direct_edit_body'").fetchone() and not workspace.get("databaseCheckout") else []
        derived = conn.execute(f"""WITH hits AS (
            SELECT {exports.OBJECT_COLUMNS}, body, instr(lower(body),lower(:keyword)) AS position
            FROM database_source_export WHERE (:source_type='' OR source_type=:source_type)
            AND (position>0 OR instr(lower(source_id || ' ' || source_name || ' ' || folder),lower(:keyword))>0)
            ORDER BY folder,source_name,export_key LIMIT :limit)
            SELECT {exports.OBJECT_COLUMNS}, {excerpt} FROM hits""", params).fetchall() if exports.available(conn) else []
        export_columns = ", ".join(f"e.{column.strip()}" for column in exports.OBJECT_COLUMNS.split(","))
        export_workcopies = conn.execute(f"""WITH hits AS (
            SELECT {export_columns}, '' AS pointer, w.relative_path AS workcopy_path,
                   w.source_hash AS workcopy_hash, w.content AS body,
                   instr(lower(w.content),lower(:keyword)) AS position
            FROM database_direct_edit_export_body w JOIN database_source_export e
              ON e.export_key=w.export_key AND e.local_path=w.relative_path
            WHERE e.source_type='system-script' AND position>0
              AND (:source_type='' OR e.source_type=:source_type)
            ORDER BY e.export_key LIMIT :limit)
            SELECT {exports.OBJECT_COLUMNS}, pointer, workcopy_path, workcopy_hash, {excerpt} FROM hits""",
            params).fetchall() if exports.available(conn) and conn.execute(
            "SELECT 1 FROM sqlite_master WHERE name='database_direct_edit_export_body'").fetchone() else []
        results = [(row, True) for row in workcopies]
        results.extend((row, True) for row in export_workcopies)
        results.extend((row, False) for row in (*bodies, *rows, *derived))
        for row, workcopy in results:
            item = exports.payload(row) if "export_key" in row.keys() else _record(workspace, row)
            if not item:
                continue
            if workcopy:
                from providers.database.direct_edit import inspect_file

                target = workspace["workcopyDir"] / row["workcopy_path"]
                try:
                    if inspect_file(workspace, target, refresh=False)["sourceHash"] != row["workcopy_hash"]:
                        continue
                except (OSError, ValueError):
                    continue
            item["pointer"] = row["pointer"] or "" if "pointer" in row.keys() else ""
            identity = (item.get("recordId"), item.get("exportKey"), item["pointer"], workcopy)
            if identity in visited:
                continue
            visited.add(identity)
            if workcopy:
                item["sourceLayer"] = "workcopy"
                item["workcopyPath"] = row["workcopy_path"]
            item["excerpt"] = row["excerpt"]
            if not item["pointer"].endswith(("/fields", "/buttons")):
                item["line"] = row["line"]
            items.append(item)
    page_items = items[offset:offset + limit]
    has_more = len(items) > offset + limit
    return {
        "items": page_items,
        "truncated": has_more,
        "offset": offset,
        "nextOffset": (offset + len(page_items)) if has_more else None,
        "indexGeneration": generation,
    }


def callers(workspace, alias, fun_id, *, locations=False, page_id=""):
    if locations and (page_id or alias and fun_id):
        if page_id:
            condition = "c.target_alias_id IN (?,?) AND c.invoke_type IN ('vm_open','vm_open_dialog','gutil_request')"
            parameters = (page_id, alias or page_id)
        else:
            condition = "c.target_alias_id=? AND c.target_fun_id=?"
            parameters = (alias, fun_id)
        with hub.index_connection(workspace, action="callers") as conn:
            columns = ", ".join(f"s.{column.strip()}" for column in RECORD_COLUMNS.split(","))
            rows = conn.execute(f"""SELECT {columns}, c.json_path, c.line_no
                FROM gusen_invoke_call c JOIN gusen_source_record s ON c.source_record_id=s.record_id
                WHERE s.scope_id=? AND s.provider=? AND {condition}
                ORDER BY s.record_id, c.line_no, c.id LIMIT 101""",
                                (workspace["scopeId"], workspace["sourceMode"], *parameters)).fetchall()
            return {"callers": [{**item, "pointer": row["json_path"], "line": row["line_no"]}
                                for row in rows[:100] if (item := _record(workspace, row))],
                    "truncated": len(rows) > 100}
    if not isinstance(alias, str) or not alias.strip() or not isinstance(fun_id, str) or not fun_id.strip():
        raise ValueError("Explicit procedure alias and function ID required")
    with hub.index_connection(workspace, action="callers") as conn:
        return {"callers": [dict(row) for row in hub.query_incoming_callers(conn, workspace["scopeId"], alias, fun_id, 100)]}
