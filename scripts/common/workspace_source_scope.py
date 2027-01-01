"""Read and save bounded source scopes in the existing DATABASE and SVN contracts."""
import hashlib
import json
from pathlib import PurePosixPath
from urllib.parse import quote, unquote
from xml.etree import ElementTree

from common.command_errors import CommandError
from common.svn_scope import SUPPORTED_CATEGORIES, load_authorized_scope, scope_paths_overlap


def svn_scope_paths(svn):
    entries = svn.get("scopeEntries")
    if entries is None:
        return ["."] if svn.get("scopeRootUrl") else []
    return [entry.get("localSubdir", "") if isinstance(entry, dict) else entry for entry in entries]


def _database_systems(workspace, selected=None):
    from common.legacy_source import read_database_systems

    if not workspace["datasource"]:
        raise ValueError("请先在当前项目卡片登录谷神主数据数据库")
    systems = {}
    for row in read_database_systems(workspace, selected):
        alias, system, datasource = row["SYSTEM_ALIAS_ID"], row["SYSTEM_ID"], row["DATA_SOURCE_ID"]
        if not (alias and system and datasource):
            continue
        item = {"id": alias, "system_id": system, "data_source_id": datasource,
                "label": row["SYSTEM_NAME"] or alias}
        previous = systems.get(alias)
        if previous and (previous["system_id"], previous["data_source_id"]) != (system, datasource):
            raise CommandError("DATABASE_SCOPE_AMBIGUOUS", f"子系统别名 {alias} 对应多个来源，请核对主数据")
        systems[alias] = item
    return systems


def verify_database_address(workspace, connection, password):
    from common.legacy_source import resolve_system_scope

    mappings = workspace["systemMappings"]
    if not mappings:
        raise CommandError("DATABASE_SOURCE_ALREADY_BOUND", "缺少原库子系统信息，无法核对新地址，请先在原库配置同步范围")
    from common.database_proxy import ProxyError, with_proxy
    try:
        source = with_proxy({**connection, "password": password}, workspace["datasource"].get("_socks5"))
        found = _database_systems({**workspace, "datasource": source}, list(mappings))
    except ProxyError:
        raise
    except (Exception, SystemExit) as error:
        raise CommandError("DATABASE_SOURCE_LOGIN_FAILED", "无法核对新地址的子系统，请检查连接、只读权限和子系统别名是否唯一") from error
    for alias, mapping in mappings.items():
        system, source = mapping.get("system_id"), mapping.get("data_source_id")
        if not system or not source:
            # Older projects may only store aliases in configuration.
            scope = resolve_system_scope(None, None, workspace["datasourceName"],
                                         {**workspace, "systemMappings": {alias: mapping}}, allow_remote=False)
            if not scope or len(scope["system_ids"]) != 1 or len(scope["data_source_ids"]) != 1:
                raise CommandError("DATABASE_SOURCE_ALREADY_BOUND", "缺少原库子系统标识，请先在原地址更新源码")
            system = system or scope["system_ids"][0]
            source = source or scope["data_source_ids"][0]
        actual = found.get(alias)
        if not actual or (actual["system_id"], actual["data_source_id"]) != (str(system), str(source)):
            raise CommandError("DATABASE_SOURCE_ALREADY_BOUND", f"新地址的子系统 {alias} 或数据源与原库不一致，未保存连接")


def _svn_applied_entries(workspace):
    svn = workspace["svn"]
    path = svn.get("scopeManifestPath")
    if not path or not path.is_file():
        if svn.get("scopeDigest"):
            raise CommandError("SVN_SCOPE_STALE", "原 SVN 授权清单已移除，请重新打开同步范围")
        return {}
    scope = load_authorized_scope(workspace)
    if svn.get("scopeDigest") and svn["scopeDigest"] != scope.digest:
        raise CommandError("SVN_SCOPE_STALE", "当前 SVN 授权清单已变化，请重新打开同步范围")
    return {e.local_subdir: {"id": e.id, "category": e.category, "url": e.url,
                             "localSubdir": e.local_subdir, "writable": e.writable}
            for e in scope.entries}


