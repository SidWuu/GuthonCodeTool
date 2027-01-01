#!/usr/bin/env python3
"""Read-only GuthonCodeTool environment checks."""

from __future__ import annotations

import argparse
import importlib
import json
import sys
import hashlib
import uuid
import zipfile
from pathlib import Path
import urllib.request

from common import gusen_hub


EXTENSION_DATA = "plugins/GuthonNexus/gushen-vscode-completion/data"


class DependencyConfigError(ValueError):
    def __init__(self, filename, message):
        super().__init__(message)
        self.filename = filename


def result(name, status, message, **details):
    return {"name": name, "status": status, "message": message, **details}


def _database_requirements(workspaces):
    """Inspect configured capabilities without resolving passwords or opening connections."""
    engines, connections = set(), []
    for workspace in workspaces:
        if workspace['sourceMode'] != 'database':
            continue
        source = workspace.get('datasource') or {}
        configuration = workspace.get('configuration', {})
        if not source:
            filename = 'guthon.json' if configuration.get('format') == 'unified' else ('products.yaml' if workspace['workspaceKey'].startswith('products.') else 'projects.yaml')
            raise DependencyConfigError(filename, f"{workspace['workspaceKey']} 尚未配置 DATABASE 数据源")
        engine = source.get('type') or 'mysql'
        if not isinstance(engine, str):
            raise DependencyConfigError('datasource.yaml', 'DATABASE 数据源类型必须为字符串')
        engine = {'mariadb':'mysql', 'postgres':'postgresql'}.get(engine.strip().lower(), engine.strip().lower())
        if engine not in {'mysql', 'postgresql'}:
            raise DependencyConfigError('datasource.yaml', 'DATABASE 源码模式仅支持 MySQL/PostgreSQL')
        engines.add(engine)
        connections.append(source)
    testing_path = gusen_hub.CONFIG_DIR / "database-testing.yaml"
    from common import config_store
    if testing_path.is_file() or config_store.unified(testing_path.parent.parent):
        from common import database_test_artifacts as artifacts
        try:
            testing = artifacts.load_yaml(testing_path)
            bindings = testing.get("databaseTests", {})
            if not isinstance(bindings, dict):
                raise ValueError("database-testing.yaml 的 databaseTests 必须为对象")
            selected = [bindings[workspace["workspaceKey"]] for workspace in workspaces if workspace["workspaceKey"] in bindings]
            if selected:
                artifacts.validate_config(testing)
                for binding in selected:
                    for target in binding["targets"]:
                        if target.get("connectionRef"):
                            connection = testing["connections"][target["connectionRef"]]
                            engines.add(connection["engine"]); connections.append(connection)
        except (Exception, SystemExit) as error:
            raise DependencyConfigError("database-testing.yaml", str(error)) from error
    credential_required = any(connection.get("credentialRef") and not any(connection.get(key)
                              for key in ("passwordEnv", "passwordFile", "password")) for connection in connections)
    credential_optional = any(connection.get("credentialRef") for connection in connections) and not credential_required
    return engines, credential_required, credential_optional


