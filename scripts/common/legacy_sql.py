"""DATABASE SQL query and model-path builders extracted from legacy_source (P1-01)."""

from __future__ import annotations

import re

PAGE_SOURCE_TYPE = "page"
PROCEDURE_SOURCE_TYPE = "procedure"


def _str(value):
    return "" if value is None else str(value)


def _source_table_cfg(config, source_type):
    tables = config.get("source_tables") or {}
    cfg = tables.get(source_type)
    if not cfg:
        raise SystemExit(f"Missing source_tables.{source_type} config")
    return cfg


def _name(value):
    value = str(value or "")
    if not re.fullmatch(r"[A-Za-z_][A-Za-z0-9_]*", value):
        raise SystemExit(f"Invalid SQL identifier in source-tables.yaml: {value}")
    return value


def _field(alias, value):
    if not value:
        return "NULL"
    return f"{alias}.{_name(value)}"


def _sql_quote(value: str):
    return "'" + value.replace("'", "''") + "'"


def _source_available_sql(alias: str, cfg: dict, rules: dict | None):
    check_in = f"{_field(alias, cfg['check_in_date_field'])} IS NOT NULL"
    users = (rules or {}).get("allow_unchecked_check_out_user_ids") or []
    check_out_field = cfg.get("check_out_user_id_field")
    if not users or not check_out_field:
        return check_in
    quoted = ", ".join(_sql_quote(str(user)) for user in users)
    return f"({check_in} OR {_field(alias, check_out_field)} IN ({quoted}))"


def _page_select(table_cfg: dict):
    cfg = _source_table_cfg(table_cfg, PAGE_SOURCE_TYPE)
    module_table = cfg.get("module_table_name")
    mk_name = "NULL"
    mk_order_no = "NULL"
    model_id = "NULL"
    model_name = "NULL"
    model_order_no = "NULL"
    join = ""
    if module_table:
        mk_name = _field("m", cfg["module_name_field"])
        join = f"LEFT JOIN {_name(module_table)} m ON {_field('p', cfg['module_join_field'])} = {_field('m', cfg['module_join_field'])}"
        mk_order_no = _field("m", cfg.get("module_order_field"))
        model_id = _field("m", cfg.get("module_model_field"))
        if cfg.get("model_table_name") and cfg.get("module_model_field") and cfg.get("model_id_field"):
            join += f"\nLEFT JOIN {_name(cfg['model_table_name'])} md ON {model_id} = {_field('md', cfg['model_id_field'])}"
            model_name = _field("md", cfg.get("model_name_field"))
            model_order_no = _field("md", cfg.get("model_order_field"))
    return cfg, f"""
SELECT
    '{PAGE_SOURCE_TYPE}' AS source_table,
    {_field('p', cfg['id_field'])} AS source_id,
    {_field('p', cfg['alias_field'])} AS source_alias_id,
    '' AS fun_id,
    {_field('p', cfg['name_field'])} AS source_name,
    {_field('p', cfg['content_field'])} AS source_content,
    {_field('p', cfg['update_time_field'])} AS update_time,
    {_field('p', cfg.get('check_out_user_id_field'))} AS check_out_user_id,
    {_field('p', cfg.get('check_out_date_field'))} AS check_out_date,
    {_field('p', cfg['check_in_date_field'])} AS check_in_date,
    {_field('p', cfg.get('version_mac_field'))} AS version_mac,
    {_field('p', cfg.get('error_field'))} AS is_error,
    {_field('p', cfg.get('error_message_field'))} AS err_msg,
    {_field('p', cfg['system_id_field'])} AS system_id,
    {_field('p', cfg.get('module_join_field'))} AS mk_id,
    {mk_name} AS mk_name,
    {mk_order_no} AS mk_order_no,
    {model_id} AS model_id,
    {model_name} AS model_name,
    {model_order_no} AS model_order_no
FROM {_name(cfg['source_table_name'])} p
{join}
"""


def page_inventory_sql(table_cfg: dict):
    cfg = _source_table_cfg(table_cfg, PAGE_SOURCE_TYPE)
    return f"""
SELECT
    '{PAGE_SOURCE_TYPE}' AS source_table,
    {_field('p', cfg['id_field'])} AS source_id,
    {_field('p', cfg['alias_field'])} AS source_alias_id
FROM {_name(cfg['source_table_name'])} p
WHERE 1=1
  {{system_filter}}
"""


def _build_model_paths(rows):
    nodes = {
        _str(row.get("model_id")): {
            "model_id": _str(row.get("model_id")),
            "model_name": _str(row.get("model_name")),
            "model_order_no": row.get("model_order_no"),
            "parent_model_id": _str(row.get("parent_model_id")),
        }
        for row in rows
        if row.get("model_id")
    }
    paths = {}
    for model_id in nodes:
        path = []
        current = model_id
        seen = set()
        while current and current in nodes and current not in seen:
            seen.add(current)
            path.append(nodes[current])
            current = nodes[current]["parent_model_id"]
        paths[model_id] = list(reversed(path))
    return paths


