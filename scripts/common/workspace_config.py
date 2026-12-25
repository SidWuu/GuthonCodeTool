"""Manage project registrations in the unified configuration."""
from __future__ import annotations
import hashlib
import json
import stat
import uuid
from pathlib import Path

from common.command_errors import CommandError
from common.persistence import file_lock
from common.workspace_sources import SOURCE_MODES
from common.workspace_identity import validate_workspace_key
from common.workspace_layout import (
    PROJECTS_DIRECTORY, directory_name, registered_project_directory, update_workspace_ignores,
)
from common.runtime_paths import workspace_root


def _canonical_yaml(text):
    """The dependency-free runtime edits only the documented block YAML subset."""
    from common.gusen_hub import _parse_tiny_yaml

    for line in text.splitlines():
        if not line.strip() or line.lstrip().startswith("#"):
            continue
        if "\t" in line[: len(line) - len(line.lstrip())]:
            raise SystemExit("PyYAML is required for noncanonical YAML configuration")
        value = line.partition(":")[2].strip()
        if value and value[0] in "&*|>" or value.startswith("{") and value != "{}":
            raise SystemExit(
                "PyYAML is required for flow mappings, anchors or multiline YAML"
            )
    return _parse_tiny_yaml(text)


def _contains_files_or_links(root, *, ignored_files=()):
    try:
        mode = root.lstat().st_mode
    except FileNotFoundError:
        return False
    if stat.S_ISDIR(mode):
        return any(_contains_files_or_links(child, ignored_files=ignored_files) for child in root.iterdir())
    return stat.S_ISLNK(mode) or root not in ignored_files


def create_workspace(home, payload, gusen_hub):
    if not isinstance(payload, dict) or set(payload) - {"id", "name", "directory", "aliases", "sourceMode"}:
        raise SystemExit("workspace-create 只接受 name、sourceMode、directory、aliases 和可选稳定 id")
    if not isinstance(payload.get("name"), str) or not payload["name"].strip():
        raise SystemExit("工作区名称不能为空")
    name = payload["name"].strip()
    directory = directory_name(payload.get("directory", name))
    identifier = validate_workspace_key(payload["id"]) if "id" in payload else "ws_" + uuid.uuid4().hex
    mode = payload.get("sourceMode", "api")
    if not isinstance(mode, str) or mode not in SOURCE_MODES:
        raise ValueError("请选择 API、SVN 或 DATABASE 同步方式")
    aliases = payload.get("aliases", [])
    if not isinstance(aliases, list) or any(not isinstance(x, str) or not x.strip() for x in aliases):
        raise SystemExit("aliases must contain names")
    from common import config_store
    if not config_store.unified(home):
        raise SystemExit('旧配置可只读接入；新增项目需要独立的配置升级流程，本命令不自动转换')
    with file_lock(home / "config/.configuration.lock"):
        config = gusen_hub.load_config()
        if config.get('_configuration', {}).get('format') == 'legacy-yaml':
            raise SystemExit('旧配置可只读接入；新增项目需要独立的配置升级流程，本命令不自动转换')
        existing = gusen_hub.list_workspaces(config, strict=True)
        if identifier in config["workspaces"]:
            raise SystemExit("Duplicate workspace ID")
        if any(x["root"].name.casefold() == directory.casefold() for x in existing):
            raise SystemExit("工作区目录已经注册")
        space = workspace_root(home)
        relative_directory = f"{PROJECTS_DIRECTORY}/{directory}"
        document = config_store.read(home)
        record = {"name": name, "directory": relative_directory, "aliases": list(dict.fromkeys(x.strip() for x in aliases))}
        if document["schemaVersion"] == 3:
            record["sourceMode"] = mode
        elif mode != "api":
            raise ValueError("请先升级统一配置，再添加 SVN 或 DATABASE 项目")
        document["workspaces"][identifier] = record
        proposed = config_store.resolve_document(home, document)
        root = registered_project_directory(space, proposed["workspaces"][identifier]["directory"])
        docs = root / "docs"
        if docs.is_symlink() or docs.exists() and not docs.is_dir():
            raise CommandError("WORKSPACE_CREATE_PATH_CONFLICT", "项目的 docs 必须是实际目录")
        # A new workspace key must not take ownership of existing provider state.
        for managed_directory in ("checkout", "context", "runtime", "source", "database"):
            if _contains_files_or_links(root / managed_directory):
                raise CommandError(
                    "WORKSPACE_CREATE_PATH_CONFLICT",
                    f"项目的 {managed_directory}/ 已有文件或路径冲突，请核对现有数据归属",
                )
        workspace = gusen_hub.resolve_workspace(proposed, identifier)
        update_workspace_ignores(space)
        gusen_hub.ensure_workspace_structure(workspace)
        config_store.write(home, document)
    return {"ok": True, "workspace": gusen_hub.workspace_summary(gusen_hub.load_config(), workspace),
            "workspaceKey": identifier}


