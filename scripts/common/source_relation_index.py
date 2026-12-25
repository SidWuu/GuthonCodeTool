"""Read bounded source fragments for the browser's relation lookup."""

from contextlib import closing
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
    elif kind in ("table", "view", "system-script", "bill-type"):
        raw_name = target.get("name") or target.get("sourceId") or target.get("tableName") or ""
        if not isinstance(raw_name, str) or not re.fullmatch(r"[A-Za-z0-9_.$:-]{1,128}", raw_name):
            raise ValueError(f"调用关系缺少有效的 {kind} 标识")
        source_id, token, fun_id = raw_name, raw_name, ""
        scope_column, scope_value = "", ""
    else:
        raise ValueError("仅支持服务组件、过程函数、表、视图、系统脚本和单据类型调用关系")
    if direction not in ("up", "down"):
        raise ValueError("无效的调用关系方向")
    api = workspace["sourceMode"] == "api"
    version = "coalesce(json_extract(s.metadata_json, '$.versionMac'), '')" if api else "coalesce(s.version_mac, '')"
    scope_id = workspace["workspaceKey"] if api else workspace["scopeId"]
    parameters = [scope_id]
    conditions = [
        "s.scope_id=?", "s.status='OK'", "s.source_table IN ('page','procedure','view','system-script','bill-type')",
        "(f.fragment_type IS NULL OR f.fragment_type <> 'fields')",
    ]
    product_columns = "NULL AS product, 0 AS product_indexed_chars, 0 AS product_total_chars"
    product_join = ""
    indexed_relations = []
    evidence_source = "body-scan"
    with _connection(workspace) as conn:
        has_invoke = bool(conn.execute("SELECT 1 FROM sqlite_master WHERE name='gusen_invoke_call'").fetchone())
        if has_invoke and direction == "up" and kind in ("page", "procedure"):
            if kind == "procedure":
                inv_rows = conn.execute(
                    """SELECT s.source_table, s.source_id, s.source_alias_id, s.fun_id, s.source_name,
                              s.system_id, s.data_source_id, c.json_path, c.line_no, c.invoke_type
                       FROM gusen_invoke_call c JOIN gusen_source_record s ON s.record_id=c.source_record_id
                       WHERE s.scope_id=? AND s.status='OK' AND c.target_alias_id=? AND c.target_fun_id=?
                       ORDER BY s.record_id, c.line_no LIMIT 200""",
                    (scope_id, token, fun_id),
                ).fetchall()
            else:
                inv_rows = conn.execute(
                    """SELECT s.source_table, s.source_id, s.source_alias_id, s.fun_id, s.source_name,
                              s.system_id, s.data_source_id, c.json_path, c.line_no, c.invoke_type
                       FROM gusen_invoke_call c JOIN gusen_source_record s ON s.record_id=c.source_record_id
                       WHERE s.scope_id=? AND s.status='OK' AND c.target_alias_id=?
                       ORDER BY s.record_id, c.line_no LIMIT 200""",
                    (scope_id, token),
                ).fetchall()
            for r in inv_rows:
                indexed_relations.append({
                    "sourceTable": r["source_table"],
                    "sourceId": r["source_id"],
                    "alias": r["source_alias_id"],
                    "funId": r["fun_id"],
                    "name": r["source_name"] or "",
                    "systemId": r["system_id"] or "",
                    "dataSourceId": r["data_source_id"] or "",
                    "pointer": r["json_path"] or "",
                    "line": r["line_no"],
                    "invokeType": r["invoke_type"],
                    "evidenceSource": "call-index",
                })
            if indexed_relations:
                evidence_source = "call-index+body-scan"
        if direction == "down":
            if kind in ("page", "procedure"):
                conditions.extend(["s.source_table=?", "s.source_id=?", "s.fun_id=?", f"s.{scope_column}=?"])
                parameters.extend([kind, source_id, fun_id, scope_value])
            else:
                conditions.extend(["s.source_table=?", "s.source_id=?"])
                parameters.extend([kind, source_id])
        else:
            tokens = [token] if kind == "page" else [token, fun_id]
            direct = ["instr(b.content, ?) > 0" for _ in tokens]
            direct_parameters = list(tokens)
            if len(token) >= 3 and token.isascii() and conn.execute(
                "SELECT 1 FROM sqlite_master WHERE name='source_body_fts'"
            ).fetchone():
                trigrams = dict.fromkeys(token[i:i + 3] for i in range(len(token) - 2))
                direct.insert(0, "b.body_id IN (SELECT rowid FROM source_body_fts WHERE source_body_fts MATCH ?)")
                direct_parameters.insert(0, " AND ".join(f'"{term}"' for term in trigrams))
            candidate = " AND ".join(direct)
            parameters.extend(direct_parameters)
            if api:
                # API GSS bodies index the two layers separately. A call can
                # bind its package in one layer and invoke it in the other.
                product_columns = "pb.content AS product, pb.indexed_chars AS product_indexed_chars, pb.total_chars AS product_total_chars"
                product_join = """LEFT JOIN gusen_source_record p ON b.json_pointer='' AND instr(b.content, 'inherit') > 0
                                  AND p.scope_id=s.scope_id AND p.source_table=s.source_table||'-inherit'
                                  AND p.source_id=s.source_id AND p.source_alias_id=s.source_alias_id
                                  AND p.fun_id=s.fun_id AND p.system_id=s.system_id
                                  AND p.data_source_id=s.data_source_id AND p.status='OK'
                                  LEFT JOIN source_body_content pb ON pb.source_record_id=p.record_id AND pb.json_pointer=''"""
                inherited = " AND ".join("(instr(b.content, ?) > 0 OR instr(pb.content, ?) > 0)" for _ in tokens)
                candidate = f"({candidate}) OR (pb.body_id IS NOT NULL AND {inherited})"
                parameters.extend(term for term in tokens for _ in range(2))
            conditions.append(f"({candidate})")
        rows = conn.execute(
            f"""SELECT s.source_table, s.source_id, s.system_id, s.data_source_id,
                       s.source_alias_id, s.fun_id, s.source_name, {version} AS version,
                       b.json_pointer, b.content, b.indexed_chars, b.total_chars, f.label, {product_columns}
                FROM source_body_content b JOIN gusen_source_record s ON s.record_id=b.source_record_id
                LEFT JOIN gusen_source_fragment f ON f.source_record_id=b.source_record_id
                    AND f.json_pointer=b.json_pointer
                {product_join}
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
            product = row["product"]
            size = len(content.encode("utf-8")) + (len(product.encode("utf-8")) if product is not None else 0)
            if (size > remaining or row["indexed_chars"] < row["total_chars"]
                    or (product is not None and row["product_indexed_chars"] < row["product_total_chars"])):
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
            fragment = {"path": row["json_pointer"], "label": row["label"] or "", "text": content}
            if product is not None:
                fragment["product"] = product
            document["fragments"].append(fragment)
            remaining -= size
    result = {"ok": True, "documents": list(documents.values()), "truncated": truncated}
    if indexed_relations or request.get("includeCoverage"):
        result["indexedRelations"] = indexed_relations
        result["evidenceSource"] = evidence_source
        result["coverage"] = {
            "targetKind": kind,
            "direction": direction,
            "indexedMatches": len(indexed_relations),
            "bodyDocuments": len(documents),
            "truncated": truncated,
        }
    return result
