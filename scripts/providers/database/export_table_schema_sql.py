#!/usr/bin/env python3
"""Export Gushen table schemas directly from SQL."""

from __future__ import annotations

import argparse
import datetime as dt
import json
import sys
from pathlib import Path

from common import legacy_source as gusen_hub
from common.database_exports._export_common import normalize_values as normalize_table_ids




from common.database_exports._export_common import sanitize_name, write_json, drop_empty, append_summary


def read_json(path):
    return json.loads(path.read_text(encoding="utf-8"))


def resolve_output_dir(base_dir, requested=None, config=None):
    if requested:
        return Path(requested)
    config = config or gusen_hub.load_config()
    return gusen_hub.resolve_workspace(config)["databaseDir"] / "schema"


def to_camel_key(key):
    text = str(key)
    if "_" not in text and not text.isupper():
        return text
    parts = text.lower().split("_")
    return parts[0] + "".join(part.capitalize() for part in parts[1:])


def camelize_keys(value):
    if isinstance(value, list):
        return [camelize_keys(item) for item in value]
    if isinstance(value, dict):
        return {to_camel_key(key): camelize_keys(item) for key, item in value.items()}
    return value


def schema_json(table, system, fields):
    return drop_empty(
        {
            "tableId": table.get("TABLE_ID"),
            "tableName": table.get("TABLE_NAME"),
            "dataSourceId": table.get("DATA_SOURCE_ID"),
            "systemName": system.get("SYSTEM_NAME"),
            "systemAliasId": system.get("SYSTEM_ALIAS_ID"),
            "cacheType": table.get("CACHE_TYPE"),
            "cacheKey": table.get("CACHE_KEY"),
            "cacheDataField": table.get("CACHE_DATA_FIELD"),
            "fields": [
                drop_empty(
                    {
                        "fieldId": field.get("FIELD_ID"),
                        "fieldName": field.get("FIELD_NAME"),
                        "dataType": field.get("DATA_TYPE"),
                        "dataLength": field.get("DATA_LENGTH"),
                        "dataPrecision": field.get("DATA_PRECISION"),
                        "isPrimary": field.get("IS_PRIMARY"),
                        "isCanNull": field.get("IS_CAN_NULL"),
                        "isIncrement": field.get("IS_INCREMENT"),
                        "defaultValue": field.get("DEFAULT_VALUE"),
                        "fieldRemark": field.get("FIELD_REMARK"),
                        "dataAuthField": field.get("DATA_AUTH_FIELD"),
                        "isCipher": field.get("IS_CIPHER"),
                        "orderNo": field.get("ORDER_NO"),
                    }
                )
                for field in fields
            ],
        }
    )


def system_folder_name(data_source_id, system_name):
    name = "贸易系统" if data_source_id == "0008" else system_name or "空"
    return f"{sanitize_name(data_source_id)}_{sanitize_name(name)}"


def normalize_data_source_ids(value):
    if value is None:
        return []
    if isinstance(value, str):
        items = value.split(",")
    else:
        items = value
    return [str(item).strip() for item in items if str(item).strip()]



def fetch_rows(conn, table_name, data_source_ids, table_ids=None):
    ids = normalize_data_source_ids(data_source_ids)
    placeholders = ", ".join(["%s"] * len(ids))
    params = list(ids)
    table_filter = ""
    table_ids = normalize_table_ids(table_ids)
    if table_ids and table_name in {"gd_tables", "gd_tables_field"}:
        table_placeholders = ", ".join(["%s"] * len(table_ids))
        table_filter = f" AND TABLE_ID IN ({table_placeholders})"
        params.extend(table_ids)
    with conn.cursor() as cur:
        cur.execute(f"SELECT * FROM {table_name} WHERE DATA_SOURCE_ID IN ({placeholders}){table_filter}", tuple(params))
        return list(cur.fetchall())


