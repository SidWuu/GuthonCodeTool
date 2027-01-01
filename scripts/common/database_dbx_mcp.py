"""Short-lived, local DBX stdio client for explicit read-only requests.

The user's DBX service owns credentials and access policy. Never accept a program,
arguments, MCP method or arbitrary tool name from a workspace or from stdin.
"""
from __future__ import annotations

import asyncio
import json
import os
from contextlib import suppress
from decimal import Decimal
from pathlib import Path

from common import database_dbx as dbx
from common import database_readonly as readonly
from common import database_test_artifacts as artifacts
from common.database_readonly import DatabaseReadonlyError as Error

LIST = "dbx_list_connections"
QUERY = "dbx_query"
MAX_RESPONSE_BYTES = 8 * 1024 * 1024
REQUEST_TIMEOUT = 55


class DbxClient:
    def __init__(self, process):
        self.process = process
        self.sequence = 0
        self.tools = set()

    async def request(self, method, params=None):
        message = {"jsonrpc": "2.0", "method": method, "params": params or {}}
        notification = method == "notifications/initialized"
        if not notification:
            self.sequence += 1
            message["id"] = self.sequence
        self.process.stdin.write((json.dumps(message, ensure_ascii=False) + "\n").encode())
        await self.process.stdin.drain()
        if notification:
            return
        for _ in range(32):
            line = await self.process.stdout.readline()
            if not line:
                raise Error("DBX_DISCONNECTED", "DBX MCP 已退出，请检查本机 DBX 的 MCP 设置")
            response = json.loads(line, parse_float=Decimal)
            if not isinstance(response, dict) or response.get("jsonrpc") != "2.0":
                break
            if "id" not in response and str(response.get("method", "")).startswith("notifications/"):
                continue
            if type(response.get("id")) is not int or response["id"] != self.sequence:
                break
            if "error" in response:
                raise Error("DBX_MCP_ERROR", "DBX MCP 拒绝了请求，请检查版本及 MCP 访问范围")
            if isinstance(response.get("result"), dict):
                return response["result"]
            break
        raise Error("DBX_PROTOCOL_ERROR", "DBX MCP 回执格式或请求编号不匹配")

    async def initialize(self):
        info = await self.request("initialize", {
            "protocolVersion": "2025-06-18", "capabilities": {},
            "clientInfo": {"name": "GuthonCodeTool", "version": "1"},
        })
        if info.get("protocolVersion") not in {"2024-11-05", "2025-03-26", "2025-06-18", "2025-11-25"}:
            raise Error("DBX_PROTOCOL_ERROR", "DBX MCP 协议版本不兼容，请检查本机服务版本")
        if (info.get("serverInfo") or {}).get("name") not in {"dbx", "dbx-mcp"}:
            raise Error("DBX_PROTOCOL_ERROR", "程序没有返回 DBX MCP 服务身份")
        await self.request("notifications/initialized")
        cursor = None
        for _ in range(10):
            page = await self.request("tools/list", {"cursor": cursor} if cursor else {})
            self.tools.update(item["name"] for item in page["tools"])
            cursor = page.get("nextCursor")
            if not cursor or {LIST, QUERY} <= self.tools:
                return
        raise Error("DBX_PROTOCOL_ERROR", "DBX MCP 工具清单分页异常")

    async def call(self, name, arguments):
        if name not in {LIST, QUERY} or name not in self.tools:
            raise Error("DBX_TOOL_UNAVAILABLE", "请在 DBX 设置 → MCP 中允许连接清单和 dbx_query 只读查询，或更新 DBX MCP")
        result = await self.request("tools/call", {"name": name, "arguments": arguments})
        if result.get("isError"):
            # Error text can contain connection notes, SQL and bound values.
            raise Error("DBX_QUERY_FAILED", f"{name} 执行失败，请检查 DBX 的连接授权、驱动和查询条件")
        if not isinstance(result.get("structuredContent"), dict):
            raise Error("RESULT_UNSUPPORTED", "DBX MCP 未返回结构化结果，请更新本机 dbx-mcp")
        return result["structuredContent"]


