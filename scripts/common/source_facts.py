"""Compact, source-free facts derived from indexed Gushen objects."""

from __future__ import annotations

import hashlib
import json
import re
from pathlib import Path
from collections import Counter
from urllib.parse import quote

from common.inheritance import mask_noncode
from common.page_projection import (
    PAGE_FIELD_PARSER_VERSION, PAGE_FIELD_RELATION_PARSER_VERSION, PAGE_NODE_PARSER_VERSION,
    extract_page_field_entities, extract_page_field_relations, extract_page_nodes,
    extract_page_scripts, pointer_value,
)

PAGE_NODE_SCHEMA_VERSION = 1
PAGE_FIELD_SCHEMA_VERSION = 1
PAGE_FIELD_RELATION_SCHEMA_VERSION = 1


MAX_FACTS_PER_FRAGMENT = 2_000
MAX_EVIDENCE_CHARS = 240
MAX_DETAIL_CHARS = 2_048
WRITE_OPERATIONS = {"INSERT", "UPDATE", "DELETE", "MERGE", "BATCH_WRITE"}

SQL_ACCESS = re.compile(
    r"(?is)\b(?P<operation>insert\s+into|update|delete\s+from|merge\s+into|from|join)"
    r"\s+(?P<table>[`\"\[]?[A-Za-z_][A-Za-z0-9_.$]*[`\"\]]?)"
)
API_ACCESS = re.compile(
    r"(?i)\b(?P<operation>batchUpdate|batchInsert|selectOne|insert|update|delete|count|select)"
    r"\s*\(\s*['\"](?P<table>[A-Za-z_][A-Za-z0-9_.$]*)['\"]"
)
API_VARIABLE_ACCESS = re.compile(
    r"(?i)\b(?P<operation>batchUpdate|batchInsert|selectOne|insert|update|delete|count|select)"
    r"\s*\(\s*\$(?P<variable>[A-Za-z_][A-Za-z0-9_]*)"
)
STRING_BINDING = re.compile(
    r"(?:#set\s*\(\s*)?\$(?P<variable>[A-Za-z_][A-Za-z0-9_]*)\s*=\s*"
    r"['\"](?P<value>[A-Za-z_][A-Za-z0-9_.$]*)['\"]"
)
CONDITION = re.compile(r"(?i)(?:^|\s)(?:#?if)\s*\((?P<value>.+)")
ASSIGNMENT = re.compile(
    r"^\$?(?P<subject>[A-Za-z_][A-Za-z0-9_.$\[\]'-]*)"
    r"\s*(?<![=!<>])=(?!=)\s*(?P<value>.+?);?$"
)
ERROR_MARKER = re.compile(r"(?i)\b(?:throw|error|exception|fail(?:ed|ure)?)\b|失败|异常|错误")
RETURN_MARKER = re.compile(r"(?i)^\s*(?:#return|return)\b")
RELEVANT_PAGE_KEY = re.compile(
    r"(?i)(?:field|column|table|query|datasource|service|component|module|mapping|relation|bind|alias|code|id)$"
)
MAPPING_CONTAINER_KEY = re.compile(r"(?i)(?:mapping|relation|binding|bind|map)")