def read_table_catalog(conn, data_source_ids, table_ids):
    source_placeholders = ", ".join(["%s"] * len(data_source_ids))
    params = [*data_source_ids, *data_source_ids]
    table_filter = ""
    if table_ids:
        table_placeholders = ", ".join(["%s"] * len(table_ids))
        table_filter = f" AND t.TABLE_ID IN ({table_placeholders})"
        params.extend(table_ids)
    # Inspect all field owners before restricting the field export to the workspace.
    with conn.cursor() as cur:
        cur.execute(
            f"""
            SELECT t.*, header_source.DATA_SOURCE_ID AS REGISTERED_HEADER_SOURCE,
                field_source.DATA_SOURCE_ID AS REGISTERED_FIELD_SOURCE,
                field_catalog.FIELD_SOURCE_COUNT, field_catalog.FIELD_COUNT, field_catalog.FIELDS_WITH_SOURCE
            FROM gd_tables t
            LEFT JOIN gdp_data_source header_source ON header_source.DATA_SOURCE_ID = t.DATA_SOURCE_ID
            LEFT JOIN (
                SELECT TABLE_ID, MIN(DATA_SOURCE_ID) AS FIELD_SOURCE,
                    COUNT(DISTINCT DATA_SOURCE_ID) AS FIELD_SOURCE_COUNT,
                    COUNT(*) AS FIELD_COUNT, COUNT(DATA_SOURCE_ID) AS FIELDS_WITH_SOURCE,
                    MAX(CASE WHEN DATA_SOURCE_ID IN ({source_placeholders}) THEN 1 ELSE 0 END)
                        AS HAS_SELECTED_SOURCE
                FROM gd_tables_field
                GROUP BY TABLE_ID
            ) field_catalog ON field_catalog.TABLE_ID = t.TABLE_ID
            LEFT JOIN gdp_data_source field_source ON field_source.DATA_SOURCE_ID = field_catalog.FIELD_SOURCE
            WHERE (t.DATA_SOURCE_ID IN ({source_placeholders})
                OR (NULLIF(t.DATA_SOURCE_ID, '') IS NOT NULL AND header_source.DATA_SOURCE_ID IS NULL
                    AND field_catalog.HAS_SELECTED_SOURCE = 1))
                {table_filter}
            ORDER BY t.DATA_SOURCE_ID, t.TABLE_ID
            """,
            tuple(params),
        )
        return list(cur.fetchall())


def report_schema_diagnostics(diagnostics, progress):
    if diagnostics:
        progress(f"表结构导出 · 跳过 {len(diagnostics)} 张异常表")
        for diagnostic in diagnostics[:20]:
            progress(diagnostic["message"])


def export_table_schema(conn, output_dir=None, data_source_ids=None, table_ids=None, exported_at=None):
    output_dir = Path(output_dir) if output_dir is not None else resolve_output_dir(None)
    data_source_ids = normalize_data_source_ids(data_source_ids)
    if not data_source_ids:
        raise ValueError("data_source_ids is required")
    table_ids = normalize_table_ids(table_ids)
    exported_at = exported_at or dt.datetime.now().strftime("%Y-%m-%d %H:%M:%S")
    catalog = read_table_catalog(conn, data_source_ids, table_ids)
    fields = fetch_rows(conn, "gd_tables_field", data_source_ids, table_ids)
    systems = fetch_rows(conn, "gd_system", data_source_ids)

    system_by_data_source = {}
    for system in systems:
        data_source_id = str(system.get("DATA_SOURCE_ID") or "")
        if data_source_id:
            system_by_data_source.setdefault(data_source_id, system)

    fields_by_table = {}
    for field in fields:
        identity = (field["TABLE_ID"], str(field["DATA_SOURCE_ID"]))
        fields_by_table.setdefault(identity, []).append(field)

    diagnostics = []
    tables = []
    for table in catalog:
        table_id = table["TABLE_ID"]
        header_source = str(table["DATA_SOURCE_ID"] or "")
        field_source = str(table["REGISTERED_FIELD_SOURCE"] or "")
        resolved_source = header_source if table["REGISTERED_HEADER_SOURCE"] is not None else field_source
        field_list = fields_by_table.get((table_id, resolved_source), [])
        if not table["FIELD_COUNT"]:
            problem = "缺少字段定义"
        elif (table["FIELD_SOURCE_COUNT"] != 1 or table["FIELDS_WITH_SOURCE"] != table["FIELD_COUNT"]
                or not field_source or field_source != resolved_source or resolved_source not in data_source_ids):
            declared_fields = field_source if table["FIELD_SOURCE_COUNT"] == 1 and field_source else "缺失或不唯一"
            problem = f"数据源归属冲突（表定义 {header_source}，字段 {declared_fields}）"
        elif len(field_list) != table["FIELD_COUNT"]:
            problem = "字段清单与目录统计不一致"
        else:
            tables.append(({**table, "DATA_SOURCE_ID": resolved_source}, field_list))
            continue
        diagnostics.append({"category": "table", "tableId": table_id, "dataSourceId": header_source,
                            "message": f"表结构未导出 · {table_id} · {problem}"})

    if table_ids:
        found_ids = {str(table["TABLE_ID"]) for table in catalog}
        missing_ids = [table_id for table_id in table_ids if table_id not in found_ids]
        problems = [diagnostic["message"] for diagnostic in diagnostics]
        if missing_ids:
            problems.append(
                "Table schema not found. "
                f"data_source_ids={','.join(data_source_ids)}, "
                f"missing_table_ids={','.join(missing_ids)}"
            )
        if problems:
            raise ValueError("\n".join(problems))

    metadata = []
    exported_names = []
    for table, field_list in sorted(tables, key=lambda item: (
        item[0]["DATA_SOURCE_ID"], str(item[0].get("TABLE_NAME") or ""), str(item[0]["TABLE_ID"])
    )):
        data_source_id = table["DATA_SOURCE_ID"]
        system = system_by_data_source.get(data_source_id, {})
        field_list.sort(
            key=lambda item: (item.get("ORDER_NO") is None, item.get("ORDER_NO"), item.get("PKID")),
        )
        folder = output_dir / system_folder_name(data_source_id, system.get("SYSTEM_NAME"))
        file_name = f"{sanitize_name(table.get('TABLE_ID'))}.{sanitize_name(table.get('TABLE_NAME'))}.json"
        write_json(folder / file_name, schema_json(table, system, field_list))
        exported_names.append(str(table.get("TABLE_ID") or ""))
        metadata.append(
            {
                "TABLE_ID": table.get("TABLE_ID"),
                "TABLE_NAME": table.get("TABLE_NAME"),
                "CACHE_TYPE": table.get("CACHE_TYPE"),
                "DATA_SOURCE_ID": data_source_id,
                "SYSTEM_ID": system.get("SYSTEM_ID"),
                "SYSTEM_NAME": system.get("SYSTEM_NAME"),
            }
        )

    metadata.sort(key=lambda item: (item.get("DATA_SOURCE_ID") or "", item.get("SYSTEM_NAME") or "", item.get("TABLE_NAME") or "", item.get("TABLE_ID") or ""))
    write_json(output_dir / "table_metadata.json", metadata)
    summary = {
        "table_count": len(catalog),
        "field_count": sum(len(field_list) for _, field_list in tables),
        "exported_table_count": len(metadata),
        "exported_table_time": exported_at,
        "data_source_ids": data_source_ids,
        "table_ids": table_ids,
        "exported_table_name": ",".join(name for name in exported_names if name),
        "diagnostics": diagnostics,
    }
    summary_file = output_dir / "export_summary.json"
    append_summary(summary_file, summary)
    return summary


