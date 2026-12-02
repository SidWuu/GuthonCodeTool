#!/usr/bin/env python3
"""Export Gushen system scripts directly from platform metadata."""

from __future__ import annotations

import argparse
import hashlib
import json
import re
import sys
from pathlib import Path

from common import legacy_source as gusen_hub
from providers.database.export_table_schema_sql import normalize_data_source_ids
from common.database_exports._export_common import normalize_values, write_json, write_source


STANDARD_TYPES = {
    10: ("系统启动初始化脚本", "js"),
    11: ("用户登录初始化脚本", "js"),
    20: ("系统私有JAVASCRIPT", "js"),
    30: ("系统私有CSS脚本", "css"),
    31: ("系统私有H5CSS脚本", "css"),
}
SYSTEM_SCRIPT_MAPPING_KEYS = (
    "system_table_name",
    "source_table_name",
    "system_id_field",
    "script_system_id_field",
    "system_name_field",
    "system_alias_id_field",
    "data_source_id_field",
    "script_type_field",
    "content_field",
    "product_content_field",
    "last_update_field",
    "check_out_user_id_field",
    "check_out_date_field",
    "check_in_date_field",
    "is_product_field",
    "description_field",
)
IDENTIFIER = re.compile(r"^[A-Za-z_][A-Za-z0-9_]*$")


def resolve_output_dir(base_dir=None, requested=None, config=None):
    if requested:
        return Path(requested)
    config = config or gusen_hub.load_config()
    return gusen_hub.resolve_workspace(config)["readonlyDir"]


def resolve_workcopy_dir(config=None):
    config = config or gusen_hub.load_config()
    workspace = gusen_hub.resolve_workspace(config)
    if workspace.get("databaseCheckout"):
        raise ValueError("DATABASE 系统脚本已在 checkout 下供只读查看")
    return workspace["workcopyDir"]


def normalize_script_types(value):
    return [int(item) for item in normalize_values(value)]


def select_configured_ids(configured, requested, label):
    outside = [item for item in requested if item not in configured]
    if outside:
        raise ValueError(f"{label} are outside configured mappings: {','.join(outside)}")
    return requested or configured


def resolve_export_scope(conn, config, datasource_name, data_source_ids=None, system_ids=None):
    scope = gusen_hub.resolve_system_scope(conn, config, datasource_name)
    return (
        select_configured_ids(
            normalize_data_source_ids(scope.get("data_source_ids")),
            normalize_data_source_ids(data_source_ids),
            "Data source IDs",
        ),
        select_configured_ids(
            normalize_values(scope.get("system_ids")),
            normalize_values(system_ids),
            "System IDs",
        ),
    )


def system_script_mapping(config):
    mapping = ((config.get("source_tables") or {}).get("source_tables") or {}).get("system_script") or {}
    missing = [key for key in SYSTEM_SCRIPT_MAPPING_KEYS if not mapping.get(key)]
    if missing:
        raise ValueError(f"Missing source_tables.system_script fields: {','.join(missing)}")
    invalid = [key for key in SYSTEM_SCRIPT_MAPPING_KEYS if not IDENTIFIER.fullmatch(str(mapping[key]))]
    if invalid:
        raise ValueError(f"Invalid source_tables.system_script identifiers: {','.join(invalid)}")
    return mapping


def quoted(mapping, key, database_type="mysql"):
    if database_type == "postgresql":
        return mapping[key]
    return f"`{mapping[key]}`"


def fetch_systems(conn, mapping, data_source_ids, system_ids=None, database_type="mysql"):
    ids = normalize_data_source_ids(data_source_ids)
    placeholders = ", ".join(["%s"] * len(ids))
    selected = normalize_values(system_ids)
    params = list(ids)
    system_filter = ""
    if selected:
        system_filter = f" AND {quoted(mapping, 'system_id_field', database_type)} IN ({', '.join(['%s'] * len(selected))})"
        params.extend(selected)
    with conn.cursor() as cur:
        cur.execute(
            f"SELECT {quoted(mapping, 'system_id_field', database_type)} AS system_id, "
            f"{quoted(mapping, 'system_name_field', database_type)} AS system_name, "
            f"{quoted(mapping, 'system_alias_id_field', database_type)} AS system_alias_id, "
            f"{quoted(mapping, 'data_source_id_field', database_type)} AS data_source_id "
            f"FROM {quoted(mapping, 'system_table_name', database_type)} "
            f"WHERE {quoted(mapping, 'data_source_id_field', database_type)} IN ({placeholders}){system_filter}",
            tuple(params),
        )
        return list(cur.fetchall())