def _has_source_state(workspace):
    context = workspace["contextDir"]
    # Connecting and browsing the scope can write local metadata before any pull.
    transient = {context / name for name in (
        ".svn-operation.lock", "api/editors.json", "api/editors.lock",
        "api/configuration.lock", "api/identity.json", "api/last-login.json",
        "api/project.json", "api/project.lock", "api/menu-tree.json", "api/pending-scope.json",
    )}
    paths = {context, workspace["runtimeDir"], *(entry["path"] for entry in workspace["sourceRoots"])}
    if workspace["sourceMode"] == "database":
        paths.add(workspace["databaseDir"])
    return any(_contains_files_or_links(root, ignored_files=transient) for root in paths)


def change_source_mode(home, payload, gusen_hub):
    from common import config_store

    required = {"workspaceKey", "expectedMode", "sourceMode"}
    if not isinstance(payload, dict) or not required <= payload.keys() or payload.keys() - required - {"checkOnly", "planId"}:
        raise ValueError("修改同步方式需要明确的项目、原同步方式和目标同步方式")
    key = validate_workspace_key(payload["workspaceKey"])
    expected_mode, mode = payload["expectedMode"], payload["sourceMode"]
    check_only = payload.get("checkOnly", False)
    plan_id = payload.get("planId")
    if type(check_only) is not bool or "planId" in payload and not isinstance(plan_id, str):
        raise ValueError("同步方式预检参数无效")
    if any(not isinstance(value, str) or value not in SOURCE_MODES for value in (expected_mode, mode)):
        raise ValueError("请选择有效的同步方式")
    with file_lock(home / "config/.configuration.lock"):
        config = gusen_hub.load_config()
        workspace = gusen_hub.resolve_workspace(config, key)
        if workspace["sourceMode"] != expected_mode:
            raise CommandError("WORKSPACE_SOURCE_MODE_STALE", "项目同步方式已变化，请刷新后重新选择")
        if mode == expected_mode:
            return {"ok": True, "changed": False, "workspaceKey": key, "sourceMode": mode}
        if not config_store.unified(home) or config["_configuration"]["schemaVersion"] != 3:
            raise CommandError("WORKSPACE_MODE_UPGRADE_REQUIRED", "请先完成统一配置升级，再修改同步方式")

        if expected_mode == "database":
            from common.database_source_publish import assert_no_pending_publications, assert_no_registered_drafts

            assert_no_pending_publications(workspace)
            assert_no_registered_drafts(workspace)
        document = config_store.read(home)
        record = document["workspaces"][key]
        migrate_error = CommandError(
            "WORKSPACE_MODE_MIGRATION_REQUIRED",
            "项目已有源码、索引、操作记录或专用路径配置，无法直接修改同步方式",
        )
        source_fields = {"svn", "datasource", "systems", "include"}
        svn_setup_fields = {"url", "username", "scope", "credential_ref", "managed_scope_selection"}
        requires_migration = (set(record) - {"name", "directory", "aliases", "sourceMode", "sourceUpload", "guthonVersion"} - source_fields
                              or set(record.get("svn") or {}) - svn_setup_fields or _has_source_state(workspace))
        can_reset = mode == "api" and expected_mode in {"svn", "database"}
        if can_reset:
            from common.workspace_api_reset import reset_to_api

            reset = reset_to_api(home, workspace, document, gusen_hub, check_only=check_only,
                                 confirmed_plan=plan_id, required=bool(requires_migration))
            if reset is not None:
                return reset
        if requires_migration or plan_id is not None:
            raise migrate_error

        record["sourceMode"] = mode
        record.pop("sourceUpload", None)
        for field in source_fields:
            record.pop(field, None)
        updated = gusen_hub.resolve_workspace(config_store.resolve_document(home, document), key)
        if _has_source_state(updated):
            if can_reset and check_only:
                return reset_to_api(home, workspace, config_store.read(home), gusen_hub,
                                    check_only=True, confirmed_plan=None)
            raise migrate_error
        if check_only:
            return {"ok": True, "workspaceKey": key, "sourceMode": mode, "requiresReset": False}

        if expected_mode == "api" and (workspace["contextDir"] / "api/editors.json").is_file():
            from providers.api.editor_state import assert_writable
            assert_writable(workspace, None)

        gusen_hub.ensure_workspace_structure(updated)
        config_store.write(home, document)
        return {"ok": True, "changed": True, "workspaceKey": key, "sourceMode": mode}