def _svn_existing(workspace):
    """Keep picker labels distinct from the exact working copies they authorize."""
    from providers.svn.nexus.bootstrap import _is_compact_scope_config
    from providers.svn.scope_import import build_manifest_from_config, build_manifest_from_workspace_config

    svn = workspace["svn"]
    raw = svn.get("scopeEntries")
    if not raw:
        # An imported manifest may predate inline scopes. A managed whole-repository
        # selection, on the other hand, can intentionally supersede the old manifest.
        entries = {} if svn.get("managedScopeSelection") else _svn_applied_entries(workspace)
        if entries:
            return list(entries), entries
        return svn_scope_paths(svn), {}
    compact = _is_compact_scope_config(svn)
    try:
        parsed = (build_manifest_from_workspace_config(workspace) if compact else
                  build_manifest_from_config(json.dumps({"entries": raw}), workspace["workspaceKey"]))
    except SystemExit as error:
        raise CommandError("SVN_SCOPE_AMBIGUOUS", "无法确认原 SVN 目录映射或授权，请通过原配置核对范围") from error
    if parsed.duplicate_count:
        raise CommandError("SVN_SCOPE_AMBIGUOUS", "原 SVN 目录有重复授权，请通过原配置核对范围")
    entries = {entry["localSubdir"]: entry for entry in parsed.manifest["entries"]}
    return (list(raw) if compact else list(entries)), entries


def _svn_remote_path(svn, entry):
    """Authorization follows the original URL, even when its local directory is an alias."""
    root = svn["scopeRootUrl"].rstrip("/")
    url = entry["url"]
    if url == root:
        return "."
    if not url.startswith(root + "/"):
        return None
    path = unquote(url[len(root) + 1:])
    if any(part in {"", ".", ".."} or "\\" in part for part in path.split("/")):
        return None
    return path


def _svn_directories(workspace, *, include_names=False, retained=()):
    from providers.svn.checkout import run_remote_svn

    svn = workspace["svn"]
    root = svn["scopeRootUrl"]
    if svn["checkoutLayout"] != "manifest-working-copies":
        raise ValueError("请通过旧 SVN 工作副本配置管理此项目的签出范围")
    if not root:
        raise ValueError("请先在当前项目卡片填写 SVN 仓库地址并登录")

    def list_children(paths):
        # Batch shallow listings. Do not descend into source trees or fetch index bodies.
        result = {}
        for start in range(0, len(paths), 64):
            targets = {path: root if path == "." else f"{root}/{quote(path, safe='/')}" for path in paths[start:start + 64]}
            response = run_remote_svn(["list", "--xml", *targets.values()], svn)
            try:
                listings = ElementTree.fromstring(response.stdout).findall("./list")
            except ElementTree.ParseError as error:
                raise ValueError("SVN 返回的目录列表无效") from error
            by_url = {unquote(item.get("path", "").rstrip("/")): item for item in listings}
            for path, url in targets.items():
                listing = by_url.get(unquote(url.rstrip("/")))
                if listing is None:
                    raise ValueError(f"SVN 没有返回目录列表：{path}")
                result[path] = sorted({name for entry in listing.findall("./entry[@kind='dir']")
                                       if (name := entry.findtext("name")) and not name.startswith(".")
                                       and "/" not in name and "\\" not in name
                                       and all(ord(char) >= 32 and ord(char) != 127 for char in name)})
        return result

    top = [path for path in list_children(["."])["."] if path in SUPPORTED_CATEGORIES and path != "root"]
    children = list_children([path for path in top if path in {"systems", "datasources"}])
    paths = [".", *top, *(f"{parent}/{child}" for parent, entries in children.items() for child in entries)]
    # Verify only the exact legacy descendants, reusing the title listings.
    # They must never become new group members or authorize a sibling.
    shallow = set(paths)
    nested = {}
    for entry in retained:
        remote = _svn_remote_path(svn, entry)
        if not remote or remote in shallow or "/" not in remote:
            continue
        parts = remote.split("/")
        if parts[0] not in top or (parts[0] in children and "/".join(parts[:2]) not in shallow):
            continue
        nested[remote] = remote.rsplit("/", 1)
    parents = [p for p in paths if "/" in p] if include_names else []
    parents.extend(sorted({parent for parent, _ in nested.values()} - set(parents)))
    listed = list_children(parents)
    paths.extend(sorted(p for p, (parent, name) in nested.items() if name in listed[parent]))
    if not include_names:
        return paths
    names = {}
    for path, entries in listed.items():
        titles = {entry[2:].strip() for entry in entries if entry.startswith("$.") and entry[2:].strip()}
        if len(titles) == 1:
            names[path] = titles.pop()
    return paths, names