def setup_schema(conn) -> None:
    """Create additive fact tables without changing existing source identities."""

    conn.executescript(
        """
        -- 源码片段表：把 PAGE、过程函数和系统脚本拆成可定位片段，保存 JSON Pointer、语言和内容哈希。
        CREATE TABLE IF NOT EXISTS gusen_source_fragment (
            fragment_id INTEGER PRIMARY KEY,
            source_record_id INTEGER NOT NULL,
            fragment_type TEXT NOT NULL,
            json_pointer TEXT NOT NULL DEFAULT '',
            label TEXT NOT NULL DEFAULT '',
            language TEXT NOT NULL DEFAULT '',
            coordinate_kind TEXT NOT NULL DEFAULT 'fragment-line',
            line_count INTEGER NOT NULL DEFAULT 0,
            content_hash TEXT NOT NULL,
            origin_map_json TEXT NOT NULL DEFAULT '[]',
            UNIQUE(source_record_id, json_pointer, fragment_type)
        );
        -- PAGE 关系表：记录字段、组件、映射键等 PAGE 元素之间的结构关系与置信度。
        CREATE TABLE IF NOT EXISTS gusen_page_relation (
            relation_id INTEGER PRIMARY KEY,
            source_record_id INTEGER NOT NULL,
            source_fragment_id INTEGER,
            relation_type TEXT NOT NULL,
            source_key TEXT NOT NULL DEFAULT '',
            target_key TEXT NOT NULL DEFAULT '',
            json_pointer TEXT NOT NULL DEFAULT '',
            confidence TEXT NOT NULL DEFAULT 'MEDIUM'
        );
        -- PAGE 节点目录：只存语义定位和有界元数据，正文从授权源码按需读取。
        CREATE TABLE IF NOT EXISTS gusen_page_node (
            source_record_id INTEGER NOT NULL,
            json_pointer TEXT NOT NULL,
            node_type TEXT NOT NULL,
            label TEXT NOT NULL DEFAULT '',
            content_hash TEXT NOT NULL,
            semantic_node_id TEXT,
            identity_stability TEXT NOT NULL,
            event_scope TEXT,
            owner_type TEXT NOT NULL,
            owner_id TEXT,
            parser_version TEXT NOT NULL,
            PRIMARY KEY (source_record_id, json_pointer)
        );
        -- 只索引具有组件宿主的 UI 字段；无原生身份的数据源列保留在按需读取的字段集合中。
        CREATE TABLE IF NOT EXISTS gusen_page_field (
            source_record_id INTEGER NOT NULL,
            json_pointer TEXT NOT NULL,
            collection_pointer TEXT NOT NULL,
            ordinal INTEGER NOT NULL,
            region_type TEXT NOT NULL,
            component_type TEXT NOT NULL,
            field_id TEXT NOT NULL DEFAULT '',
            native_id TEXT NOT NULL DEFAULT '',
            native_guid TEXT NOT NULL DEFAULT '',
            table_id TEXT NOT NULL DEFAULT '',
            column_id TEXT NOT NULL DEFAULT '',
            label TEXT NOT NULL DEFAULT '',
            content_hash TEXT NOT NULL,
            semantic_field_id TEXT,
            identity_stability TEXT NOT NULL,
            parser_version TEXT NOT NULL,
            PRIMARY KEY (source_record_id, json_pointer)
        );
        -- 记录显式 selectBox 指向与未解析映射证据；不当作删除保护的完整闭包。
        CREATE TABLE IF NOT EXISTS gusen_page_field_relation (
            relation_id INTEGER PRIMARY KEY,
            source_record_id INTEGER NOT NULL,
            source_pointer TEXT NOT NULL,
            collection_pointer TEXT NOT NULL,
            source_field_id TEXT NOT NULL DEFAULT '',
            relation_type TEXT NOT NULL,
            target_field_id TEXT NOT NULL,
            target_pointer TEXT,
            resolution TEXT NOT NULL,
            confidence TEXT NOT NULL,
            evidence_pointer TEXT NOT NULL,
            parser_version TEXT NOT NULL,
            UNIQUE(source_record_id, evidence_pointer, relation_type)
        );
        -- 单据路由表：关联数据源、单据类型和业务表，支持按单据快速定位源码入口。
        CREATE TABLE IF NOT EXISTS gusen_bill_route (
            route_id INTEGER PRIMARY KEY,
            source_record_id INTEGER NOT NULL,
            data_source_id TEXT NOT NULL DEFAULT '',
            bill_type_code TEXT NOT NULL,
            bill_type_name TEXT NOT NULL DEFAULT '',
            table_name TEXT NOT NULL,
            primary_keys TEXT NOT NULL DEFAULT '',
            UNIQUE(source_record_id, data_source_id, bill_type_code, table_name)
        );
        -- 数据访问事实表：记录源码对业务表的读写操作、行号、作用域和有界证据。
        CREATE TABLE IF NOT EXISTS gusen_data_access (
            access_id INTEGER PRIMARY KEY,
            source_record_id INTEGER NOT NULL,
            source_fragment_id INTEGER NOT NULL,
            table_name TEXT NOT NULL,
            operation TEXT NOT NULL,
            key_fields TEXT NOT NULL DEFAULT '',
            line_no INTEGER NOT NULL DEFAULT 0,
            scope_path TEXT NOT NULL DEFAULT '',
            access_kind TEXT NOT NULL,
            confidence TEXT NOT NULL,
            evidence TEXT NOT NULL DEFAULT '',
            detail_text TEXT NOT NULL DEFAULT '',
            detail_hash TEXT NOT NULL DEFAULT '',
            detail_truncated INTEGER NOT NULL DEFAULT 0
        );
        -- 逻辑事实表：记录条件、赋值、返回和异常等结构化事实，支持有界检索与原因解释。
        CREATE TABLE IF NOT EXISTS gusen_logic_fact (
            fact_id INTEGER PRIMARY KEY,
            source_record_id INTEGER NOT NULL,
            source_fragment_id INTEGER NOT NULL,
            fact_kind TEXT NOT NULL,
            subject TEXT NOT NULL DEFAULT '',
            operator TEXT NOT NULL DEFAULT '',
            value_text TEXT NOT NULL DEFAULT '',
            scope_path TEXT NOT NULL DEFAULT '',
            parent_fact_id INTEGER,
            line_start INTEGER NOT NULL DEFAULT 0,
            line_end INTEGER NOT NULL DEFAULT 0,
            confidence TEXT NOT NULL DEFAULT 'MEDIUM',
            evidence TEXT NOT NULL DEFAULT '',
            detail_text TEXT NOT NULL DEFAULT '',
            detail_hash TEXT NOT NULL DEFAULT '',
            detail_truncated INTEGER NOT NULL DEFAULT 0
        );
        CREATE INDEX IF NOT EXISTS gusen_fragment_source_idx
            ON gusen_source_fragment(source_record_id, json_pointer);
        CREATE INDEX IF NOT EXISTS gusen_page_relation_source_idx
            ON gusen_page_relation(source_record_id, source_fragment_id, relation_type);
        CREATE INDEX IF NOT EXISTS gusen_page_node_type_idx
            ON gusen_page_node(source_record_id, node_type, json_pointer);
        CREATE INDEX IF NOT EXISTS gusen_page_node_identity_idx
            ON gusen_page_node(source_record_id, semantic_node_id);
        CREATE INDEX IF NOT EXISTS gusen_page_field_region_idx
            ON gusen_page_field(source_record_id, region_type, collection_pointer, ordinal);
        CREATE INDEX IF NOT EXISTS gusen_page_field_identity_idx
            ON gusen_page_field(source_record_id, semantic_field_id);
        CREATE INDEX IF NOT EXISTS gusen_page_field_native_idx
            ON gusen_page_field(source_record_id, field_id);
        CREATE INDEX IF NOT EXISTS gusen_page_field_relation_source_idx
            ON gusen_page_field_relation(source_record_id, source_pointer, relation_id);
        CREATE INDEX IF NOT EXISTS gusen_page_field_relation_target_idx
            ON gusen_page_field_relation(source_record_id, target_field_id, relation_id);
        CREATE INDEX IF NOT EXISTS gusen_bill_route_lookup_idx
            ON gusen_bill_route(data_source_id, bill_type_code, table_name);
        CREATE INDEX IF NOT EXISTS gusen_data_access_table_idx
            ON gusen_data_access(table_name, operation, source_fragment_id);
        CREATE INDEX IF NOT EXISTS gusen_data_access_source_idx
            ON gusen_data_access(source_fragment_id, table_name);
        CREATE INDEX IF NOT EXISTS gusen_logic_fact_source_idx
            ON gusen_logic_fact(source_fragment_id, fact_kind, line_start);
        CREATE INDEX IF NOT EXISTS gusen_data_access_record_idx ON gusen_data_access(source_record_id);
        CREATE INDEX IF NOT EXISTS gusen_logic_fact_record_idx ON gusen_logic_fact(source_record_id);
        CREATE INDEX IF NOT EXISTS gusen_bill_route_record_idx ON gusen_bill_route(source_record_id);
        CREATE INDEX IF NOT EXISTS gusen_logic_fact_scope_idx
            ON gusen_logic_fact(source_fragment_id, scope_path, line_start, line_end);
        """
    )
    for table in ("gusen_invoke_call", "gusen_dynamic_call"):
        columns = {row["name"] for row in conn.execute(f"PRAGMA table_info({table})")}
        if "source_fragment_id" not in columns:
            conn.execute(f"ALTER TABLE {table} ADD COLUMN source_fragment_id INTEGER")
    fragment_columns = {row["name"] for row in conn.execute("PRAGMA table_info(gusen_source_fragment)")}
    if "origin_map_json" not in fragment_columns:
        conn.execute("ALTER TABLE gusen_source_fragment ADD COLUMN origin_map_json TEXT NOT NULL DEFAULT '[]'")
    fts = conn.execute("SELECT 1 FROM sqlite_master WHERE name='gusen_fact_fts'").fetchone()
    if fts:
        conn.execute("DROP TABLE gusen_fact_fts")
    conn.execute(
        "CREATE INDEX IF NOT EXISTS gusen_page_relation_target_idx "
        "ON gusen_page_relation(target_key, relation_type, source_record_id)"
    )

    from common import source_text_search
    source_text_search.setup(conn)
    from common import page_field_search
    page_field_search.setup(conn)