def load_model_paths(remote, table_cfg: dict):
    cfg = _source_table_cfg(table_cfg, PAGE_SOURCE_TYPE)
    required = ("model_table_name", "model_id_field", "model_name_field", "model_parent_field")
    if not all(cfg.get(key) for key in required):
        return {}
    with remote.cursor() as cur:
        cur.execute(
            f"""
SELECT
    {_field('md', cfg['model_id_field'])} AS model_id,
    {_field('md', cfg['model_name_field'])} AS model_name,
    {_field('md', cfg.get('model_order_field'))} AS model_order_no,
    {_field('md', cfg['model_parent_field'])} AS parent_model_id
FROM {_name(cfg['model_table_name'])} md
"""
        )
        return _build_model_paths(cur.fetchall())


def page_sql(table_cfg: dict, rules: dict | None = None):
    cfg, select = _page_select(table_cfg)
    return f"""
{select}
WHERE {_source_available_sql('p', cfg, rules)}
  AND ({_field('p', cfg.get('error_field'))} IS NULL OR {_field('p', cfg.get('error_field'))} <> '1')
  AND ({_field('p', cfg['update_time_field'])} >= %s OR {_field('p', cfg['check_in_date_field'])} >= %s)
  {{system_filter}}
ORDER BY {_field('p', cfg['update_time_field'])}, {_field('p', cfg['id_field'])}
"""


def procedure_inventory_sql(table_cfg):
    cfg = _source_table_cfg(table_cfg, PROCEDURE_SOURCE_TYPE)
    return f"""
SELECT {_field('s', cfg['id_field'])} AS source_id,
       {_field('s', cfg['fun_id_field'])} AS fun_id
FROM {_name(cfg['procedure_table_name'])} p
JOIN {_name(cfg['source_table_name'])} s ON {_field('p', cfg['join_field'])} = {_field('s', cfg['join_field'])}
WHERE 1=1
  {{data_source_filter}}
"""


def proc_sql(table_cfg: dict, rules: dict | None = None):
    cfg = _source_table_cfg(table_cfg, PROCEDURE_SOURCE_TYPE)
    return f"""
SELECT
    '{PROCEDURE_SOURCE_TYPE}' AS source_table,
    {_field('s', cfg['id_field'])} AS source_id,
    {_field('p', cfg['alias_field'])} AS source_alias_id,
    {_field('s', cfg['fun_id_field'])} AS fun_id,
    {_field('s', cfg['name_field'])} AS source_name,
    {_field('s', cfg['content_field'])} AS source_content,
    {_field('s', cfg.get('product_content_field'))} AS product_source_content,
    {_field('s', cfg['update_time_field'])} AS update_time,
    {_field('s', cfg.get('check_out_user_id_field'))} AS check_out_user_id,
    {_field('s', cfg.get('check_out_date_field'))} AS check_out_date,
    {_field('s', cfg['check_in_date_field'])} AS check_in_date,
    {_field('s', cfg.get('version_mac_field'))} AS version_mac,
    {_field('s', cfg.get('error_field'))} AS is_error,
    {_field('s', cfg.get('error_message_field'))} AS err_msg,
    {_field('s', cfg.get('params_field'))} AS fun_params,
    {_field('p', cfg.get('procedure_name_field'))} AS procedure_name,
    {_field('p', cfg['data_source_id_field'])} AS data_source_id
FROM {_name(cfg['procedure_table_name'])} p
JOIN {_name(cfg['source_table_name'])} s ON {_field('p', cfg['join_field'])} = {_field('s', cfg['join_field'])}
WHERE {_source_available_sql('s', cfg, rules)}
  AND ({_field('s', cfg.get('error_field'))} IS NULL OR {_field('s', cfg.get('error_field'))} <> '1')
  AND ({_field('s', cfg['update_time_field'])} >= %s OR {_field('s', cfg['check_in_date_field'])} >= %s)
  {{data_source_filter}}
ORDER BY {_field('s', cfg['update_time_field'])}, {_field('s', cfg['id_field'])}, {_field('s', cfg['fun_id_field'])}
"""


def module_page_sql(table_cfg: dict, row: dict, rules: dict | None = None):
    cfg, select = _page_select(table_cfg)
    if not cfg.get("module_join_field"):
        raise SystemExit("page module_join_field is required for module pull")
    filters = [f"{_field('p', cfg['module_join_field'])} = %s"]
    params = [row["mk_id"]]
    if row.get("system_id"):
        filters.append(f"{_field('p', cfg['system_id_field'])} = %s")
        params.append(row["system_id"])
    return (
        f"""
{select}
WHERE {_source_available_sql('p', cfg, rules)}
  AND ({_field('p', cfg.get('error_field'))} IS NULL OR {_field('p', cfg.get('error_field'))} <> '1')
  AND {' AND '.join(filters)}
ORDER BY {_field('p', cfg['update_time_field'])} DESC, {_field('p', cfg['id_field'])} DESC
""",
        params,
    )