def resolve_data_source_ids(conn, datasource_name, requested=None):
    cfg = gusen_hub.load_config()
    allowed = gusen_hub.resolve_system_scope(conn, cfg, datasource_name).get("data_source_ids") or []
    requested_ids = normalize_data_source_ids(requested) if requested else []
    outside = [data_source_id for data_source_id in requested_ids if data_source_id not in allowed]
    if outside:
        raise SystemExit(f"Data source IDs are outside configured mappings: {','.join(outside)}")
    return requested_ids or allowed


def main(argv=None):
    parser = argparse.ArgumentParser(description="Export Gushen table schemas directly from SQL.")
    parser.add_argument("--workspace")
    parser.add_argument("--datasource", help="Datasource override. Defaults to the selected workspace datasource.")
    parser.add_argument("--output-dir", help="Output directory override. Defaults to <workspace>/database/schema.")
    parser.add_argument("--data-source-ids", help="Comma-separated DATA_SOURCE_ID list. Defaults to the workspace system aliases.")
    parser.add_argument("--table-ids", help="Comma-separated TABLE_ID list. Omit to export all tables in selected data sources.")
    args = parser.parse_args(argv)

    requested_data_source_ids = normalize_data_source_ids(args.data_source_ids) if args.data_source_ids else []
    table_ids = normalize_table_ids(args.table_ids)
    config = gusen_hub.load_config()
    if args.workspace:
        gusen_hub.set_workspace(args.workspace)
    output_dir = resolve_output_dir(None, args.output_dir, config)
    datasource_name, datasource = gusen_hub.resolve_datasource(config, args.datasource)
    try:
        with gusen_hub.db_connect(datasource) as conn:
            data_source_ids = resolve_data_source_ids(conn, datasource_name, requested_data_source_ids)
            summary = export_table_schema(conn, output_dir, data_source_ids=data_source_ids, table_ids=table_ids)
    except ValueError as error:
        print(str(error), file=sys.stderr)
        return 2
    report_schema_diagnostics(summary["diagnostics"], lambda message: print(message, file=sys.stderr, flush=True))
    result = {"ok": True, **summary, "outputDir": str(output_dir)}
    gusen_hub.append_pull_log(
        "database",
        "manual",
        {
            "dataSourceIds": data_source_ids,
            "tableIds": table_ids,
            "exported_table_count": summary.get("exported_table_count", 0),
            "outputDir": str(output_dir),
        },
        payload={"datasource": datasource_name, "dataSourceIds": data_source_ids, "tableIds": table_ids},
        result=result,
        ok=True,
    )
    print(json.dumps(result, ensure_ascii=False))


if __name__ == "__main__":
    sys.exit(main())