def clear_source_details(conn, source_record_id: int) -> None:
    from common import source_text_search
    source_text_search.clear(conn, source_record_id)
    conn.execute("DELETE FROM gusen_page_field_relation WHERE source_record_id=?", (source_record_id,))
    conn.execute("DELETE FROM gusen_page_field WHERE source_record_id=?", (source_record_id,))
    conn.execute("DELETE FROM gusen_page_node WHERE source_record_id=?", (source_record_id,))
    conn.execute("DELETE FROM gusen_page_relation WHERE source_record_id=?", (source_record_id,))
    conn.execute("DELETE FROM gusen_bill_route WHERE source_record_id=?", (source_record_id,))
    conn.execute("DELETE FROM gusen_data_access WHERE source_record_id=?", (source_record_id,))
    conn.execute("DELETE FROM gusen_logic_fact WHERE source_record_id=?", (source_record_id,))
    conn.execute("DELETE FROM gusen_source_fragment WHERE source_record_id=?", (source_record_id,))


def clear_all_details(conn, *, preserve_external_bill_routes: bool = False) -> None:
    from common import source_text_search
    source_text_search.clear(conn)
    for table in (
        "gusen_page_field_relation",
        "gusen_page_field",
        "gusen_page_node",
        "gusen_page_relation",
        "gusen_data_access",
        "gusen_logic_fact",
        "gusen_source_fragment",
    ):
        conn.execute(f"DELETE FROM {table}")
    if preserve_external_bill_routes:
        conn.execute("DELETE FROM gusen_bill_route WHERE source_record_id<>0")
    else:
        conn.execute("DELETE FROM gusen_bill_route")


def _hash_text(value: str) -> str:
    return hashlib.sha256(value.encode("utf-8")).hexdigest()


def _bounded_text(value: object, limit: int) -> tuple[str, str, int]:
    text = str(value or "").strip()
    return text[:limit], _hash_text(text), int(len(text) > limit)


def _json_pointer(parts) -> str:
    if not parts:
        return ""
    return "/" + "/".join(str(part).replace("~", "~0").replace("/", "~1") for part in parts)


def _pointer_parts(pointer: str) -> list[str]:
    if not pointer:
        return []
    return [part.replace("~1", "/").replace("~0", "~") for part in pointer[1:].split("/")]


def _pointer_value(value, pointer: str):
    current = value
    for part in _pointer_parts(pointer):
        current = current[int(part)] if isinstance(current, list) else current[part]
    return current


def _fragment_type(script_type: str, pointer: str) -> str:
    normalized = str(script_type or "").lower()
    if normalized == "fields":
        return "page-fields"
    if normalized == "sql" or pointer.lower().endswith("sql") or normalized == "view_sql":
        return "query-sql"
    if "serviceevents" in pointer.lower() or normalized in {"vm", "gss"} and "event" in pointer.lower():
        return "service-event"
    if "pageevents" in pointer.lower() or normalized.endswith("script") and "event" in pointer.lower():
        return "page-event"
    return normalized or "source"


def _language(script_type: str, pointer: str) -> str:
    normalized = str(script_type or "").lower()
    if normalized == "fields":
        return "json"
    if normalized == "sql" or pointer.lower().endswith("sql") or normalized == "view_sql":
        return "sql"
    if normalized in {"js", "javascript"} or "pageevents" in pointer.lower():
        return "javascript"
    return "guthon-gss"


def _insert_fragment(conn, source_record_id: int, script: dict) -> int:
    content = str(script.get("content") or "")
    pointer = str(script.get("json_path") or "")
    fragment_type = _fragment_type(str(script.get("script_type") or ""), pointer)
    conn.execute(
        """
        INSERT OR REPLACE INTO gusen_source_fragment(
            fragment_id, source_record_id, fragment_type, json_pointer, label, language,
            coordinate_kind, line_count, content_hash, origin_map_json
        ) VALUES(
            (SELECT fragment_id FROM gusen_source_fragment
             WHERE source_record_id=? AND json_pointer=? AND fragment_type=?),
            ?,?,?,?,?,?,?,?,?
        )
        """,
        (
            source_record_id,
            pointer,
            fragment_type,
            source_record_id,
            fragment_type,
            pointer,
            str(script.get("label") or pointer or fragment_type),
            _language(str(script.get("script_type") or ""), pointer),
            "fragment-line",
            len(content.splitlines()),
            _hash_text(content),
            json.dumps(script.get("originMap") or [], ensure_ascii=False, separators=(",", ":")),
        ),
    )
    row = conn.execute(
        "SELECT fragment_id FROM gusen_source_fragment WHERE source_record_id=? AND json_pointer=? AND fragment_type=?",
        (source_record_id, pointer, fragment_type),
    ).fetchone()
    return int(row["fragment_id"])


def _condition_expression(raw: str, code: str, match) -> str:
    start = match.start("value")
    depth = 1
    for index in range(start, len(code)):
        if code[index] == "(":
            depth += 1
        elif code[index] == ")":
            depth -= 1
            if depth == 0:
                return raw[start:index].strip()
    return raw[start:].rstrip("{ ").strip()


def _logic_facts(content: str, label: str) -> list[dict]:
    lines = content.splitlines()
    facts = []
    stack: list[int | None] = []
    for line_no, (raw, masked) in enumerate(zip(lines, mask_noncode(content).splitlines()), 1):
        line = raw.strip()
        code = masked.strip()
        if not line:
            continue
        leading_closers = len(code) - len(code.lstrip("}"))
        for _ in range(leading_closers + int(code.startswith("#end"))):
            if stack:
                closed = stack.pop()
                if closed is not None:
                    facts[closed]["line_end"] = line_no
        scope = "/".join(str(facts[index]["line_start"]) for index in stack if index is not None)
        match = CONDITION.search(code)
        if match and len(facts) < MAX_FACTS_PER_FRAGMENT:
            index = len(facts)
            facts.append(
                {
                    "fact_kind": "CONDITION",
                    "subject": "if",
                    "operator": "EVALUATE",
                    "value_text": _condition_expression(line, code, match),
                    "scope_path": scope,
                    "parent_index": next((item for item in reversed(stack) if item is not None), None),
                    "line_start": line_no,
                    "line_end": line_no,
                    "confidence": "MEDIUM",
                    "detail": line,
                }
            )
            if "{" in code or code.startswith("#if"):
                stack.append(index)
                scope = "/".join(str(facts[item]["line_start"]) for item in stack if item is not None)
        condition_open = bool(match and ("{" in code or code.startswith("#if")))
        for _ in range(max(0, code.count("{") - int(condition_open))):
            stack.append(None)
        assignment_line = line
        if code.startswith("#set") and line.endswith(")"):
            assignment_line = line[line.find("(") + 1:-1].strip()
        assignment = ASSIGNMENT.match(assignment_line) if code else None
        if assignment and len(facts) < MAX_FACTS_PER_FRAGMENT:
            facts.append(
                {
                    "fact_kind": "ASSIGNMENT",
                    "subject": assignment.group("subject"),
                    "operator": "SET",
                    "value_text": assignment.group("value").strip(),
                    "scope_path": scope,
                    "parent_index": next((item for item in reversed(stack) if item is not None), None),
                    "line_start": line_no,
                    "line_end": line_no,
                    "confidence": "MEDIUM",
                    "detail": line,
                }
            )
        if ERROR_MARKER.search(line) and code and len(facts) < MAX_FACTS_PER_FRAGMENT:
            facts.append(
                {
                    "fact_kind": "ERROR",
                    "subject": "error",
                    "operator": "RAISE",
                    "value_text": line,
                    "scope_path": scope,
                    "parent_index": next((item for item in reversed(stack) if item is not None), None),
                    "line_start": line_no,
                    "line_end": line_no,
                    "confidence": "HIGH",
                    "detail": line,
                }
            )
        if RETURN_MARKER.search(code) and len(facts) < MAX_FACTS_PER_FRAGMENT:
            facts.append(
                {
                    "fact_kind": "RETURN",
                    "subject": "return",
                    "operator": "RETURN",
                    "value_text": line,
                    "scope_path": scope,
                    "parent_index": next((item for item in reversed(stack) if item is not None), None),
                    "line_start": line_no,
                    "line_end": line_no,
                    "confidence": "HIGH",
                    "detail": line,
                }
            )
        closing = code.count("}") - leading_closers
        for _ in range(max(0, closing)):
            if stack:
                closed = stack.pop()
                if closed is not None:
                    facts[closed]["line_end"] = line_no
    final_line = max(1, len(lines))
    for index in stack:
        if index is not None:
            facts[index]["line_end"] = final_line
    return facts


