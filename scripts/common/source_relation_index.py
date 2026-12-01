"""Read bounded source fragments for the browser's optional relation lookup."""

from contextlib import closing
import json
import re

from common.operation_control import checkpoint


PAGE_ID = re.compile(r"PG-[A-Za-z0-9-]{1,96}")
PROCEDURE_ID = re.compile(r"PR-[A-Za-z0-9-]{1,96}")
SCOPE_ID = re.compile(r"[A-Za-z0-9_-]{1,128}")
ALIAS = re.compile(r"[A-Za-z_$][A-Za-z0-9_.$]{0,255}")
FUN_ID = re.compile(r"[A-Za-z_$][A-Za-z0-9_$]{0,127}")
MAX_FRAGMENTS = 192
MAX_BYTES = 768 * 1024


def _require(target, key, pattern):
    value = target.get(key)
    if not isinstance(value, str) or not pattern.fullmatch(value):
        raise ValueError(f"调用关系缺少有效的 {key}")
    return value


def _connection(workspace):
    if workspace["sourceMode"] == "api":
        from providers.api import index

        return closing(index._connection(workspace))
    from common import legacy_source

    return legacy_source.index_connection(workspace, action="source-relations")


def query(workspace, request):
    if not isinstance(request, dict) or not isinstance(request.get("target"), dict):
        raise ValueError("调用关系需要精确目标")
    direction, target = request.get("direction"), request["target"]
    kind = target.get("kind")
    if kind == "page":
        source_id = _require(target, "pageId", PAGE_ID)
        scope_column, scope_value = "system_id", _require(target, "systemId", SCOPE_ID)
        token, fun_id = source_id, ""
    elif kind == "procedure":
        source_id = _require(target, "procedureId", PROCEDURE_ID)
        scope_column, scope_value = "data_source_id", _require(target, "dataSourceId", SCOPE_ID)
        token, fun_id = _require(target, "alias", ALIAS), _require(target, "funId", FUN_ID)
    else:
        raise ValueError("仅支持服务组件和过程函数调用关系")
    if direction not in ("up", "down"):
        raise ValueError("无效的调用关系方向")
    api = workspace["sourceMode"] == "api"
    version = "coalesce(json_extract(s.metadata_json, '$.versionMac'), '')" if api else "coalesce(s.version_mac, '')"
    scope_id = workspace["workspaceKey"] if api else workspace["scopeId"]
    parameters = [scope_id]
    conditions = [
        "s.scope_id=?", "s.status='OK'", "s.source_table IN ('page','procedure')",
        "(f.fragment_type IS NULL OR f.fragment_type <> 'fields')",
    ]
    with _connection(workspace) as conn:
        if direction == "down":
            conditions.extend(["s.source_table=?", "s.source_id=?", "s.fun_id=?", f"s.{scope_column}=?"])
            parameters.extend([kind, source_id, fun_id, scope_value])
        else:
            tokens = [token] if kind == "page" else [token, fun_id]
            for term in tokens:
                conditions.append("instr(b.content, ?) > 0")
                parameters.append(term)
            if len(token) >= 3 and token.isascii() and conn.execute(
                "SELECT 1 FROM sqlite_master WHERE name='source_body_fts'"
            ).fetchone():
                trigrams = dict.fromkeys(token[i:i + 3] for i in range(len(token) - 2))
                conditions.append("b.body_id IN (SELECT rowid FROM source_body_fts WHERE source_body_fts MATCH ?)")
                parameters.append(" AND ".join(f'"{term}"' for term in trigrams))
        rows = conn.execute(
            f"""SELECT s.source_table, s.source_id, s.system_id, s.data_source_id,
                       s.source_alias_id, s.fun_id, s.source_name, {version} AS version,
                       b.json_pointer, b.content, b.indexed_chars, b.total_chars, f.label
                FROM source_body_content b JOIN gusen_source_record s ON s.record_id=b.source_record_id
                LEFT JOIN gusen_source_fragment f ON f.source_record_id=b.source_record_id
                    AND f.json_pointer=b.json_pointer
                WHERE {' AND '.join(conditions)}
                ORDER BY b.body_id LIMIT ?""",
            (*parameters, MAX_FRAGMENTS + 1),
        )
        documents = {}
        remaining = MAX_BYTES
        truncated = False
        for position, row in enumerate(rows):
            checkpoint()
            if position == MAX_FRAGMENTS:
                truncated = True
                break
            content = row["content"]
            size = len(content.encode("utf-8"))
            if size > remaining or row["indexed_chars"] < row["total_chars"]:
                truncated = True
                continue
            row_kind = row["source_table"]
            shape = {"kind": row_kind, "alias": row["source_alias_id"], "version": str(row["version"]),
                     "name": row["source_name"] or "", "dataSourceId": row["data_source_id"] or ""}
            if row_kind == "procedure":
                shape.update(procedureId=row["source_id"], funId=row["fun_id"])
                key = (row_kind, shape["dataSourceId"], shape["procedureId"], shape["funId"])
            else:
                shape.update(systemId=row["system_id"] or "", pageId=row["source_id"])
                key = (row_kind, shape["systemId"], shape["pageId"])
            # Different layers can share an identity in a legacy index. Keep
            # their source revisions separate for the browser to compare.
            document = documents.setdefault((*key, shape["version"]), {"node": shape, "fragments": []})
            document["fragments"].append({"path": row["json_pointer"], "label": row["label"] or "", "text": content})
            remaining -= size
    return {"ok": True, "documents": list(documents.values()), "truncated": truncated}