def _svn_options(workspace, listing):
    from providers.svn.group_inference import match_datasource_name

    paths, names = listing
    datasource_names = {path.split("/")[1]: names.get(path, "") for path in paths if path.startswith("datasources/")}
    configured = {}
    for mapping in workspace["systemMappings"].values():
        system_id = str(mapping.get("system_id") or "")
        data_source_id = str(mapping.get("data_source_id") or "")
        if system_id and data_source_id:
            configured.setdefault(system_id, set()).add(data_source_id)

    groups = {key: [f"datasources/{key}"] for key in datasource_names}
    for path in paths:
        if not path.startswith("systems/"):
            continue
        identifier = path.split("/")[1]
        mapped = configured.get(identifier)
        inferred = match_datasource_name(names.get(path, ""), datasource_names) if not mapped else None
        for key in (sorted(mapped & datasource_names.keys()) if mapped else [inferred[0]] if inferred else []):
            groups[key].append(path)
    result = [
        {"id": group[0], "label": "贸易系统" if name in {"贸易", "国内贸易", "国际贸易"} else name or f"数据源 {key}",
         "description": key, "paths": group}
        for key, group in groups.items() for name in [datasource_names[key]]
    ]
    if not result:
        result.append({"id": ".", "label": "整个授权仓库", "paths": ["."]})
    assigned = {p for group in groups.values() for p in group}
    for path in paths:
        if path.startswith("systems/") and path not in assigned:
            result.append({"id": path, "label": names.get(path) or path, "paths": [path]})
    for path, name in (("public", "公共源码"), ("skill", "开发建议")):
        if path in paths:
            result.append({"id": path, "label": name, "paths": [path]})
    return result


def _svn_catalog(workspace, entries):
    paths, names = _svn_directories(workspace, include_names=True, retained=entries.values())
    groups = _svn_options(workspace, ([p for p in paths if p.count("/") <= 1], names))
    version = hashlib.sha256(json.dumps([paths, groups], sort_keys=True).encode()).hexdigest()
    return groups, set(paths), version


def options(workspace):
    if workspace["sourceMode"] == "database":
        systems = _database_systems(workspace)
        return {"options": [{"id": alias, "label": system["label"], "description": alias}
                            for alias, system in sorted(systems.items())]}
    paths, entries = _svn_existing(workspace)
    groups, _, version = _svn_catalog(workspace, entries)
    return {"options": groups, "optionsRevision": version, "scopePaths": paths}


def _verify_svn_authorization(workspace, planned, entries, available):
    from providers.svn.scope_import import WRITABLE_CATEGORIES

    svn = workspace["svn"]
    applied = _svn_applied_entries(workspace)
    # An alias can move the same remote directory to another local path.
    # Check both sides before allowing a new writable parent or child.
    readonly = []
    writable_categories = WRITABLE_CATEGORIES | {"root"}
    for old in (*entries.values(), *applied.values()):
        if not old["writable"] and old["category"] in writable_categories:
            remote = _svn_remote_path(svn, old)
            readonly.append((PurePosixPath(old["localSubdir"].casefold()), PurePosixPath(remote) if remote else None))
    for entry in planned:
        path = entry["localSubdir"]
        remote = _svn_remote_path(svn, entry)
        if remote is None:
            raise CommandError("SVN_SCOPE_ALREADY_BOUND", "原 SVN 目录使用独立授权地址，请通过原配置调整范围")
        if remote not in available:
            raise CommandError("SVN_SCOPE_STALE", f"目录已不在当前可读范围，请重新选择：{path}")
        if any(path in source and entry != source[path] for source in (entries, applied)):
            raise CommandError("SVN_SCOPE_AMBIGUOUS", f"原配置与目录授权不一致，请核对原配置：{path}")
        local_path, remote_path = PurePosixPath(path.casefold()), PurePosixPath(remote)
        if entry["writable"] and any(scope_paths_overlap(local_path, local)
                                     or (url is not None and scope_paths_overlap(remote_path, url))
                                     for local, url in readonly):
            raise CommandError("SVN_SCOPE_AMBIGUOUS", "所选 SVN 目录覆盖原只读授权，请通过原配置调整范围")