def _insert_logic_facts(conn, source_record_id: int, fragment_id: int, content: str, label: str) -> list[dict]:
    inserted = []
    ids: dict[int, int] = {}
    for ordinal, fact in enumerate(_logic_facts(content, label)):
        raw_detail = str(fact["detail"] or "").strip()
        detail, detail_hash, detail_truncated = _bounded_text(raw_detail, MAX_DETAIL_CHARS)
        evidence = detail[:MAX_EVIDENCE_CHARS]
        stored_detail = detail if len(raw_detail) > MAX_EVIDENCE_CHARS else ""
        parent_id = ids.get(fact["parent_index"])
        cursor = conn.execute(
            """
            INSERT INTO gusen_logic_fact(
                source_record_id, source_fragment_id, fact_kind, subject, operator, value_text,
                scope_path, parent_fact_id, line_start, line_end, confidence, evidence,
                detail_text, detail_hash, detail_truncated
            ) VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)
            """,
            (
                source_record_id,
                fragment_id,
                fact["fact_kind"],
                fact["subject"],
                fact["operator"],
                str(fact["value_text"])[:MAX_DETAIL_CHARS],
                fact["scope_path"],
                parent_id,
                fact["line_start"],
                fact["line_end"],
                fact["confidence"],
                evidence,
                stored_detail,
                detail_hash,
                detail_truncated,
            ),
        )
        fact_id = int(cursor.lastrowid)
        ids[ordinal] = fact_id
        inserted.append({**fact, "fact_id": fact_id})
    return inserted


def _scope_for_line(facts: list[dict], line_no: int) -> str:
    candidates = [
        fact
        for fact in facts
        if fact["fact_kind"] == "CONDITION" and fact["line_start"] <= line_no <= fact["line_end"]
    ]
    if not candidates:
        return ""
    selected = max(candidates, key=lambda fact: fact["line_start"])
    return "/".join(
        part for part in (selected["scope_path"], str(selected["line_start"])) if part
    )


def _operation(value: str) -> str:
    normalized = re.sub(r"\s+", "_", value.strip().upper())
    return {
        "INSERT_INTO": "INSERT",
        "DELETE_FROM": "DELETE",
        "MERGE_INTO": "MERGE",
        "FROM": "SELECT",
        "JOIN": "SELECT",
        "BATCHUPDATE": "BATCH_WRITE",
        "BATCHINSERT": "BATCH_WRITE",
        "SELECTONE": "SELECT",
        "COUNT": "SELECT",
        "SELECT": "SELECT",
    }.get(normalized, normalized)


def _data_accesses(content: str, facts: list[dict]) -> list[dict]:
    accesses = []
    seen = set()
    lines = content.splitlines()
    for pattern, access_kind, confidence in (
        (SQL_ACCESS, "DIRECT_SQL", "HIGH"),
        (API_ACCESS, "PLATFORM_API", "MEDIUM"),
    ):
        for match in pattern.finditer(content):
            table_name = match.group("table").strip("`\"[]")
            operation = _operation(match.group("operation"))
            line_no = content.count("\n", 0, match.start()) + 1
            identity = (table_name.upper(), operation, line_no)
            if identity in seen:
                continue
            seen.add(identity)
            line = lines[line_no - 1].strip() if lines else match.group(0)
            accesses.append(
                {
                    "table_name": table_name,
                    "operation": operation,
                    "line_no": line_no,
                    "scope_path": _scope_for_line(facts, line_no),
                    "access_kind": access_kind,
                    "confidence": confidence,
                    "detail": line,
                }
            )
    bindings = {}
    for line_no, line in enumerate(lines, 1):
        for binding in STRING_BINDING.finditer(line):
            bindings[binding.group("variable")] = binding.group("value")
        for match in API_VARIABLE_ACCESS.finditer(line):
            table_name = bindings.get(match.group("variable"))
            if not table_name:
                continue
            operation = _operation(match.group("operation"))
            identity = (table_name.upper(), operation, line_no)
            if identity in seen:
                continue
            seen.add(identity)
            accesses.append(
                {
                    "table_name": table_name,
                    "operation": operation,
                    "line_no": line_no,
                    "scope_path": _scope_for_line(facts, line_no),
                    "access_kind": "PLATFORM_API_BINDING",
                    "confidence": "MEDIUM",
                    "detail": line.strip(),
                }
            )
    return accesses


def compare_page_evidence(before: dict, after: dict, *, limit: int = 50) -> dict:
    """Compare two leased PAGE snapshots with the same extractors used by the index.

    The caller binds source path, working copy and before/candidate hashes. These
    source-backed facts are a bounded preview, not a complete dependency graph.
    """

    def collect(page: dict) -> tuple[Counter, Counter]:
        accesses = Counter()
        for script in extract_page_scripts(page):
            content = script.effective_value
            for access in _data_accesses(content, _logic_facts(content, script.display_name)):
                accesses[(script.json_pointer, access["table_name"].upper(),
                          access["operation"], access["access_kind"])] += 1
        relations = Counter(
            (relation.collection_pointer, relation.source_field_id,
             relation.relation_type, relation.target_field_id, relation.resolution)
            for relation in extract_page_field_relations(page)
        )
        return accesses, relations

    before_accesses, before_relations = collect(before)
    after_accesses, after_relations = collect(after)

    def changes(old: Counter, new: Counter, names: tuple[str, ...]) -> dict:
        added, removed = new - old, old - new

        def sample(values: Counter) -> list[dict]:
            rows = []
            for row in sorted(values):
                rows.extend(dict(zip(names, row)) for _ in range(min(values[row], limit - len(rows))))
                if len(rows) >= limit:
                    break
            return rows

        added_count, removed_count = sum(added.values()), sum(removed.values())
        return {
            "addedCount": added_count, "removedCount": removed_count,
            "added": sample(added), "removed": sample(removed),
            "truncated": added_count > limit or removed_count > limit,
        }

    return {
        "parserVersion": "page-evidence-v1",
        "tableAccesses": changes(before_accesses, after_accesses,
                                 ("jsonPointer", "tableName", "operation", "accessKind")),
        "fieldRelations": changes(before_relations, after_relations,
                                  ("collectionPointer", "sourceFieldId", "relationType",
                                   "targetFieldId", "resolution")),
    }