async def _with_client(operation):
    binary = Path.home() / ".dbx" / "bin" / ("dbx-mcp.exe" if os.name == "nt" else "dbx-mcp")
    if not binary.is_file():
        raise Error("CONNECTOR_UNAVAILABLE", "未找到本机 ~/.dbx/bin/dbx-mcp。可直接选「数据库查询与验证」配置内置连接，或先安装 DBX 原生 MCP 服务")
    if os.environ.get("DBX_WEB_URL"):
        raise Error("CONNECTOR_UNAVAILABLE", "此入口仅支持本机 DBX，请在已授权的客户端使用远程 DBX MCP")
    process = await asyncio.create_subprocess_exec(
        str(binary), cwd=str(binary.parent), stdin=asyncio.subprocess.PIPE,
        stdout=asyncio.subprocess.PIPE, stderr=asyncio.subprocess.DEVNULL,
        limit=MAX_RESPONSE_BYTES, env={**os.environ, "DBX_MCP_ALLOW_WRITES": "0"},
        creationflags=0x08000000 if os.name == "nt" else 0,
    )

    async def invoke():
        client = DbxClient(process)
        await client.initialize()
        return await operation(client)

    async def drain_after_kill():
        while await process.stdout.read(65536):
            continue
        await process.wait()

    try:
        return await asyncio.wait_for(invoke(), timeout=REQUEST_TIMEOUT)
    finally:
        process.stdin.close()
        try:
            await asyncio.wait_for(process.wait(), timeout=1)
        except asyncio.TimeoutError:
            if process.returncode is None:
                # A concurrent exit is fine. In either case require EOF and a reaped child below.
                with suppress(ProcessLookupError):
                    process.kill()
            await asyncio.wait_for(drain_after_kill(), timeout=2)


def run_local(operation):
    try:
        return asyncio.run(_with_client(operation))
    except asyncio.TimeoutError as error:
        raise Error("DBX_TIMEOUT", "DBX MCP 超时，已停止本次排查") from error
    except artifacts.ArtifactError:
        raise
    except (ValueError, TypeError, KeyError, AttributeError) as error:
        raise Error("DBX_PROTOCOL_ERROR", "DBX MCP 返回无效或过大的结构化数据") from error
    except OSError as error:
        raise Error("CONNECTOR_UNAVAILABLE", "无法运行本机 dbx-mcp，请检查安装与执行权限") from error


async def connections(client):
    """Project known public fields only. DBX notes never leave the adapter."""
    entries = (await client.call(LIST, {})).get("connections")
    if not isinstance(entries, list):
        raise Error("DBX_PROTOCOL_ERROR", "DBX MCP 连接清单格式无效")
    public = []
    for item in entries:
        if not isinstance(item, dict) or not isinstance(item.get("id"), str) or not item["id"]:
            raise Error("DBX_PROTOCOL_ERROR", "DBX MCP 连接缺少唯一标识")
        row = {"connectionId": item["id"], "engine": item.get("db_type"),
               "name": item.get("name", ""), "host": item.get("host"), "port": item.get("port"),
               "database": item.get("database") or ""}
        if not all(isinstance(row[key], str) for key in ("name", "database", "engine")):
            raise Error("DBX_PROTOCOL_ERROR", "DBX MCP 连接信息不完整")
        public.append(row)
    return [row for row in dbx.parse_metadata(public) if row["engine"] in artifacts.ENGINES]


def normalize(result, max_rows):
    raw = result.get("result")
    if not isinstance(raw, dict):
        raise Error("RESULT_UNSUPPORTED", "DBX MCP 未返回结构化查询结果")
    columns, data = raw.get("columns"), raw.get("rows")
    if (not isinstance(columns, list) or not columns or not all(isinstance(k, str) and k for k in columns)
            or len({k.lower() for k in columns}) != len(columns) or not isinstance(data, list)
            or any(not isinstance(row, list) or len(row) != len(columns) for row in data)):
        raise Error("RESULT_UNSUPPORTED", "DBX 查询列名不唯一或结果行列不匹配，请为列设置唯一别名")
    rows, truncation = readonly._normalize_rows([dict(zip(columns, row)) for row in data], max_rows)
    if raw.get("truncated") or raw.get("has_more") or raw.get("hasMore"):
        truncation = "rows"
    elif raw.get("deferred_large_value_cells") or raw.get("deferredLargeValueCells"):
        truncation = "cell"
    elif truncation == "none" and (raw.get("truncated") is not False or len(data) == max_rows):
        truncation = "unknown"
    return {"columns": columns, "rows": rows, "truncation": truncation}


