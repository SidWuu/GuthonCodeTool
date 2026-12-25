#!/usr/bin/env python3
"""Export the current API workspace's derived source and call indexes."""

import argparse
from contextlib import closing
import json

from common import gusen_hub
from common.persistence import atomic_text
from providers.api import index


def _table(title, headers, rows):
    def cell(value):
        return (
            str(value if value is not None else "")
            .replace("|", "\\|")
            .replace("\r", " ")
            .replace("\n", " ")
        )

    return "\n".join(
        [
            "# " + title,
            "",
            "| " + " | ".join(headers) + " |",
            "| " + " | ".join(["---"] * len(headers)) + " |",
            *("| " + " | ".join(cell(value) for value in row) + " |" for row in rows),
            "",
        ]
    )


def collect_workspace_source_stats(workspace, *, source_types=None, system_ids=None, data_source_ids=None):
    """Collect structured source/call/inheritance/diagnostic stats across API, SVN, and DATABASE."""
    mode = workspace.get("sourceMode", "api")
    scope = workspace["workspaceKey"] if mode == "api" else workspace["scopeId"]
    if mode == "api":
        conn_cm = closing(index._connection(workspace))
    else:
        from common import legacy_source

        conn_cm = legacy_source.index_connection(workspace, action="source-stats")
    st_filter = set(source_types) if source_types else None
    sys_filter = set(system_ids) if system_ids else None
    ds_filter = set(data_source_ids) if data_source_ids else None
    with conn_cm as conn:
        gen_row = conn.execute(
            "SELECT state_value FROM gusen_sync_state WHERE state_key IN ('generation', 'source_transaction_id') LIMIT 1"
        ).fetchone()
        generation = str(gen_row[0]) if gen_row and gen_row[0] else ""
        cols = {row[1] for row in conn.execute("PRAGMA table_info(gusen_source_record)").fetchall()}
        diag_col = "diagnostic" if "diagnostic" in cols else "'' AS diagnostic"
        path_col = "source_path" if "source_path" in cols else "local_path AS source_path"
        rows = conn.execute(
            f"""SELECT source_table, source_id, source_alias_id, fun_id, source_name,
                       system_id, data_source_id, {path_col}, status, {diag_col}
                FROM gusen_source_record WHERE scope_id=?""",
            (scope,),
        ).fetchall()
        filtered = [
            r for r in rows
            if (not st_filter or r["source_table"] in st_filter)
            and (not sys_filter or (r["system_id"] or "") in sys_filter)
            and (not ds_filter or (r["data_source_id"] or "") in ds_filter)
        ]
        by_type, by_system, by_ds, by_status = {}, {}, {}, {}
        inherited_count = 0
        for r in filtered:
            st = str(r["source_table"] or "")
            by_type[st] = by_type.get(st, 0) + 1
            if st.endswith("-inherit"):
                inherited_count += 1
            sy = str(r["system_id"] or "")
            if sy:
                by_system[sy] = by_system.get(sy, 0) + 1
            ds = str(r["data_source_id"] or "")
            if ds:
                by_ds[ds] = by_ds.get(ds, 0) + 1
            status = str(r["status"] or "UNKNOWN")
            by_status[status] = by_status.get(status, 0) + 1
        call_count = conn.execute(
            "SELECT COUNT(*) FROM gusen_invoke_call c JOIN gusen_source_record s ON s.record_id=c.source_record_id WHERE s.scope_id=?",
            (scope,),
        ).fetchone()[0] if conn.execute("SELECT 1 FROM sqlite_master WHERE name='gusen_invoke_call'").fetchone() else 0
        dyn_count = conn.execute(
            "SELECT COUNT(*) FROM gusen_dynamic_call c JOIN gusen_source_record s ON s.record_id=c.source_record_id WHERE s.scope_id=?",
            (scope,),
        ).fetchone()[0] if conn.execute("SELECT 1 FROM sqlite_master WHERE name='gusen_dynamic_call'").fetchone() else 0
    return {
        "ok": True,
        "workspaceKey": workspace["workspaceKey"],
        "sourceMode": mode,
        "indexGeneration": generation,
        "filters": {
            "sourceTypes": sorted(st_filter) if st_filter else [],
            "systemIds": sorted(sys_filter) if sys_filter else [],
            "dataSourceIds": sorted(ds_filter) if ds_filter else [],
        },
        "counts": {
            "sources": len(filtered),
            "calls": int(call_count),
            "dynamicCalls": int(dyn_count),
            "inherited": inherited_count,
            "diagnostics": sum(v for k, v in by_status.items() if k != "OK"),
        },
        "bySourceType": by_type,
        "bySystemId": by_system,
        "byDataSourceId": by_ds,
        "byStatus": by_status,
    }


