"""Markdown documentation export helpers extracted from legacy_source (P1-01)."""

from __future__ import annotations

SOURCE_MODES = {"database", "svn"}


def _write_table(path, title, headers, rows):
    lines = [f"# {title}", "", "| " + " | ".join(headers) + " |", "| " + " | ".join(["---"] * len(headers)) + " |"]
    for row in rows:
        lines.append("| " + " | ".join("" if v is None else str(v).replace("\n", " ") for v in row) + " |")
    path.write_text("\n".join(lines) + "\n", encoding="utf-8")


def export_product_docs(conn, scope_id, workspace):
    out = workspace["contextDir"]
    out.mkdir(parents=True, exist_ok=True)
    rows = conn.execute(
        """
        SELECT * FROM gusen_source_record
        WHERE source_layer='PRODUCT' AND scope_id=?
        ORDER BY source_table, source_alias_id, fun_id
        """,
        (scope_id,),
    ).fetchall()
    _write_table(
        out / "source-index.md",
        "产品源码索引",
        ["类型", "别名", "函数", "名称", "状态", "本地路径"],
        [[r["source_table"], r["source_alias_id"], r["fun_id"], r["source_name"], r["status"], r["local_path"]] for r in rows],
    )
    calls = conn.execute(
        """
        SELECT * FROM gusen_invoke_call_detail
        WHERE source_layer='PRODUCT' AND scope_id=?
        ORDER BY source_table, source_alias_id, fun_id, line_no
        """,
        (scope_id,),
    ).fetchall()
    _write_table(
        out / "invoke-index.md",
        "产品调用索引",
        ["来源类型", "来源别名", "来源函数", "脚本位置", "行号", "调用类型", "目标别名", "目标函数", "置信度"],
        [[c["source_table"], c["source_alias_id"], c["fun_id"], c["json_path"], c["line_no"], c["invoke_type"], c["target_alias_id"], c["target_fun_id"], c["confidence"]] for c in calls],
    )
    dynamic_calls = conn.execute(
        """
        SELECT * FROM gusen_dynamic_call_detail
        WHERE source_layer='PRODUCT' AND scope_id=?
        ORDER BY source_table, source_alias_id, fun_id, line_no
        """,
        (scope_id,),
    ).fetchall()
    _write_table(
        out / "dynamic-invoke-points.md",
        "产品动态调用点",
        ["来源类型", "来源别名", "来源函数", "脚本位置", "行号", "原因", "表达式", "置信度"],
        [[c["source_table"], c["source_alias_id"], c["fun_id"], c["json_path"], c["line_no"], c["reason"], c["invoke_expr"], c["confidence"]] for c in dynamic_calls],
    )


def export_project_docs(conn, project_id, workspace):
    out = workspace["contextDir"]
    out.mkdir(parents=True, exist_ok=True)
    (out / "effective-source-index.md").unlink(missing_ok=True)
    rows = conn.execute(
        "SELECT * FROM gusen_source_record WHERE source_layer='PROJECT' AND project_id=? ORDER BY source_table, source_alias_id, fun_id",
        (project_id,),
    ).fetchall()
    _write_table(
        out / "source-index.md",
        "项目源码索引",
        ["类型", "别名", "函数", "本地路径"],
        [[r["source_table"], r["source_alias_id"], r["fun_id"], r["local_path"]] for r in rows],
    )
    calls = []
    for row in rows:
        calls.extend(
            conn.execute(
                """
                SELECT * FROM gusen_invoke_call_detail
                WHERE source_layer=? AND scope_id=? AND project_id=? AND source_table=? AND source_id=? AND fun_id=?
                ORDER BY source_alias_id, fun_id, line_no
                """,
                (
                    "PROJECT",
                    row["scope_id"],
                    project_id,
                    row["source_table"],
                    row["source_id"],
                    row["fun_id"],
                ),
            ).fetchall()
        )
    _write_table(
        out / "invoke-index.md",
        "项目调用索引",
        ["来源层", "来源类型", "来源别名", "来源函数", "脚本位置", "行号", "调用类型", "目标别名", "目标函数", "置信度"],
        [[c["source_layer"], c["source_table"], c["source_alias_id"], c["fun_id"], c["script_type"], c["line_no"], c["invoke_type"], c["target_alias_id"], c["target_fun_id"], c["confidence"]] for c in calls],
    )