def single_source_sql(table_cfg: dict, source_type: str, payload: dict, rules: dict | None = None, *,
                      verified_version: str | None = None):
    verified = verified_version is not None
    if verified and (not isinstance(verified_version, str) or not verified_version):
        raise ValueError("核验回拉需要有效版本")
    if source_type == PAGE_SOURCE_TYPE:
        cfg, select = _page_select(table_cfg)
        filters = []
        params = []
        if payload.get("sourceId"):
            filters.append(f"{_field('p', cfg['id_field'])} = %s")
            params.append(payload["sourceId"])
        elif payload.get("alias"):
            filters.append(f"{_field('p', cfg['alias_field'])} = %s")
            params.append(payload["alias"])
        else:
            raise SystemExit("page sourceId or alias is required")
        available = _source_available_sql("p", cfg, rules)
        if verified:
            if not all(payload.get(key) for key in ("sourceId", "alias", "systemId")) or not cfg.get("version_mac_field"):
                raise ValueError("发布回拉需要完整的 DATABASE PAGE 身份和版本字段")
            available = f"{_field('p', cfg['version_mac_field'])} = %s"
            alias_field = _field("p", cfg["alias_field"])
            id_field = _field("p", cfg["id_field"])
            filters.extend((f"COALESCE(NULLIF({alias_field}, ''), {id_field}) = %s",
                            f"{_field('p', cfg['system_id_field'])} = %s"))
            params = [verified_version, payload["sourceId"], payload["alias"], payload["systemId"]]
        return (
            f"""
{select}
WHERE {available}
  AND ({_field('p', cfg.get('error_field'))} IS NULL OR {_field('p', cfg.get('error_field'))} <> '1')
  AND {' AND '.join(filters)}
ORDER BY {_field('p', cfg['update_time_field'])} DESC, {_field('p', cfg['id_field'])} DESC
LIMIT {2 if verified else 1}
""",
            params,
        )
    if source_type == PROCEDURE_SOURCE_TYPE:
        cfg = _source_table_cfg(table_cfg, PROCEDURE_SOURCE_TYPE)
        filters = []
        params = []
        if payload.get("sourceId"):
            filters.append(f"{_field('s', cfg['id_field'])} = %s")
            params.append(payload["sourceId"])
        elif payload.get("alias"):
            filters.append(f"{_field('p', cfg['alias_field'])} = %s")
            params.append(payload["alias"])
        else:
            raise SystemExit("procedure sourceId or alias is required")
        if not payload.get("funId"):
            raise SystemExit("procedure funId is required")
        filters.append(f"{_field('s', cfg['fun_id_field'])} = %s")
        params.append(payload["funId"])
        available = _source_available_sql("s", cfg, rules)
        if verified:
            if not all(payload.get(key) for key in ("sourceId", "alias", "dataSourceId")):
                raise ValueError("发布回拉需要完整的数据库过程函数身份")
            filters.extend((f"{_field('p', cfg['alias_field'])} = %s", f"{_field('p', cfg['data_source_id_field'])} = %s"))
            params.extend((payload["alias"], payload["dataSourceId"]))
            available = f"{_field('s', cfg.get('version_mac_field'))} = %s"
            params.insert(0, verified_version)
        return (
            f"""
SELECT
    '{PROCEDURE_SOURCE_TYPE}' AS source_table,
    {_field('s', cfg['id_field'])} AS source_id,
    {_field('p', cfg['alias_field'])} AS source_alias_id,
    {_field('s', cfg['fun_id_field'])} AS fun_id,
    {_field('s', cfg['name_field'])} AS source_name,
    {_field('s', cfg['content_field'])} AS source_content,
    {_field('s', cfg.get('product_content_field'))} AS product_source_content,
    {_field('s', cfg['update_time_field'])} AS update_time,
    {_field('s', cfg.get('check_out_user_id_field'))} AS check_out_user_id,
    {_field('s', cfg.get('check_out_date_field'))} AS check_out_date,
    {_field('s', cfg['check_in_date_field'])} AS check_in_date,
    {_field('s', cfg.get('version_mac_field'))} AS version_mac,
    {_field('s', cfg.get('error_field'))} AS is_error,
    {_field('s', cfg.get('error_message_field'))} AS err_msg,
    {_field('s', cfg.get('params_field'))} AS fun_params,
    {_field('p', cfg.get('procedure_name_field'))} AS procedure_name,
    {_field('p', cfg['data_source_id_field'])} AS data_source_id
FROM {_name(cfg['procedure_table_name'])} p
JOIN {_name(cfg['source_table_name'])} s ON {_field('p', cfg['join_field'])} = {_field('s', cfg['join_field'])}
WHERE {available}
  AND ({_field('s', cfg.get('error_field'))} IS NULL OR {_field('s', cfg.get('error_field'))} <> '1')
  AND {' AND '.join(filters)}
ORDER BY {_field('s', cfg['update_time_field'])} DESC, {_field('s', cfg['id_field'])} DESC
LIMIT {2 if verified else 1}
""",
            params,
        )
    raise SystemExit(f"Unsupported sourceType: {source_type}")