def run_checks(bridge_port=None, *, workspace_key=""):
    checks = []
    checks.append(
        result(
            "python",
            "PASS" if sys.version_info >= (3, 10) else "FAIL",
            sys.version.split()[0],
            code="PYTHON_RUNTIME", action="runtime", required=True,
        )
    )

    workspaces = None
    from common import config_store
    missing = [] if config_store.unified(gusen_hub.tool_home()) or config_store._legacy_files(gusen_hub.tool_home()) else ["guthon.json"]
    if missing:
        checks.append(result("config", "FAIL", f"missing: {', '.join(missing)}", code="CONFIG_MISSING", action="setup", required=True))
    else:
        try:
            config = gusen_hub.load_config()
            if not isinstance(config, dict) or any(not isinstance(section, dict) for section in config.values()):
                raise ValueError("运行配置的顶层必须为 YAML 对象")
            errors = []
            workspaces = [gusen_hub.resolve_workspace(config, workspace_key)] if workspace_key else gusen_hub.list_workspaces(config, errors=errors)
            if errors:
                raise ValueError("；".join(f"{item['workspaceKey']}: {item['code']}: {item['message']}" for item in errors))
            checks.append(result("config", "PASS", f"workspaces={len(workspaces)}", code="CONFIG_READY", required=True))
        except (Exception, SystemExit) as error:
            workspaces = None
            checks.append(result("config", "FAIL", str(error), code="CONFIG_INVALID", action="config", required=True))

    if workspaces and any(item["sourceMode"] == "svn" for item in workspaces):
        from providers.svn.checkout import client_version

        try:
            version = client_version()
            checks.append(result("svn", "PASS", version, code="SVN_CLIENT_READY", required=True))
        except (OSError, SystemExit) as error:
            checks.append(result("svn", "FAIL", str(error), code="SVN_CLIENT_UNAVAILABLE", action="runtime", required=True))

    missing_drivers = []
    requirements = None
    if workspaces is not None:
        try:
            requirements = _database_requirements(workspaces)
        except (Exception, SystemExit) as error:
            checks.append(result("database-config", "FAIL", str(error), code="DATABASE_CONFIG_INVALID", action="config",
                                 configFile=getattr(error, "filename", ""), required=True))
    if requirements is None:
        checks.append(result("database-readonly", "WARN", "配置尚未通过，数据库依赖范围未确认", code="DEPENDENCIES_UNKNOWN", required=None))
    else:
        engines, credential_required, credential_optional = requirements
        credential_store_ready = True
        for engine, (module, label) in {"mysql": ("pymysql", "MySQL"), "postgresql": ("psycopg", "PostgreSQL"), "oracle": ("oracledb", "Oracle")}.items():
            if engine not in engines:
                continue
            try:
                importlib.import_module(module)
            except Exception:
                missing_drivers.append(label)
        if credential_required or credential_optional:
            try:
                keyring = importlib.import_module("keyring")
                credential_store_ready = float(keyring.get_keyring().priority) > 0
            except Exception:
                credential_store_ready = False
        detail = []
        if missing_drivers:
            detail.append(f"missing drivers: {', '.join(missing_drivers)}")
        if not credential_store_ready:
            detail.append("credential store unavailable" + ("；已配置备用密码来源，凭据尚未核验" if credential_optional else ""))
        if missing_drivers:
            status, code, action = "FAIL", "DRIVER_MISSING", "runtime"
        elif not credential_store_ready:
            status = "FAIL" if credential_required else "WARN"
            code, action = "CREDENTIAL_STORE_UNAVAILABLE", "credentials"
        elif engines:
            status, code, action = "PASS", "DATABASE_DEPENDENCIES", ""
        else:
            status, code, action = "SKIP", "NOT_REQUIRED", ""
        checks.append(result("database-readonly", status, "; ".join(detail) or (
            "已配置的本地数据库驱动可用；尚未验证连接和凭据" if engines else "当前范围未使用内置数据库连接"),
            code=code, action=action, required=bool(engines), engines=sorted(engines)))

    try:
        from guthon_tool import bundled_bytes

        index = json.loads(bundled_bytes(f"{EXTENSION_DATA}/index.json"))
        manual = json.loads(bundled_bytes(f"{EXTENSION_DATA}/manual.json"))
        counts = ", ".join(f"{language}={len(index.get(language, []))}" for language in ("java", "javascript", "sql"))
        checks.append(result("vscode-data", "PASS", f"{counts}, manual={sum(map(len, manual.values()))}", code="VSCODE_DATA_READY", required=True))
    except (OSError, KeyError, ValueError, TypeError) as error:
        checks.append(result("vscode-data", "FAIL", str(error), code="VSCODE_DATA_INVALID", action="runtime", required=True))

    try:
        from common.team_governance import inspect_team_governance

        gov = inspect_team_governance(gusen_hub.tool_home(), workspace_key=workspace_key or None)
        if not gov["installed"]:
            checks.append(
                result(
                    "team-governance",
                    "SKIP",
                    "未安装团队规范与门禁（可选）",
                    code="GOVERNANCE_NOT_INSTALLED",
                    required=False,
                )
            )
        elif gov["status"] == "ready":
            checks.append(
                result(
                    "team-governance",
                    "PASS",
                    f"standards={gov['standardsVersion'] or 'unknown'}, plugin={gov['pluginVersion'] or 'unknown'}",
                    code="GOVERNANCE_READY",
                    required=False,
                    standardsVersion=gov["standardsVersion"],
                    pluginVersion=gov["pluginVersion"],
                )
            )
        elif gov["status"] == "corrupted":
            checks.append(
                result(
                    "team-governance",
                    "FAIL",
                    "；".join(gov["errors"]) or "团队规范与 Linter 载荷损坏",
                    code="GOVERNANCE_BUNDLE_CORRUPTED",
                    action="governance",
                    required=False,
                    errors=gov["errors"],
                )
            )
        elif gov["status"] == "conflict":
            detail = []
            if gov["conflicts"]:
                detail.append("冲突文件：" + ", ".join(gov["conflicts"]))
            if gov["gitHook"].get("gitConfigConflict"):
                detail.append("Git hooksPath 冲突：" + str(gov["gitHook"]["gitConfigConflict"]))
            checks.append(
                result(
                    "team-governance",
                    "WARN",
                    "；".join(detail) or "团队规范存在本地修改冲突",
                    code="GOVERNANCE_CONFLICT",
                    action="governance",
                    required=False,
                    conflicts=gov["conflicts"],
                )
            )
        else:
            checks.append(
                result(
                    "team-governance",
                    "WARN",
                    "；".join(gov["warnings"]) or "团队规范或 Hook 状态需要核对",
                    code="GOVERNANCE_WARNING",
                    action="governance",
                    required=False,
                    warnings=gov["warnings"],
                )
            )
    except (OSError, ValueError, SystemExit) as error:
        checks.append(
            result(
                "team-governance",
                "SKIP",
                f"无法检查团队规范：{error}",
                code="GOVERNANCE_NOT_INSTALLED",
                required=False,
            )
        )

    if bridge_port is not None:
        try:
            with urllib.request.urlopen(f"http://127.0.0.1:{bridge_port}/health", timeout=0.5) as response:
                payload = json.load(response)
                available = response.status == 200 and isinstance(payload, dict) and payload.get("ok") is True
        except (OSError, ValueError):
            available = False
        checks.append(result("bridge", "PASS" if available else "SKIP",
                             f"127.0.0.1:{bridge_port}" if available else f"浏览器增强不可用（127.0.0.1:{bridge_port}）",
                             code="BRIDGE_HEALTH" if available else "BRIDGE_OFFLINE", required=False))

    return checks