def export(workspace, *, source_types=None, system_ids=None, data_source_ids=None):
    scope = workspace["workspaceKey"]
    out = workspace["contextDir"]
    st_filter = set(source_types) if source_types else None
    sys_filter = set(system_ids) if system_ids else None
    ds_filter = set(data_source_ids) if data_source_ids else None
    with closing(index._connection(workspace)) as conn:
        generation = conn.execute(
            "SELECT state_value FROM gusen_sync_state WHERE state_key='generation'"
        ).fetchone()[0]
        sources = [
            r for r in conn.execute(
                """SELECT source_table,source_id,source_alias_id,fun_id,source_name,system_id,data_source_id,source_path,status,diagnostic
                FROM gusen_source_record WHERE scope_id=? ORDER BY source_table,source_alias_id,fun_id,source_path""",
                (scope,),
            ).fetchall()
            if (not st_filter or r["source_table"] in st_filter)
            and (not sys_filter or (r["system_id"] or "") in sys_filter)
            and (not ds_filter or (r["data_source_id"] or "") in ds_filter)
        ]
        calls = conn.execute(
            """SELECT s.source_table,s.source_id,s.source_alias_id,s.fun_id,s.source_path,c.json_path,c.line_no,c.invoke_type,c.target_alias_id,c.target_fun_id
            FROM gusen_invoke_call c JOIN gusen_source_record s ON s.record_id=c.source_record_id WHERE s.scope_id=?
            ORDER BY s.source_path,c.json_path,c.line_no""",
            (scope,),
        ).fetchall()
        dynamic = conn.execute(
            """SELECT s.source_table,s.source_id,s.source_alias_id,s.fun_id,s.source_path,c.json_path,c.line_no,c.reason,c.invoke_expr
            FROM gusen_dynamic_call c JOIN gusen_source_record s ON s.record_id=c.source_record_id WHERE s.scope_id=?
            ORDER BY s.source_path,c.json_path,c.line_no""",
            (scope,),
        ).fetchall()
    stats = collect_workspace_source_stats(
        workspace, source_types=source_types, system_ids=system_ids, data_source_ids=data_source_ids
    )
    files = {
        "source-stats.md": _table(
            "源码统计摘要",
            ["维度", "项", "数量"],
            [
                *[("源码类型", k, v) for k, v in sorted(stats["bySourceType"].items())],
                *[("系统", k, v) for k, v in sorted(stats["bySystemId"].items())],
                *[("数据源", k, v) for k, v in sorted(stats["byDataSourceId"].items())],
                *[("状态", k, v) for k, v in sorted(stats["byStatus"].items())],
            ],
        ),
        "source-index.md": _table(
            "源码索引",
            [
                "类型",
                "源码 ID",
                "别名",
                "函数",
                "名称",
                "系统",
                "数据源",
                "路径",
                "状态",
                "诊断",
            ],
            sources,
        ),
        "invoke-index.md": _table(
            "调用索引",
            [
                "来源类型",
                "源码 ID",
                "来源别名",
                "来源函数",
                "路径",
                "节点",
                "行号",
                "调用类型",
                "目标别名",
                "目标函数",
            ],
            calls,
        ),
        "dynamic-invoke-points.md": _table(
            "动态调用点",
            [
                "来源类型",
                "源码 ID",
                "来源别名",
                "来源函数",
                "路径",
                "节点",
                "行号",
                "原因",
                "表达式",
            ],
            dynamic,
        ),
    }
    for name, text in files.items():
        atomic_text(out / name, text)
    partial = sum(row["status"] != "OK" for row in sources)
    return {
        "ok": True,
        "workspaceKey": scope,
        "indexGeneration": generation,
        "complete": partial == 0,
        "partialSourceCount": partial,
        "files": [str(out / name) for name in files],
        "counts": {
            "sources": len(sources),
            "calls": len(calls),
            "dynamicCalls": len(dynamic),
            "inherited": stats["counts"]["inherited"],
            "diagnostics": stats["counts"]["diagnostics"],
        },
        "stats": stats,
    }


def main(args=None, workspace=None):
    parser = argparse.ArgumentParser()
    parser.add_argument("--workspace")
    parser.add_argument("--source-types", nargs="*", default=None)
    parser.add_argument("--system-ids", nargs="*", default=None)
    parser.add_argument("--data-source-ids", nargs="*", default=None)
    parsed = parser.parse_args(args)
    if workspace is None:
        workspace = gusen_hub.resolve_workspace(
            gusen_hub.load_config(), parsed.workspace
        )
    result = export(
        workspace,
        source_types=parsed.source_types,
        system_ids=parsed.system_ids,
        data_source_ids=parsed.data_source_ids,
    )
    print(json.dumps(result, ensure_ascii=False))
    return result


if __name__ == "__main__":
    main()