def fetch_scripts(conn, mapping, system_ids, script_types=None, database_type="mysql"):
    ids = normalize_values(system_ids)
    if not ids:
        return []
    placeholders = ", ".join(["%s"] * len(ids))
    selected_types = normalize_script_types(script_types)
    params = list(ids)
    type_filter = ""
    if selected_types:
        type_filter = f" AND {quoted(mapping, 'script_type_field', database_type)} IN ({', '.join(['%s'] * len(selected_types))})"
        params.extend(selected_types)
    with conn.cursor() as cur:
        cur.execute(
            f"SELECT {quoted(mapping, 'script_type_field', database_type)} AS script_type, "
            f"{quoted(mapping, 'script_system_id_field', database_type)} AS system_id, "
            f"{quoted(mapping, 'content_field', database_type)} AS source, "
            f"{quoted(mapping, 'last_update_field', database_type)} AS last_update, "
            f"{quoted(mapping, 'check_out_user_id_field', database_type)} AS check_out_user_id, "
            f"{quoted(mapping, 'check_out_date_field', database_type)} AS check_out_date, "
            f"{quoted(mapping, 'check_in_date_field', database_type)} AS check_in_date, "
            f"{quoted(mapping, 'product_content_field', database_type)} AS product_source, "
            f"{quoted(mapping, 'is_product_field', database_type)} AS is_product, "
            f"{quoted(mapping, 'description_field', database_type)} AS description "
            f"FROM {quoted(mapping, 'source_table_name', database_type)} "
            f"WHERE {quoted(mapping, 'script_system_id_field', database_type)} IN ({placeholders}){type_filter}",
            tuple(params),
        )
        return list(cur.fetchall())


def script_info(script_type):
    value = int(script_type)
    if value in STANDARD_TYPES:
        return STANDARD_TYPES[value]
    if 10000 <= value < 20000:
        return "系统私有CSS脚本", "css"
    if value >= 20000:
        return "系统私有JAVASCRIPT", "js"
    return f"脚本类型{value}", "js"


def resolve_script(row, extension):
    source = str(row.get("source") or "")
    product_source = str(row.get("product_source") or "")
    if gusen_hub.INHERIT_MARKER.search(source):
        return gusen_hub._resolve_inherited_script(source, product_source), "PRODUCT"
    if not source and product_source:
        return product_source, "PRODUCT"
    if extension == "js" and source and product_source:
        return product_source.rstrip("\r\n") + "\n" + source.lstrip("\r\n"), "CURRENT"
    return source, "CURRENT"



def script_dir_name(script_type, script_type_name, script_description):
    parts = [str(script_type), script_type_name, str(script_description or "").strip()]
    return gusen_hub.path_part("-".join(part for part in parts if part))


def migrate_script_dir(parent, script_type, target, removed=None):
    if target.exists() or not parent.exists():
        return
    for candidate in parent.iterdir():
        meta_path = candidate / "meta.json"
        if not candidate.is_dir() or not meta_path.exists():
            continue
        try:
            metadata = json.loads(meta_path.read_text(encoding="utf-8"))
        except (OSError, json.JSONDecodeError):
            continue
        if int(metadata.get("scriptType") or 0) == script_type:
            if removed is not None:
                from common.database_sync_receipts import file_stamp

                for path in (meta_path, candidate / Path(str(metadata.get("sourceFile") or "")).name):
                    if path.is_file() and path.resolve() == path:
                        removed[path] = (file_stamp(path.lstat()), None, None)
            candidate.rename(target)
            return True


def change_key(source, row):
    digest = hashlib.sha256()
    digest.update(source.encode("utf-8"))
    digest.update(b"\0")
    digest.update(str(row.get("last_update") or "").encode("utf-8"))
    digest.update(b"\0")
    digest.update(str(row.get("check_in_date") or "").encode("utf-8"))
    digest.update(b"\0")
    digest.update(str(row.get("check_out_date") or "").encode("utf-8"))
    return f"SHA256:{digest.hexdigest()}"