def _svn_selected_entries(workspace, selected, previous, entries, available):
    from providers.svn.scope_import import (
        WRITABLE_CATEGORIES, build_manifest_from_config, build_manifest_from_workspace_config,
    )

    svn = workspace["svn"]
    chosen = set(selected)
    if chosen - previous - available:
        raise CommandError("SVN_SCOPE_STALE", "目录已不在当前可读范围，请重新选择")

    # A compact category such as "systems" means the configured system IDs.
    # Replacing it by one literal working copy would authorize the entire parent.
    compact = any(path not in entries and path != "." for path in chosen & previous)
    try:
        if compact or selected == ["."]:
            candidate = {**workspace, "svn": {**svn, "scopeEntries": selected if compact else None}}
            result = build_manifest_from_workspace_config(candidate)
        else:
            # Reserve retained IDs before generating IDs for new paths.
            proposed = [entry for path, entry in entries.items() if path in chosen]
            for path in selected:
                if path in entries:
                    continue
                category = PurePosixPath(path).parts[0]
                proposed.append({"url": f"{svn['scopeRootUrl']}/{quote(path, safe='/')}", "localSubdir": path,
                                 "category": category, "writable": category in WRITABLE_CATEGORIES})
            result = build_manifest_from_config(json.dumps({"entries": proposed}), workspace["workspaceKey"])
    except SystemExit as error:
        raise CommandError("SVN_SCOPE_AMBIGUOUS", "所选 SVN 目录重叠或授权映射不明确，请核对具体目录或原配置") from error
    planned = result.manifest["entries"]
    if result.duplicate_count:
        raise CommandError("SVN_SCOPE_AMBIGUOUS", "所选 SVN 目录与原授权重叠，请核对具体目录")
    _verify_svn_authorization(workspace, planned, entries, available)
    return selected if compact else planned


def save(workspace, item, selected, *, grouped=False, options_revision=None):
    if not isinstance(selected, list) or not selected or any(
        not isinstance(value, str) or not value or value != value.strip() for value in selected
    ):
        raise ValueError("至少选择一个有效的同步目标")
    selected = list(dict.fromkeys(selected))
    if workspace["sourceMode"] == "database":
        previous = workspace["systemMappings"]
        if set(previous) == set(selected):
            return False
        found = _database_systems(workspace, selected)
        if set(selected) - found.keys():
            raise CommandError("DATABASE_SCOPE_STALE", "选择的子系统已不在主数据中，请重新选择")
        mappings = {}
        for alias in selected:
            system = found[alias]
            mappings[alias] = {**previous.get(alias, {}),
                               "system_id": system["system_id"], "data_source_id": system["data_source_id"]}
        item.setdefault("systems", {}).setdefault("include", {})["mappings"] = mappings
        item.setdefault("include", {"all": True})
        return True

    svn = workspace["svn"]
    paths, entries = _svn_existing(workspace)
    previous = set(paths)
    configured = previous != {"."} or bool(entries) or svn.get("managedScopeSelection")
    if not grouped and configured and previous == set(selected):
        return False
    if svn.get("scopeConfigExplicit") or not svn.get("scopeManifestConvention"):
        raise CommandError("SVN_SCOPE_ALREADY_BOUND", "此项目使用专用 SVN 授权配置，请通过原配置调整范围")
    configured_svn = item.get("svn", {})
    if configured_svn.get("scope") is not None and configured_svn.get("entries") is not None:
        raise CommandError("SVN_SCOPE_AMBIGUOUS", "同时配置了 svn.scope 和 svn.entries，请通过原配置核对授权")
    if grouped or options_revision is not None:
        choices, available, version = _svn_catalog(workspace, entries)
        if options_revision is not None and options_revision != version:
            raise CommandError("SVN_SCOPE_STALE", "SVN 可读目录或分组已变化，请重新打开同步范围")
    else:
        available = set(_svn_directories(workspace, retained=entries.values()))
    if grouped:
        groups = {option["id"]: option["paths"] for option in choices}
        if set(selected) - groups.keys():
            raise CommandError("SVN_SCOPE_STALE", "数据源组合已变化，请重新打开同步范围")
        exact = set(entries)
        if any(exact.intersection(groups[key]) and not exact.issuperset(groups[key]) for key in selected):
            raise CommandError("SVN_SCOPE_STALE", "当前仅选中了组内部分目录，请核对并明确选择具体路径")
        selected = list(dict.fromkeys(path for key in selected for path in groups[key]))
    if configured and previous == set(selected):
        return False
    if "." in selected and len(selected) != 1:
        raise ValueError("请选择整个仓库，或选择具体目录")
    planned = _svn_selected_entries(workspace, selected, previous, entries, available)
    values = item.setdefault("svn", {})
    values["managed_scope_selection"] = True
    if selected == ["."]:
        values.pop("scope", None)
        values.pop("entries", None)
    else:
        field = "entries" if values.get("entries") is not None else "scope"
        values[field] = planned
    return True