def export_knowledge_readme(conn, index_db, active, workspace, source_mode="database"):
    out = workspace["contextDir"]
    out.mkdir(parents=True, exist_ok=True)
    source_mode = str(source_mode or "database").strip().lower()
    if source_mode not in SOURCE_MODES:
        raise ValueError(f"Unsupported source mode for knowledge README: {source_mode}")
    source_count = conn.execute("SELECT COUNT(*) FROM gusen_source_record").fetchone()[0]
    call_count = conn.execute("SELECT COUNT(*) FROM gusen_invoke_call").fetchone()[0]
    dynamic_count = conn.execute("SELECT COUNT(*) FROM gusen_dynamic_call").fetchone()[0]
    lines = [
        "# 谷神源码知识入口",
        "",
        f"- 当前索引：`{index_db}`",
        f"- 当前工作区：`{active}`",
        f"- 当前源码模式：`{source_mode.upper()}`",
        f"- 生成时统计：源码对象 {source_count}，静态调用 {call_count}，动态调用点 {dynamic_count}",
        "",
        "AI 开发先按问题类型查询有界索引，不读取全量 Markdown 索引，也不直接依赖内部表结构：",
        "",
        "```text",
    ]
    if source_mode == "svn":
        lines.extend(
            [
                f'command + ["svn", "--home", home, "--workspace", "{active}", "--", "facts", "--keyword", "<错误、条件、字段或业务词>"]',
                f'command + ["svn", "--home", home, "--workspace", "{active}", "--", "explain", "--table", "<表名>"]',
                f'command + ["svn", "--home", home, "--workspace", "{active}", "--", "explain", "--bill-type", "<单据类型>", "--data-source-id", "<数据源ID>"]',
            ]
        )
    else:
        lines.extend(
            [
                f'command + ["query", "--home", home, "--workspace", "{active}", "--", "facts", "--keyword", "<错误、条件、字段或业务词>"]',
                f'command + ["query", "--home", home, "--workspace", "{active}", "--", "explain", "--table", "<表名>"]',
                f'command + ["query", "--home", home, "--workspace", "{active}", "--", "explain", "--bill-type", "<单据类型>", "--data-source-id", "<数据源ID>"]',
            ]
        )
    lines.extend(
        [
            f'command + ["query", "--home", home, "--workspace", "{active}", "--", "find", "<对象名、别名或ID>"]',
            f'command + ["query", "--home", home, "--workspace", "{active}", "--", "context", "--source-id", "<source_id>", "--fun", "<fun_id>"]',
            f'command + ["query", "--home", home, "--workspace", "{active}", "--", "callers", "--alias", "<source_alias_id>", "--fun", "<fun_id>"]',
            "```",
            "",
            "其中 `command` 和 `home` 读取自 `var/nexus/tool-runtime.json`；该文件由 Guthon Nexus 按当前发行或调试模式生成。对象名不明确时才用 `find`，共享函数或跨对象影响分析时才补 `context`/`callers`。",
            "",
            "默认只读取首屏结果；仅在证据不足时使用返回的 `continuationToken` 续查。PAGE 行号属于返回的 JSON Pointer 片段，不是原始 JSON 文件行号。索引是静态定位证据，实际修改前仍须按 provider 读取目标源码。",
            "",
            "全量 Markdown 仅在显式运行统一 CLI 的 `export-markdown` 时生成；默认使用上述有界查询。",
        ]
    )
    path = out / "README.md"
    path.write_text("\n".join(lines) + "\n", encoding="utf-8")
    return path