def _insert_data_accesses(
    conn,
    source_record_id: int,
    fragment_id: int,
    content: str,
    facts: list[dict],
    label: str,
) -> None:
    for access in _data_accesses(content, facts):
        raw_detail = str(access["detail"] or "").strip()
        detail, detail_hash, detail_truncated = _bounded_text(raw_detail, MAX_DETAIL_CHARS)
        stored_detail = detail if len(raw_detail) > MAX_EVIDENCE_CHARS else ""
        cursor = conn.execute(
            """
            INSERT INTO gusen_data_access(
                source_record_id, source_fragment_id, table_name, operation, key_fields,
                line_no, scope_path, access_kind, confidence, evidence,
                detail_text, detail_hash, detail_truncated
            ) VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?)
            """,
            (
                source_record_id,
                fragment_id,
                access["table_name"],
                access["operation"],
                "",
                access["line_no"],
                access["scope_path"],
                access["access_kind"],
                access["confidence"],
                detail[:MAX_EVIDENCE_CHARS],
                stored_detail,
                detail_hash,
                detail_truncated,
            ),
        )


def _page_scalar_relations(value: dict) -> list[tuple[str, str, str]]:
    relations = []
    for key, child in value.items():
        if isinstance(child, (str, int, float, bool)) and RELEVANT_PAGE_KEY.search(str(key)):
            lowered = str(key).lower()
            relation = (
                "MAPS_TABLE" if "table" in lowered
                else "USES_QUERY" if "query" in lowered or "datasource" in lowered
                else "CALLS_COMPONENT" if "service" in lowered or "component" in lowered
                else "BINDS_FIELD" if "field" in lowered or "column" in lowered
                else "MAPS_TO"
            )
            relations.append((relation, str(key), str(child)))
    return relations


def _walk_page_nodes(value, parts=None):
    parts = parts or []
    if isinstance(value, dict):
        for key, child in value.items():
            child_parts = [*parts, key]
            if key == "fields" and isinstance(child, list):
                for index, field in enumerate(child):
                    if isinstance(field, dict):
                        yield "page-field", [*child_parts, index], field
            elif MAPPING_CONTAINER_KEY.search(str(key)) and isinstance(child, (dict, list)):
                nodes = child if isinstance(child, list) else [child]
                for index, node in enumerate(nodes):
                    if isinstance(node, dict):
                        yield "page-mapping", [*child_parts, *([index] if isinstance(child, list) else [])], node
            yield from _walk_page_nodes(child, child_parts)
    elif isinstance(value, list):
        for index, child in enumerate(value):
            yield from _walk_page_nodes(child, [*parts, index])


def _insert_page_metadata(conn, source_record_id: int, page_data: dict, fragments: dict[str, int]) -> None:
    for fragment_type, parts, node in _walk_page_nodes(page_data):
        pointer = _json_pointer(parts)
        label = str(
            node.get("label") or node.get("name") or node.get("aliasName")
            or node.get("fieldId") or node.get("id") or pointer
        )
        relations = _page_scalar_relations(node)
        if fragment_type == "page-field":
            table = str(node.get("tableId") or node.get("tbId") or node.get("table") or "").strip()
            column = str(node.get("columnId") or node.get("fdId") or node.get("column") or "").strip()
            target = ".".join(part for part in (table, column) if part)
            field_id = str(node.get("fieldId") or node.get("id") or label).strip()
            relations = [("BINDS_FIELD", field_id, target)] if target else []
        elif relations:
            relations = relations[:8]
        else:
            relations = [("MAPS_TO", label, pointer)]
        for relation_type, source_key, target_key in relations:
            conn.execute(
                """
                INSERT INTO gusen_page_relation(
                    source_record_id, source_fragment_id, relation_type,
                    source_key, target_key, json_pointer, confidence
                ) VALUES(?,?,?,?,?,?,?)
                """,
                (source_record_id, None, relation_type, source_key, target_key, pointer, "HIGH"),
            )

    for pointer, fragment_id in list(fragments.items()):
        if not pointer:
            continue
        try:
            parent = _pointer_value(page_data, "/".join(pointer.split("/")[:-1]))
        except (KeyError, IndexError, TypeError, ValueError):
            continue
        if not isinstance(parent, dict):
            continue
        for relation_type, source_key, target_key in _page_scalar_relations(parent):
            conn.execute(
                """
                INSERT INTO gusen_page_relation(
                    source_record_id, source_fragment_id, relation_type,
                    source_key, target_key, json_pointer, confidence
                ) VALUES(?,?,?,?,?,?,?)
                """,
                (source_record_id, fragment_id, relation_type, source_key, target_key, pointer, "MEDIUM"),
            )


def _insert_page_nodes(conn, source_record_id: int, page_data: dict) -> None:
    for node in extract_page_nodes(page_data):
        content = pointer_value(page_data, node.json_pointer)
        content_text = content if isinstance(content, str) else json.dumps(
            content, ensure_ascii=False, sort_keys=True, separators=(",", ":")
        )
        conn.execute(
            """
            INSERT INTO gusen_page_node(
                source_record_id, json_pointer, node_type, label, content_hash,
                semantic_node_id, identity_stability, event_scope, owner_type, owner_id, parser_version
            ) VALUES(?,?,?,?,?,?,?,?,?,?,?)
            """,
            (
                source_record_id, node.json_pointer, node.node_type, node.label[:240],
                _hash_text(content_text), node.semantic_node_id, node.identity_stability, node.event_scope,
                node.owner_type, node.owner_id, PAGE_NODE_PARSER_VERSION,
            ),
        )


def _insert_page_fields(conn, source_record_id: int, page_data: dict, fields: list) -> None:
    for field in fields:
        content = pointer_value(page_data, field.json_pointer)
        content_hash = _hash_text(json.dumps(content, ensure_ascii=False, sort_keys=True, separators=(",", ":")))
        conn.execute(
            """
            INSERT INTO gusen_page_field(
                source_record_id, json_pointer, collection_pointer, ordinal, region_type,
                component_type, field_id, native_id, native_guid, table_id, column_id,
                label, content_hash, semantic_field_id, identity_stability, parser_version
            ) VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)
            """,
            (
                source_record_id, field.json_pointer, field.collection_pointer, field.ordinal,
                field.region_type, field.component_type, field.field_id, field.native_id,
                field.native_guid, field.table_id, field.column_id, field.label[:240], content_hash,
                field.semantic_field_id, field.identity_stability, PAGE_FIELD_PARSER_VERSION,
            ),
        )