_BUNDLE_SECRET_RE = None


def _redact_bundle_message(text):
    import re
    global _BUNDLE_SECRET_RE
    if _BUNDLE_SECRET_RE is None:
        _BUNDLE_SECRET_RE = re.compile(
            r"(?i)(password|passwd|pwd|secret|token|authorization|cookie|jsessionid|bearer)\s*([=:\s])\s*[^\s,;\"']+"
        )
    cleaned = _BUNDLE_SECRET_RE.sub(r"\1\2[REDACTED]", str(text or ""))
    return cleaned[:400]


def _bundle_check_message(check):
    # Do not try to redact arbitrary lines echoed by a YAML or JSON parser.
    if check.get("code") in {"CONFIG_INVALID", "DATABASE_CONFIG_INVALID"}:
        return "配置检查失败，请在本机查看环境检查结果"
    if check.get("name") == "team-governance" and check["status"] != "PASS":
        return "请在本机核对团队规范安装和检查结果"
    return _redact_bundle_message(check.get("message", ""))


def _collect_redacted_operation_summaries(workspaces):
    """Collect bounded, redacted operation metadata without source bodies, SQL, or credentials."""
    summaries = []
    try:
        from common import database_operations, team_governance
    except ImportError:
        return summaries
    for workspace in workspaces[:20]:
        key = workspace["workspaceKey"]
        entry = {"workspaceKey": key, "databaseHistory": [], "pendingOperations": []}
        try:
            root = workspace.get("root")
            if root is not None:
                hist = database_operations.history_list(root, limit=10).get("history", [])
                for row in hist:
                    entry["databaseHistory"].append({
                        "id": row.get("id", ""),
                        "operationId": row.get("operationId", ""),
                        "command": row.get("command", ""),
                        "status": row.get("status", ""),
                        "errorCode": row.get("errorCode", ""),
                        "errorReason": _redact_bundle_message(row.get("errorReason", "")),
                        "createdAt": row.get("createdAt"),
                    })
        except (OSError, ValueError, KeyError, SystemExit, RuntimeError):
            pass
        try:
            health = team_governance.workspace_project_health(gusen_hub.tool_home(), key, include_lint=False)
            pending = health.get("pendingOperations", {}).get("items", [])
            for item in pending[:20]:
                entry["pendingOperations"].append({
                    "operationId": item.get("operationId", ""),
                    "kind": item.get("kind", ""),
                    "state": item.get("state") or item.get("stage", ""),
                    "summary": _redact_bundle_message(item.get("summary", "")),
                })
        except (OSError, ValueError, KeyError, SystemExit, RuntimeError):
            pass
        if entry["databaseHistory"] or entry["pendingOperations"]:
            summaries.append(entry)
    return summaries