def verify_identity(result, engine, database, schema):
    if len(result["rows"]) != 1 or result["truncation"] != "none":
        raise Error("ENVIRONMENT_UNVERIFIED", "DBX 身份回执缺失或不完整，未执行业务查询")
    row = {key.lower(): value for key, value in result["rows"][0].items()}
    actual = row.get("database_name")
    if not isinstance(actual, str) or not readonly._database_name_matches(engine, actual, database):
        raise Error("ENVIRONMENT_MISMATCH", "DBX 实际数据库或服务名与目标不符")
    if engine in ("postgresql", "oracle") and str(row.get("schema_name") or "").lower() != (schema or "public").lower():
        raise Error("ENVIRONMENT_MISMATCH", "DBX 实际 schema 与目标不符")
    if engine == "oracle":
        visible = str(row.get("visible_tables", ""))
        if str(row.get("schema_exists")) != "1" or not visible.isdecimal() or int(visible) < 1:
            raise Error("ENVIRONMENT_UNVERIFIED", "Oracle 业务 schema 不存在或没有可见表")


async def execute(client, config, workspace_key, *, action, environment, target_id, payload):
    """Resolve saved targets or a user-selected row, re-read metadata and then verify identity."""
    if action == "list":
        rows = await connections(client)
        return {"connections": [{**row, "connectionDigest": artifacts.digest(row)} for row in rows],
                "queryAvailable": QUERY in client.tools, "executed": False}
    if not isinstance(payload, dict) or environment not in artifacts.ENVIRONMENTS:
        raise Error("CONFIG_INVALID", "请明确选择开发、测试或生产环境")
    query = action == "query"
    allowed = {"sql", "maxRows"} if query else set()
    if not target_id:
        allowed.update({"connectionId", "connectionDigest", "database", "schema"})
    if action == "save":
        allowed.update({"targetId", "makeDefault", "attachToBuiltin"})
    if set(payload) - allowed or action not in {"probe", "query", "save"} or (target_id and action == "save"):
        raise Error("CONFIG_INVALID", "DBX 参数与所选操作不匹配")
    sql, limit = payload.get("sql", ""), payload.get("maxRows", readonly.MAX_ROWS)
    if query and (not isinstance(sql, str) or not sql.strip() or len(sql) > 65536):
        raise Error("QUERY_INVALID", "请提供单条有范围的 SELECT，最多 65536 字符")
    if type(limit) is not int or not 1 <= limit <= readonly.MAX_ROWS:
        raise Error("QUERY_INVALID", "maxRows 必须为 1..100")
    targets = config.get("databaseTests", {}).get(workspace_key, {}).get("targets", [])
    if target_id:
        target, _ = artifacts.resolve_diagnosis_target(config, workspace_key, environment=environment, target_id=target_id)
        connection_id = target.get("connectionId")
    else:
        connection_id = payload.get("connectionId")
    rows = await connections(client)
    row = next((item for item in rows if item["connectionId"] == connection_id), None)
    if not row:
        raise Error("BINDING_MISSING", "DBX 已无此授权连接，请刷新后重新选择")
    if target_id:
        identity = config["expectedIdentities"][target["expectedIdentityRef"]]
        if (row["engine"], f"{row['host']}:{row['port']}".lower()) != (identity["engine"], identity["endpoint"].lower()):
            raise Error("ENVIRONMENT_MISMATCH", "DBX 引擎或端点已变更，请核对项目连接")
        database, schema = target["database"], target.get("schema", "")
    else:
        if payload.get("connectionDigest") != artifacts.digest(row):
            raise Error("ENVIRONMENT_MISMATCH", "DBX 连接清单已变化，请重新选择连接")
        database, schema = payload.get("database") or row["database"], payload.get("schema", "")
        if not isinstance(database, str) or not artifacts.IDENTIFIER.fullmatch(database):
            raise Error("CONFIG_INVALID", "请明确填写有效的数据库或服务名")
        if not isinstance(schema, str) or (schema or row["engine"] == "oracle") and not artifacts.IDENTIFIER.fullmatch(schema):
            raise Error("CONFIG_INVALID", "请明确填写有效的业务 schema")
        for item in targets:
            if item["database"].lower() != database.lower():
                continue
            known = config["expectedIdentities"][item["expectedIdentityRef"]]
            same_endpoint = (known["engine"] == row["engine"]
                             and known["endpoint"].lower() == f"{row['host']}:{row['port']}".lower())
            if (same_endpoint or item.get("connectionId") == connection_id) and item["environment"] != environment:
                raise Error("ENVIRONMENT_MISMATCH", "此数据库已登记在其他环境，请核对后再选择")
            if item.get("connectionId") == connection_id:
                raise Error("BINDING_AMBIGUOUS", "此 DBX 连接和库已有项目登记，请选择已保存的目标")
        target = {"database": database, "schema": schema, "validationScope": "diagnosis-only"}
    if row["database"] and row["database"] != database:
        raise Error("ENVIRONMENT_MISMATCH", "DBX 清单中的数据库与所选目标不一致")
    engine = row["engine"]
    artifacts.query_schema(target, engine)
    if action == "save":
        identifier = payload.get("targetId")
        attach = payload.get("attachToBuiltin", False)
        if not isinstance(identifier, str) or not identifier or type(attach) is not bool:
            raise Error("CONFIG_INVALID", "请提供准确的目标标识和绑定方式")
        existing = next((item for item in targets if item["id"] == identifier), None)
        if attach:
            selected = {"engine": engine, "endpoint": f"{row['host']}:{row['port']}",
                        "database": database, "schema": schema}
            if (not existing or not existing.get("connectionRef") or existing.get("connectionId")
                    or existing.get("validationScope") != "diagnosis-only" or existing["environment"] != environment
                    or payload.get("makeDefault", False) is not False
                    or not artifacts.same_database(config["expectedIdentities"][existing["expectedIdentityRef"]], selected)):
                raise Error("ENVIRONMENT_MISMATCH", "只能关联同一环境、同一地址、库和 schema 的内置只读目标")
        elif existing:
            raise Error("CONFIG_CHANGED", "请选择新的目标标识，不覆盖已登记连接")
    if query:
        try:
            sql = dbx.checked_query(engine, target, sql)
        except artifacts.ArtifactError:
            raise
        except ValueError as error:
            raise Error("QUERY_UNSUPPORTED", str(error)) from error
    args = {"connection_id": connection_id, "database": database, "timeout_secs": 20}
    identity = normalize(await client.call(QUERY, {**args, "sql": dbx.identity_sql(engine, target), "max_rows": 10}), 10)
    verify_identity(identity, engine, database, schema)
    result = {"environment": environment, "targetId": target_id, "connector": "dbx",
              "database": database, "schema": schema, "identityVerified": True, "executed": False}
    if action == "save":
        source = "dbx-mcp:identity:" + artifacts.digest({"connection": row, "identity": identity})
        definition = {"targetId": identifier, "connectionId": connection_id, "environment": environment,
                      "database": database, "schema": schema, "validationScope": "diagnosis-only",
                      "makeDefault": payload.get("makeDefault", False), "evidenceRef": source}
        result.update(targetId=identifier, binding=(row, definition, source))
    elif query:
        response = await client.call(QUERY, {**args, "sql": sql, "max_rows": limit, "cell_char_limit": readonly.MAX_CELL_CHARS})
        result.update(executed=True, result=normalize(response, limit))
    return result