def _insert_page_field_relations(conn, source_record_id: int, page_data: dict, fields: list) -> None:
    for relation in extract_page_field_relations(page_data, fields):
        conn.execute(
            """
            INSERT INTO gusen_page_field_relation(
                source_record_id, source_pointer, collection_pointer, source_field_id,
                relation_type, target_field_id, target_pointer, resolution, confidence,
                evidence_pointer, parser_version
            ) VALUES(?,?,?,?,?,?,?,?,?,?,?)
            """,
            (
                source_record_id, relation.source_pointer, relation.collection_pointer,
                relation.source_field_id, relation.relation_type, relation.target_field_id,
                relation.target_pointer, relation.resolution, relation.confidence,
                relation.evidence_pointer, PAGE_FIELD_RELATION_PARSER_VERSION,
            ),
        )


def _bill_type_rows(value, inherited_data_source=""):
    if isinstance(value, dict):
        data_source_id = str(value.get("dataSourceId") or inherited_data_source or "")
        if value.get("billTypeCode") and value.get("tableId"):
            yield data_source_id, value
        for child in value.values():
            yield from _bill_type_rows(child, data_source_id)
    elif isinstance(value, list):
        for child in value:
            yield from _bill_type_rows(child, inherited_data_source)


def _insert_bill_routes(conn, source_record_id: int, value) -> None:
    for data_source_id, row in _bill_type_rows(value):
        table_name = str(row.get("tableId") or "").strip()
        bill_type_code = str(row.get("billTypeCode") or "").strip()
        if not table_name or not bill_type_code:
            continue
        primary_keys = row.get("tablePkids") or ""
        if isinstance(primary_keys, list):
            primary_keys = ",".join(str(item) for item in primary_keys)
        conn.execute(
            """
            INSERT OR REPLACE INTO gusen_bill_route(
                source_record_id, data_source_id, bill_type_code, bill_type_name,
                table_name, primary_keys
            ) VALUES(?,?,?,?,?,?)
            """,
            (
                source_record_id,
                data_source_id,
                bill_type_code,
                str(row.get("billTypeName") or ""),
                table_name,
                str(primary_keys),
            ),
        )


def replace_workspace_bill_routes(conn, values: list[object]) -> int:
    """Replace current-workspace bill export routes without source records."""

    conn.execute("DELETE FROM gusen_bill_route WHERE source_record_id=0")
    for value in values:
        _insert_bill_routes(conn, 0, value)
    return int(
        conn.execute("SELECT COUNT(*) FROM gusen_bill_route WHERE source_record_id=0").fetchone()[0]
    )


def checkout_rule_files(workspace, source):
    """List only rule filenames on this file's checkout ancestry. Unknown is not empty."""
    root = workspace.get("checkoutPath")
    path = Path(source)
    if not root or root not in path.parents or ".." in path.parts:
        return None
    try:
        if path.resolve(strict=True) != path:
            return None
        files = []
        for directory in path.parents:
            for name in ("AGENTS.override.md", "AGENTS.md", "CODEBUDDY.md", "CLAUDE.md"):
                candidate = directory / name
                try:
                    candidate.lstat()
                except FileNotFoundError:
                    continue
                files.append(candidate.relative_to(root).as_posix())
                if len(files) > 32:
                    return None
            if directory == root:
                return files
    except (OSError, RuntimeError):
        return None


def exact_procedure(conn, scope, provider, data_source_id, procedure, fun_id):
    """Resolve an ID or alias only if it denotes one active indexed function."""
    if not all(isinstance(v, str) and v.strip() for v in (data_source_id, procedure, fun_id)):
        raise ValueError("需要明确的数据源、过程包和函数 ID")
    rows = conn.execute(
        """SELECT * FROM gusen_source_record
           WHERE scope_id=? AND provider=? AND source_table='procedure'
             AND data_source_id=? AND (source_id=? OR source_alias_id=?) AND fun_id=?
             AND status<>'OUT_OF_SCOPE' LIMIT 2""",
        (scope, provider, data_source_id, procedure, procedure, fun_id),
    ).fetchall()
    if len(rows) != 1:
        raise ValueError("未命中唯一过程函数，请按当前工作区索引核对数据源、包 ID 或别名和函数 ID")
    return rows[0]


def index_source_details(
    conn,
    source_record_id: int,
    source: dict,
    scripts: list[dict],
    *,
    page_data: dict | None = None,
    public_data=None,
    replace_existing: bool = True,
) -> dict:
    """Index fragments and facts, clearing details only for an existing record."""

    if replace_existing:
        clear_source_details(conn, source_record_id)
    fragments: dict[str, int] = {}
    for script in scripts:
        fragment_id = _insert_fragment(conn, source_record_id, script)
        pointer = str(script.get("json_path") or "")
        fragments[pointer] = fragment_id
        label = str(script.get("label") or pointer or source.get("source_name") or source.get("source_id") or "")
        content = str(script.get("content") or "")
        from common import source_text_search
        is_field_collection = str(script.get("script_type") or "").lower() == "fields"
        if is_field_collection:
            content = source_text_search.compact_field_content(content)
        source_text_search.index_body(conn, source_record_id, pointer, content, source.get("source_hash") or "")
        if is_field_collection:
            continue
        facts = _insert_logic_facts(conn, source_record_id, fragment_id, content, label)
        _insert_data_accesses(conn, source_record_id, fragment_id, content, facts, label)
    if isinstance(page_data, dict):
        _insert_page_nodes(conn, source_record_id, page_data)
        fields = extract_page_field_entities(page_data)
        _insert_page_fields(conn, source_record_id, page_data, fields)
        _insert_page_field_relations(conn, source_record_id, page_data, fields)
        _insert_page_metadata(conn, source_record_id, page_data, fragments)
    if public_data is not None:
        _insert_bill_routes(conn, source_record_id, public_data)
    return {"fragments": fragments}


def _fact_rows(conn, scope_id: str, *, source_id: str = "", keyword: str = "", limit: int, offset: int, source_record_id=None):
    clauses = ["s.scope_id=?"]
    params: list[object] = [scope_id]
    if source_id:
        clauses.append("s.source_id=?")
        params.append(source_id)
    if source_record_id is not None:
        clauses.append("s.record_id=?")
        params.append(source_record_id)
    where = " AND ".join(clauses)
    keyword_filter = ""
    if keyword:
        keyword_filter = "AND (subject LIKE ? OR value_text LIKE ? OR evidence LIKE ?)"
        match = f"%{keyword}%"
        logic_params = [*params, match, match, match]
        data_filter = "AND (table_name LIKE ? OR operation LIKE ? OR evidence LIKE ?)"
        data_params = [*params, match, match, match]
        relation_filter = "AND (source_key LIKE ? OR target_key LIKE ?)"
        relation_params = [*params, match, match]
    else:
        logic_params = data_params = relation_params = params
        data_filter = relation_filter = ""
    return conn.execute(
        f"""
        SELECT 'logic' fact_type, l.fact_id fact_id
        FROM gusen_logic_fact l JOIN gusen_source_record s ON s.record_id=l.source_record_id
        WHERE {where} {keyword_filter}
        UNION ALL
        SELECT 'data', d.access_id
        FROM gusen_data_access d JOIN gusen_source_record s ON s.record_id=d.source_record_id
        WHERE {where} {data_filter}
        UNION ALL
        SELECT 'relation', r.relation_id
        FROM gusen_page_relation r JOIN gusen_source_record s ON s.record_id=r.source_record_id
        WHERE {where} {relation_filter}
        ORDER BY fact_type, fact_id
        LIMIT ? OFFSET ?
        """,
        (*logic_params, *data_params, *relation_params, limit, offset),
    ).fetchall()