def diagnostic_bundle(checks, directory, *, workspace_key=""):
    """Save bounded redacted diagnostics, excluding raw config, source, SQL, and credentials."""
    import os
    from guthon_tool import application_version, application_build_info

    errors = []
    workspaces = []
    config_load_error = None
    try:
        config = gusen_hub.load_config()
        workspaces = (
            [gusen_hub.resolve_workspace(config, workspace_key)]
            if workspace_key
            else gusen_hub.list_workspaces(config, errors=errors)
        )
    except (OSError, ValueError, SystemExit):
        # Parser exceptions may embed raw input. Keep details in the local check only.
        config_load_error = "配置加载失败，请在本机查看环境检查结果"
        errors.append({"workspaceKey": workspace_key or "", "code": "CONFIG_LOAD_FAILED"})

    if len(workspaces) > 50:
        raise SystemExit("Select --workspace-key to keep the diagnostic bundle bounded")
    summaries = []
    for workspace in workspaces:
        state = gusen_hub.load_workspace_state(config, workspace)
        index = gusen_hub.workspace_index_state(workspace)
        summaries.append({
            "workspaceKey": workspace["workspaceKey"],
            "sourceMode": workspace["sourceMode"],
            "status": state["status"],
            "indexReady": index["ready"],
            "indexSizeBytes": index["sizeBytes"],
            "stepStatuses": {key: value.get("status") for key, value in state["steps"].items()},
        })
    operation_summaries = _collect_redacted_operation_summaries(workspaces) if not config_load_error else []
    payload = {
        "schemaVersion": 1,
        "version": application_version(),
        **application_build_info(),
        "pythonVersion": sys.version.split()[0],
        "checks": [
            {
                "name": check["name"],
                "status": check["status"],
                "code": check.get("code", ""),
                "message": _bundle_check_message(check),
            }
            for check in checks
        ],
        "workspaces": summaries,
        "configErrors": [{"workspaceKey": error["workspaceKey"], "code": error["code"]} for error in errors],
        **({"configLoadError": config_load_error} if config_load_error else {}),
        "operationSummaries": operation_summaries,
        "coverage": "LOCAL_RUNTIME_AND_INDEX_METADATA",
        "sourceIncluded": False,
        "credentialsIncluded": False,
        "logsIncluded": True,
    }
    directory = Path(directory).expanduser().resolve()
    directory.mkdir(parents=True, exist_ok=True)
    path = directory / ("guthon-diagnostics-" + uuid.uuid4().hex + ".zip")
    with zipfile.ZipFile(path, "x", compression=zipfile.ZIP_DEFLATED) as archive:
        archive.writestr("diagnostics.json", json.dumps(payload, ensure_ascii=False, indent=2))
        archive.writestr(
            "README.txt",
            "Redacted runtime, check, and operation metadata only. No source bodies, credentials, raw configuration, or query results are included.\n",
        )
    try:
        os.chmod(path, 0o600)
    except OSError:
        pass
    return {
        "ok": True,
        "bundlePath": str(path),
        "sizeBytes": path.stat().st_size,
        "sha256": hashlib.sha256(path.read_bytes()).hexdigest(),
        "coverage": payload["coverage"],
    }


def main(argv=None, *, workspace_key=""):
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--bridge-port", type=int, help="also probe the optional browser enhancement service on this port")
    parser.add_argument("--json", action="store_true")
    parser.add_argument("--report", action="store_true", help="return a completed local-check report; inspect health and summary for check failures")
    parser.add_argument("--self-test", action="store_true")
    parser.add_argument("--workspace-key", default="")
    parser.add_argument("--bundle", type=Path, help="create a metadata-only diagnostic archive; excludes source, credentials and raw logs")
    args = parser.parse_args(argv)
    if args.workspace_key and workspace_key and args.workspace_key != workspace_key:
        parser.error("--workspace-key 与显式 --workspace 不一致")
    workspace_key = workspace_key or args.workspace_key
    if args.report and args.bundle:
        parser.error("--report 不与 --bundle 同时使用")
    if args.self_test:
        assert result("x", "PASS", "ok") == {"name": "x", "status": "PASS", "message": "ok"}
        print("doctor self-test: ok")
        return 0

    checks = run_checks(args.bridge_port, workspace_key=workspace_key)
    if args.report:
        # The report completed; health records its findings. Legacy JSON retains exit status 1 for FAIL.
        summary = {status: sum(check["status"] == status for check in checks) for status in ("PASS", "WARN", "FAIL", "SKIP")}
        print(json.dumps({"ok": True, "workspaceKey": workspace_key or None, "health": "FAIL" if summary["FAIL"] else "WARN" if summary["WARN"] else "PASS",
                          "summary": summary, "checks": checks, "coverage": "LOCAL_DEPENDENCIES_ONLY",
                          "databaseConnectionVerified": False, "platformVerified": False}, ensure_ascii=False, indent=2))
        return 0
    if args.bundle:
        bundle = diagnostic_bundle(checks, args.bundle, workspace_key=workspace_key)
        print(json.dumps(bundle, ensure_ascii=False, indent=2))
    elif args.json:
        print(json.dumps(checks, ensure_ascii=False, indent=2))
    else:
        for check in checks:
            print(f"[{check['status']}] {check['name']}: {check['message']}")
    return 1 if any(check["status"] == "FAIL" for check in checks) else 0


if __name__ == "__main__":
    raise SystemExit(main())