def delete_workspace_config(home, payload, gusen_hub):
    if not isinstance(payload, dict) or set(payload) - {"workspaceKey", "checkOnly", "planId"}:
        raise SystemExit("workspace-delete input must be an object")
    key = validate_workspace_key(payload.get("workspaceKey"))
    check_only = payload.get("checkOnly", True)
    if type(check_only) is not bool:
        raise ValueError("checkOnly 必须为布尔值")
    from common import config_store
    from common.runtime_paths import tool_source_root
    from common.workspace_layout import RESERVED
    if not config_store.unified(home):
        raise SystemExit('旧配置当前仅支持公共解析，不自动改写或删除登记')
    with file_lock(home / "config/.configuration.lock"):
        config = gusen_hub.load_config()
        workspace = gusen_hub.resolve_workspace(config, key)
        root = workspace["root"]
        space = workspace["spaceRoot"]
        explicit_root = workspace["config"].get("root")
        protected = [home / "config", home / "docs", home / "GuthonCodeTool", tool_source_root(),
                     *(space / name for name in RESERVED | {"checkout"})]
        if (root in {space, space / PROJECTS_DIRECTORY} or root in space.parents
                or (explicit_root and Path(explicit_root).expanduser().is_symlink())
                or any(root.is_relative_to(path) or path.is_relative_to(root) for path in protected)):
            raise CommandError("WORKSPACE_DELETE_PATH_INVALID", "项目目录与共享目录重叠或使用了符号链接，无法自动移入废纸篓")
        retained = sorted({str(workspace[name]) for name in ("providerSourceRoot", "contextDir", "runtimeDir", "docsDir")
                           if not workspace[name].is_relative_to(root)})
        document = config_store.read(home)
        binding = [key, str(root), retained, document["workspaces"][key], document["apiWorkspaces"].get(key)]
        plan_id = hashlib.sha256(json.dumps(binding, sort_keys=True, ensure_ascii=False).encode()).hexdigest()
        if payload.get("planId", plan_id) != plan_id:
            raise CommandError("WORKSPACE_DELETE_PLAN_STALE", "项目路径或登记已变化，请重新预览删除范围")
        if workspace["sourceMode"] == "database":
            from common.database_source_publish import assert_no_pending_publications, assert_no_registered_drafts

            assert_no_pending_publications(workspace)
            if check_only:
                assert_no_registered_drafts(workspace)
        if check_only:
            if workspace["sourceMode"] == "api" and (workspace["contextDir"] / "api/editors.json").is_file():
                from providers.api.editor_state import assert_writable

                assert_writable(workspace, None)
            return {"ok": True, "workspaceKey": key, "displayName": workspace["displayName"],
                    "paths": [str(root)], "retainedPaths": retained, "planId": plan_id, "checkOnly": True}
        if root.exists():
            raise SystemExit("请先将已确认的工作区目录移入废纸篓，再删除配置")
        document["workspaces"].pop(key)
        for section in ("proxyByWorkspace", "publicationRecovery"):
            document["datasource"].get(section, {}).pop(key, None)
        document["apiWorkspaces"].pop(key, None)
        config_store.write(home, document)
    return {"ok": True, "workspaceKey": key, "removed": True}