def _fact_payload(conn, fact_type: str, fact_id: int):
    tables = {
        "logic": ("gusen_logic_fact", "fact_id"),
        "data": ("gusen_data_access", "access_id"),
        "relation": ("gusen_page_relation", "relation_id"),
        "fragment": ("gusen_source_fragment", "fragment_id"),
    }
    table = tables.get(fact_type)
    if table is None:
        return None
    return conn.execute(f"SELECT * FROM {table[0]} WHERE {table[1]}=?", (fact_id,)).fetchone()


def _compact_logic_fact(value) -> dict:
    return {
        "kind": value["fact_kind"],
        "subject": value["subject"],
        "value": str(value["value_text"] or value["evidence"] or "")[:MAX_EVIDENCE_CHARS],
        "scope": value["scope_path"],
        "lines": [value["line_start"], value["line_end"]],
        "confidence": value["confidence"],
    }


def api_source_namespace(system_id: str, data_source_id: str, source_path: str) -> str:
    """Stable API source identity tied to its workspace-local physical path."""
    return "api:" + ":".join(quote(str(value or ""), safe="") for value in (system_id, data_source_id, source_path))


def _source_locator(conn, source_record_id: int, source_fragment_id: int | None = None, source_root=None) -> dict:
    row = conn.execute(
        """
        SELECT record_id AS source_record_id, source_table, source_id, source_alias_id, fun_id, source_name,
               source_path, local_path, provider, system_id, data_source_id, status
        FROM gusen_source_record WHERE record_id=?
        """,
        (source_record_id,),
    ).fetchone()
    locator = {
        key: row[key]
        for key in (
            "source_table", "source_id", "source_alias_id", "fun_id", "source_name",
            "source_path", "system_id", "data_source_id", "source_record_id",
        )
        if row and row[key] not in (None, "")
    }
    if row:
        locator["source_namespace"] = api_source_namespace(row["system_id"], row["data_source_id"], row["source_path"])
    if row and row["local_path"]:
        path = Path(row["local_path"])
        locator["localPath"] = str(path)
        if path.is_absolute():
            locator["absolutePath"] = str(path)
        elif source_root is not None:
            locator["absolutePath"] = str((Path(source_root) / path).resolve())
    if source_fragment_id:
        count = conn.execute("SELECT COUNT(*) FROM gusen_logic_fact WHERE source_fragment_id=?", (source_fragment_id,)).fetchone()[0]
        locator["factLimitReached"] = count >= MAX_FACTS_PER_FRAGMENT
        fragment = conn.execute(
            """
            SELECT fragment_type, json_pointer, label, language, coordinate_kind, line_count
            FROM gusen_source_fragment WHERE fragment_id=?
            """,
            (source_fragment_id,),
        ).fetchone()
        if fragment:
            locator["fragment"] = {
                key: fragment[key]
                for key in ("fragment_type", "json_pointer", "label")
                if fragment[key] not in (None, "")
            }
    return locator


def query_facts(
    conn,
    scope_id: str,
    *,
    keyword: str = "",
    table_name: str = "",
    source_id: str = "",
    limit: int = 3,
    offset: int = 0,
    source_record_id=None,
    source_root=None,
) -> dict:
    limit = max(1, min(int(limit), 50))
    offset = max(0, int(offset))
    matches = []
    normalized_keyword = str(keyword or "").strip()
    if table_name:
        rows = conn.execute(
            """
            SELECT 'data' AS fact_type, d.access_id AS fact_id
            FROM gusen_data_access d
            JOIN gusen_source_record s ON s.record_id=d.source_record_id
            WHERE s.scope_id=? AND UPPER(d.table_name)=UPPER(?)
            AND (? IS NULL OR s.record_id=?)
            ORDER BY d.operation, s.source_alias_id, s.fun_id, d.line_no
            LIMIT ? OFFSET ?
            """,
            (scope_id, table_name, source_record_id, source_record_id, limit + 1, offset),
        ).fetchall()
    elif source_id:
        rows = _fact_rows(conn, scope_id, source_id=source_id, limit=limit + 1, offset=offset, source_record_id=source_record_id)
    elif normalized_keyword:
        rows = _fact_rows(conn, scope_id, keyword=normalized_keyword, limit=limit + 1, offset=offset, source_record_id=source_record_id)
    else:
        raise ValueError("facts query requires keyword, table_name, or source_id")
    truncated = len(rows) > limit
    for row in rows[:limit]:
        payload = _fact_payload(conn, row["fact_type"], int(row["fact_id"]))
        if payload:
            value = dict(payload)
            source = _source_locator(
                conn,
                int(value["source_record_id"]),
                value.get("source_fragment_id"), source_root=source_root,
            )
            if row["fact_type"] == "logic":
                compact = _compact_logic_fact(value)
            elif row["fact_type"] == "data":
                compact = {
                    key: value[key]
                    for key in (
                        "table_name", "operation", "line_no", "scope_path",
                        "access_kind", "confidence", "evidence",
                    )
                }
            else:
                compact = {
                    key: value[key]
                    for key in (
                        "relation_type", "source_key", "target_key", "json_pointer", "confidence",
                    )
                }
            matches.append({"factType": row["fact_type"], **compact, "source": source})
    return {
        "facts": matches,
        "truncated": truncated,
        "continuationToken": str(offset + limit) if truncated else "",
    }