def export_system_scripts(
    conn,
    output_dir=None,
    data_source_ids=None,
    system_ids=None,
    script_types=None,
    workcopy_dir=None,
    config=None,
):
    config = config or gusen_hub.load_config()
    output_dir = Path(output_dir) if output_dir is not None else resolve_output_dir(config=config)
    data_source_ids = normalize_data_source_ids(data_source_ids)
    if not data_source_ids:
        raise ValueError("data_source_ids is required")
    system_ids = normalize_values(system_ids)
    script_types = normalize_script_types(script_types)
    mapping = system_script_mapping(config)
    workspace = gusen_hub.resolve_workspace(config)
    checkout = workspace.get("databaseCheckout") and output_dir == workspace["checkoutPath"]
    database_type = str(workspace["datasource"].get("type") or "mysql").lower()
    database_type = "postgresql" if database_type in {"postgres", "postgresql"} else "mysql"

    systems = fetch_systems(conn, mapping, data_source_ids, system_ids, database_type)
    system_by_id = {str(row.get("system_id") or ""): row for row in systems if row.get("system_id")}
    missing_system_ids = [system_id for system_id in system_ids if system_id not in system_by_id]
    if missing_system_ids:
        raise ValueError(f"System IDs are outside configured mappings: {','.join(missing_system_ids)}")
    scripts = fetch_scripts(conn, mapping, system_by_id, script_types, database_type)
    if script_types and not scripts:
        raise ValueError(f"System script source not found. script_types={','.join(map(str, script_types))}")
    if workcopy_dir and (len(system_ids) != 1 or len(script_types) != 1):
        raise ValueError("workcopy export requires exactly one system_id and one script_type")

    exported = 0
    git_added = 0
    work_copy_paths = []
    work_copy_actions = []
    diff_check = (config.get("sync", {}).get("rules") or {}).get("pull_diff_check", True)
    for row in sorted(scripts, key=lambda item: (str(item.get("system_id") or ""), int(item.get("script_type") or 0))):
        system_id = str(row.get("system_id") or "")
        script_type = int(row.get("script_type") or 0)
        system = system_by_id.get(system_id)
        if not system or not script_type:
            continue
        script_type_name, extension = script_info(script_type)
        description = str(row.get("description") or "").strip()
        system_name = gusen_hub.path_part(system.get("system_name") or system_id)
        relative_dir = Path(system_name) / "scripts" / script_dir_name(script_type, script_type_name, description)
        script_dir = output_dir / relative_dir
        versions = {}
        moved = migrate_script_dir(script_dir.parent, script_type, script_dir, versions if checkout else None)
        script_dir.mkdir(parents=True, exist_ok=True)
        source, source_origin = resolve_script(row, extension)
        source_change_key = change_key(source, row)
        source_file = f"source.{extension}"
        new_paths = [path for path in (script_dir / source_file, script_dir / "meta.json") if not path.exists()]
        source_written = write_source(script_dir / source_file, source)
        source_composition = source_origin
        if source_origin == "CURRENT" and extension == "js" and row.get("source") and row.get("product_source"):
            source_composition = "MIXED"
        metadata = {
            "sourceTable": mapping["source_table_name"],
            "systemId": system_id,
            "systemName": system.get("system_name"),
            "systemAliasId": system.get("system_alias_id"),
            "dataSourceId": system.get("data_source_id"),
            "scriptType": script_type,
            "scriptTypeName": script_type_name,
            "scriptDescription": description,
            "isProduct": row.get("is_product"),
            "sourceOrigin": source_origin,
            "sourceComposition": source_composition,
            "sourceContentHash": hashlib.sha256((script_dir / source_file).read_bytes()).hexdigest(),
            "sourceFile": source_file,
            "lastUpdate": str(row.get("last_update") or ""),
            "checkOutUserId": row.get("check_out_user_id"),
            "checkOutDate": str(row.get("check_out_date") or ""),
            "checkInDate": str(row.get("check_in_date") or ""),
            "changeKey": source_change_key,
            "status": "OK" if source else "EMPTY_CONTENT",
        }
        metadata_written = write_json(script_dir / "meta.json", metadata)
        if checkout:
            from common.database_sync_receipts import file_version, record_versions

            for path, written in ((script_dir / source_file, source_written), (script_dir / "meta.json", metadata_written)):
                if moved or written:
                    versions[path] = file_version(path)
            record_versions(workspace, versions)
        git_added += gusen_hub._auto_add_work_copy(config, script_dir, generated_paths=new_paths)["gitAdded"]
        if workcopy_dir:
            target = Path(workcopy_dir) / relative_dir
            migrate_script_dir(target.parent, script_type, target)
            work_copy_row = {
                **metadata,
                "workspaceKey": gusen_hub.resolve_workspace(config)["workspaceKey"],
                "source_table": "system-script",
                "source_id": system_id,
                "source_alias_id": system_id,
                "fun_id": str(script_type),
                "source_name": description or script_type_name,
                "change_key": source_change_key,
            }
            result = gusen_hub._prepare_work_copy(
                script_dir, target, work_copy_row, source_change_key, diff_check=diff_check
            )
            result.update(gusen_hub._auto_add_work_copy(config, target))
            git_added += result["gitAdded"]
            work_copy_paths.append(str(target))
            work_copy_actions.append(result["action"])
        exported += 1

    return {
        "system_count": len(system_by_id),
        "system_script_count": len(scripts),
        "exported_system_script_count": exported,
        "data_source_ids": data_source_ids,
        "system_ids": system_ids,
        "script_types": script_types,
        "work_copy_paths": work_copy_paths,
        "work_copy_actions": work_copy_actions,
        "git_added": git_added,
    }