def _incoming_chain(conn, scope_id: str, alias: str, fun_id: str, depth: int) -> tuple[list[dict], bool]:
    chain = []
    truncated = False
    visited = {(alias, fun_id)}
    current = [(alias, fun_id)]
    for level in range(1, max(0, min(depth, 5)) + 1):
        following = []
        for target_alias, target_fun in current:
            rows = conn.execute(
                """
                SELECT source_record_id, source_fragment_id, source_table, source_id,
                       source_alias_id, fun_id, source_name, script_type, json_path,
                       line_no, invoke_type
                FROM gusen_invoke_call_detail
                WHERE scope_id=? AND target_alias_id=? AND target_fun_id=?
                ORDER BY source_table, source_alias_id, fun_id, line_no
                LIMIT 4
                """,
                (scope_id, target_alias, target_fun),
            ).fetchall()
            truncated = truncated or len(rows) > 3
            for row in rows[:3]:
                identity = (row["source_alias_id"], row["fun_id"])
                if identity in visited:
                    continue
                visited.add(identity)
                caller = {
                    "depth": level,
                    **{
                        key: row[key]
                        for key in (
                            "source_alias_id", "fun_id", "source_name", "line_no", "invoke_type",
                        )
                    },
                }
                if row["source_fragment_id"]:
                    nearby = conn.execute(
                        """
                        SELECT fact_kind, subject, operator, value_text, scope_path,
                               line_start, line_end, confidence, evidence
                        FROM gusen_logic_fact
                        WHERE source_fragment_id=? AND fact_kind IN ('CONDITION','ASSIGNMENT','ENTRY')
                        ORDER BY CASE
                            WHEN fact_kind='CONDITION' AND line_start<=? THEN 0
                            WHEN fact_kind='ASSIGNMENT' THEN 1 ELSE 2 END,
                            ABS(line_start-?), line_start
                        LIMIT 1
                        """,
                        (row["source_fragment_id"], row["line_no"], row["line_no"]),
                    ).fetchall()
                    caller["facts"] = [_compact_logic_fact(fact) for fact in nearby]
                    locator = _source_locator(
                        conn, int(row["source_record_id"]), int(row["source_fragment_id"])
                    )
                    caller["source_path"] = locator.get("source_path") or ""
                    caller["fragment"] = locator.get("fragment") or {}
                if len(chain) >= 6:
                    return chain, True
                chain.append(caller)
                following.append(identity)
        current = following
        if not current:
            break
    return chain, truncated


def explain_table(
    conn,
    scope_id: str,
    *,
    table_name: str = "",
    bill_type_code: str = "",
    data_source_id: str = "",
    operation: str = "WRITE",
    limit: int = 1,
    offset: int = 0,
    fact_limit: int = 4,
    caller_depth: int = 2,
    include_details: bool = False,
) -> dict:
    if not table_name and bill_type_code:
        rows = conn.execute(
            """
            SELECT table_name, primary_keys FROM gusen_bill_route
            WHERE bill_type_code=? AND (?='' OR data_source_id=?)
            ORDER BY data_source_id, table_name LIMIT 2
            """,
            (bill_type_code, data_source_id, data_source_id),
        ).fetchall()
        if len(rows) != 1:
            return {
                "tableName": "",
                "billTypeCode": bill_type_code,
                "routes": [dict(row) for row in rows],
                "chains": [],
                "ambiguousRoute": len(rows) > 1,
                "routeMissing": not rows,
            }
        table_name = rows[0]["table_name"]
    if not table_name:
        raise ValueError("explain requires table_name or an unambiguous bill_type_code")
    limit = max(1, min(int(limit), 10))
    offset = max(0, int(offset))
    fact_limit = max(1, min(int(fact_limit), 50))
    normalized_operation = str(operation or "WRITE").upper()
    operation_sql = "1=1" if normalized_operation == "ANY" else "d.operation IN ('INSERT','UPDATE','DELETE','MERGE','BATCH_WRITE')"
    params: list[object] = [scope_id, table_name]
    if normalized_operation not in {"", "WRITE", "ANY"}:
        operation_sql = "d.operation=?"
        params.append(normalized_operation)
    count = conn.execute(
        f"""
        SELECT COUNT(*)
        FROM gusen_data_access d
        JOIN gusen_source_record s ON s.record_id=d.source_record_id
        WHERE s.scope_id=? AND UPPER(d.table_name)=UPPER(?) AND {operation_sql}
        """,
        tuple(params),
    ).fetchone()[0]
    rows = conn.execute(
        f"""
        SELECT d.*, s.source_table, s.source_id, s.source_alias_id, s.fun_id,
               s.source_name, s.source_path, f.fragment_type, f.json_pointer, f.label
        FROM gusen_data_access d
        JOIN gusen_source_record s ON s.record_id=d.source_record_id
        JOIN gusen_source_fragment f ON f.fragment_id=d.source_fragment_id
        WHERE s.scope_id=? AND UPPER(d.table_name)=UPPER(?) AND {operation_sql}
        ORDER BY CASE d.confidence WHEN 'HIGH' THEN 0 WHEN 'MEDIUM' THEN 1 ELSE 2 END,
                 s.source_table, s.source_alias_id, s.fun_id, d.line_no
        LIMIT ? OFFSET ?
        """,
        (*params, limit, offset),
    ).fetchall()
    chains = []
    for row in rows:
        total_facts = int(
            conn.execute(
                "SELECT COUNT(*) FROM gusen_logic_fact WHERE source_fragment_id=?",
                (row["source_fragment_id"],),
            ).fetchone()[0]
        )
        facts = conn.execute(
            """
            SELECT fact_kind, subject, operator, value_text, scope_path, line_start, line_end,
                   confidence, evidence, detail_text, detail_truncated
            FROM gusen_logic_fact
            WHERE source_fragment_id=?
            ORDER BY CASE
                WHEN fact_kind='CONDITION' AND instr('/' || ? || '/', '/' || line_start || '/')>0 THEN 0
                WHEN fact_kind='ASSIGNMENT' THEN 1 WHEN fact_kind='CONDITION' THEN 2
                WHEN fact_kind='ERROR' THEN 3 WHEN fact_kind='ENTRY' THEN 4 ELSE 5 END,
                ABS(line_start-?), line_start
            LIMIT ?
            """,
            (row["source_fragment_id"], row["scope_path"], row["line_no"], fact_limit + 1),
        ).fetchall()
        fact_payload = []
        for fact in facts[:fact_limit]:
            value = _compact_logic_fact(fact)
            if not include_details:
                pass
            elif fact["detail_text"]:
                value["detail"] = fact["detail_text"]
            fact_payload.append(value)
        callers, callers_truncated = _incoming_chain(
            conn,
            scope_id,
            row["source_alias_id"],
            row["fun_id"],
            caller_depth,
        )
        chains.append(
            {
                "source": {
                    key: row[key]
                    for key in (
                        "source_table", "source_id", "source_alias_id", "fun_id",
                        "source_name", "source_path", "fragment_type", "json_pointer", "label",
                    )
                },
                "access": {
                    key: row[key]
                    for key in (
                        "table_name", "operation", "line_no", "scope_path",
                        "access_kind", "confidence", "evidence", "detail_truncated",
                    )
                },
                "facts": fact_payload,
                "totalFacts": total_facts,
                "omittedFacts": max(0, total_facts - len(fact_payload)),
                "factsTruncated": total_facts > len(fact_payload),
                "factLimitReached": total_facts >= MAX_FACTS_PER_FRAGMENT,
                "callers": callers,
                "callersTruncated": callers_truncated,
            }
        )
    return {
        "tableName": table_name,
        "billTypeCode": bill_type_code,
        "operation": normalized_operation,
        "chains": chains,
        "totalChains": int(count),
        "omittedChains": max(0, int(count) - offset - len(chains)),
        "truncated": offset + len(chains) < int(count),
        "continuationToken": str(offset + len(chains)) if offset + len(chains) < int(count) else "",
        "runtimeTraceVerified": False,
    }