def main(argv=None):
    parser = argparse.ArgumentParser(description="Export Gushen system scripts directly from platform metadata.")
    parser.add_argument("--workspace")
    parser.add_argument("--datasource", help="Datasource override. Defaults to the selected workspace datasource.")
    parser.add_argument(
        "--output-dir",
        help="Output directory override. Defaults to the selected DATABASE checkout.",
    )
    parser.add_argument(
        "--data-source-ids",
        help="Comma-separated data source IDs. Defaults to the workspace system aliases.",
    )
    parser.add_argument("--system-ids", help="Comma-separated system IDs. Defaults to all configured systems.")
    parser.add_argument("--script-types", help="Comma-separated script type list. Defaults to all scripts in selected systems.")
    parser.add_argument("--workcopy", action="store_true", help="Create or refresh a workcopy for one selected system script.")
    parser.add_argument("--self-test", action="store_true")
    args = parser.parse_args(argv)
    if args.self_test:
        source, origin = resolve_script(
            {"source": "const project = true;", "product_source": "const product = true;\n", "is_product": 1},
            "js",
        )
        assert source == "const product = true;\nconst project = true;"
        assert origin == "CURRENT"
        assert select_configured_ids(["SYS-1", "SYS-2"], [], "System IDs") == ["SYS-1", "SYS-2"]
        assert select_configured_ids(["SYS-1", "SYS-2"], ["SYS-2"], "System IDs") == ["SYS-2"]
        try:
            select_configured_ids(["SYS-1"], ["SYS-2"], "System IDs")
            raise AssertionError("out-of-scope system must fail")
        except ValueError:
            pass
        print("system-script exporter self-test: ok")
        return 0

    requested_ids = normalize_data_source_ids(args.data_source_ids) if args.data_source_ids else []
    system_ids = normalize_values(args.system_ids)
    script_types = normalize_script_types(args.script_types)
    config = gusen_hub.load_config()
    if args.workspace:
        gusen_hub.set_workspace(args.workspace)
    output_dir = resolve_output_dir(requested=args.output_dir, config=config)
    datasource_name, datasource = gusen_hub.resolve_datasource(config, args.datasource)
    try:
        with gusen_hub.db_connect(datasource) as conn:
            data_source_ids, system_ids = resolve_export_scope(
                conn,
                config,
                datasource_name,
                requested_ids,
                system_ids,
            )
            summary = export_system_scripts(
                conn,
                output_dir,
                data_source_ids,
                system_ids,
                script_types,
                resolve_workcopy_dir(config) if args.workcopy else None,
                config,
            )
    except ValueError as error:
        print(str(error), file=sys.stderr)
        return 2

    result = {"ok": True, **summary, "outputDir": str(output_dir)}
    gusen_hub.append_pull_log(
        "system-scripts",
        "manual",
        {
            "dataSourceIds": data_source_ids,
            "systemIds": system_ids,
            "scriptTypes": script_types,
            "exported_system_script_count": summary["exported_system_script_count"],
            "workCopyPaths": summary["work_copy_paths"],
            "outputDir": str(output_dir),
        },
        payload={
            "datasource": datasource_name,
            "dataSourceIds": data_source_ids,
            "systemIds": system_ids,
            "scriptTypes": script_types,
        },
        result=result,
        ok=True,
    )
    print(json.dumps(result, ensure_ascii=False))
    return 0


if __name__ == "__main__":
    sys.exit(main())
