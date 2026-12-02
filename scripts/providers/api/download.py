"""Official API source decoding, pagination and exact object retrieval."""

from __future__ import annotations
from concurrent.futures import FIRST_COMPLETED, ThreadPoolExecutor, wait
from contextvars import copy_context
from dataclasses import dataclass
from functools import partial
import hashlib
from itertools import islice
import json
from pathlib import PurePosixPath
from common.operation_control import checkpoint
from .client import ApiError, fixed_source_session
from .progress import emit

BASE = "/develop/vscode/source/download/"


@dataclass(frozen=True)
class SourceFile:
    path: str
    content: str
    kind: str
    metadata: dict
    readonly: bool = False


def records(data):
    result = (
        data
        if isinstance(data, list)
        else data.get("list")
        if isinstance(data, dict)
        else None
    )
    if not isinstance(result, list) or any(not isinstance(x, dict) for x in result):
        raise ApiError("API_RESPONSE_INVALID", "源码列表应为对象数组")
    return result


def fetch_system_menu(client, *, system_ids=None, systems=()):
    """Return the platform response and the validated menu tree for the supplied scope."""
    def menu_node(node):
        if not isinstance(node, dict) or node.get("id") is None:
            raise ApiError("API_RESPONSE_INVALID", "菜单缺少身份")
        result = {key: node[key] for key in ("id", "name", "isDir") if key in node}
        for field in ("childs", "pages"):
            if field not in node:
                continue
            if not isinstance(node[field], list):
                raise ApiError("API_RESPONSE_INVALID", "菜单层级无效")
            if field == "childs":
                result[field] = [menu_node(child) for child in node[field]]
            else:
                result[field] = [
                    {key: page[key] for key in ("pageId", "pageSubId") if key in page}
                    for page in node[field] if isinstance(page, dict)
                ]
        return result

    response = client.request(BASE + "getModuleTree.htm")
    selected = set(system_ids) if system_ids is not None else None
    system_names = {
        str(row["systemId"]): row["systemName"]
        for row in systems if row.get("systemId") is not None and row.get("systemName")
    }
    menu = []
    for row in records(response):
        system_id = row.get("systemId")
        system_id = str(system_id) if system_id is not None else None
        if selected is not None and system_id not in selected:
            continue
        if system_id is None:
            raise ApiError("API_RESPONSE_INVALID", "系统菜单身份无效：缺少子系统编码（systemId）")
        try:
            if "menus" not in row:
                raise ApiError("API_RESPONSE_INVALID", "缺少菜单列表字段（menus）")
            if not isinstance(row["menus"], list):
                raise ApiError("API_RESPONSE_INVALID", "菜单列表字段（menus）应为数组")
            nodes = [menu_node(node) for node in row["menus"]]
        except ApiError as error:
            name = system_names.get(system_id)
            label = f"{name}（{system_id}）" if name else system_id
            raise ApiError(error.code, f"系统菜单身份无效：{label}，{error}") from error
        menu.append({"systemId": system_id, "menus": nodes})
    return response, menu


def paged(client, path, params=None):
    data = client.request(path, params)
    result, seen = [], set()
    while True:
        checkpoint()
        batch = records(data)
        guid = data.get("guid") if isinstance(data, dict) else None
        signature = hashlib.sha256(
            json.dumps([guid, batch], sort_keys=True, ensure_ascii=False).encode()
        ).hexdigest()
        if signature in seen:
            raise ApiError(
                "API_PAGINATION_INVALID", "分页返回重复内容，未发布不完整源码"
            )
        seen.add(signature)
        result.extend(batch)
        if not guid:
            return result
        if not isinstance(guid, str):
            raise ApiError("API_RESPONSE_INVALID", "分页 guid 类型无效")
        data = client.request(BASE + "getNextPage.htm", {"guid": guid})


def source_file(path, content, kind, metadata, readonly=False):
    if not isinstance(content, str):
        raise ApiError("API_RESPONSE_INVALID", "源码正文必须是字符串")
    if (
        not isinstance(path, str)
        or "\\" in path
        or any(ord(x) < 32 or ord(x) == 127 for x in path)
        or ":" in path
    ):
        raise ApiError("API_SOURCE_PATH_INVALID", f"平台返回无效源码路径：{path!r}")
    parts = path.split("/")
    if (
        not parts
        or any(x in {"", ".", ".."} for x in parts)
        or PurePosixPath(path).is_absolute()
    ):
        raise ApiError("API_SOURCE_PATH_INVALID", f"平台源码路径越界：{path!r}（{kind}）")
    return SourceFile(path, content, kind, metadata, readonly)


def required(obj, keys):
    if not isinstance(obj, dict) or any(obj.get(k) in (None, "") for k in keys):
        raise ApiError("API_IDENTITY_MISSING", "源码对象缺少身份：" + ", ".join(keys))


def page_source_path(system_id, page_sub_id, page_id, file_name):
    """Map a platform web-root filename beneath its PAGE identity directory."""
    if not isinstance(file_name, str):
        raise ApiError("API_SOURCE_PATH_INVALID", "平台页面文件名必须是字符串")
    return f"systems/{system_id}/pages/{page_sub_id}/{page_id}/{file_name.removeprefix('/')}"


def page_files(page, sid):
    required(page, ("pageId", "pageSubId", "fileName"))
    if str(page.get("systemId", sid)) != sid:
        raise ApiError("API_IDENTITY_MISMATCH", "页面子系统不匹配")
    meta = {
        k: page[k]
        for k in (
            "pageId",
            "pageSubId",
            "pageType",
            "pageAliasId",
            "versionMac",
            "checkOutUserId",
            "isInhert",
            "fileName",
            "superFileName",
            "pageName",
            "title",
        )
        if k in page
    }
    meta["systemId"] = sid
    files = [
        source_file(page_source_path(sid, page["pageSubId"], page["pageId"], page["fileName"]), page.get("xml"), "page", meta)
    ]
    if (
        str(page.get("pageType")) == "0"
        and str(page.get("isInhert")) == "1"
        and page.get("superFileName")
        and isinstance(page.get("superScript"), str)
    ):
        files.append(
            source_file(
                page_source_path(sid, page["pageSubId"], page["pageId"], page["superFileName"]),
                page["superScript"],
                "page-inherit",
                meta,
                True,
            )
        )
    return files


def function_files(fun, ds, subpath, procedure_id):
    required(fun, ("funId",))
    meta = {
        k: fun[k]
        for k in (
            "funId",
            "funName",
            "versionMac",
            "checkOutUserId",
            "isTran",
            "isReturn",
            "isInhert",
            "description",
        )
        if k in fun
    }
    meta.update(
        dataSourceId=ds,
        subPath=subpath,
        procedureId=procedure_id,
        procedureAliasId=str(subpath).replace("/", "."),
    )
    parent = f"datasources/{ds}/procedures/{subpath}/{fun['funId']}"
    files = [source_file(parent + ".gss", fun.get("funScript"), "procedure", meta)]
    if str(fun.get("isInhert")) == "1" and isinstance(fun.get("prodScript"), str):
        files.append(
            source_file(
                parent + ".inherit.gss",
                fun["prodScript"],
                "procedure-inherit",
                meta,
                True,
            )
        )
    return files


def object_files(obj, kind, ds):
    key, folder, suffix, field = (
        ("tableId", "tables", ".json", "json")
        if kind == "table"
        else ("viewId", "views", ".xml", "xml")
    )
    required(obj, (key,))
    if str(obj.get("dataSourceId", ds)) != ds:
        raise ApiError("API_IDENTITY_MISMATCH", "数据源身份不匹配")
    meta = {
        k: obj[k] for k in (key, "pkid", "versionMac", "checkOutUserId", "tableName", "viewName") if k in obj
    }
    meta["dataSourceId"] = ds
    return [
        source_file(
            f"datasources/{ds}/{folder}/{obj[key]}{suffix}", obj.get(field), kind, meta
        )
    ]


def script_files(script):
    required(script, ("systemId",))
    if script.get("scriptType") is None:
        raise ApiError("API_IDENTITY_MISSING", "系统脚本缺少类型")
    meta = {
        k: script[k]
        for k in ("systemId", "scriptType", "versionMac", "checkOutUserId", "useRemark")
        if k in script
    }
    meta["systemId"] = str(meta["systemId"])
    meta["scriptType"] = str(meta["scriptType"])
    parent = f"systems/{meta['systemId']}/system-script/{meta['scriptType']}"
    files = [source_file(parent + ".js", script.get("script"), "system-script", meta)]
    if isinstance(script.get("prodScript"), str):
        files.append(
            source_file(
                parent + ".inherit.js",
                script["prodScript"],
                "system-script-inherit",
                meta,
                True,
            )
        )
    return files


def project_files(client, kinds=None):
    endpoints = {"config": "getOtherConfig.htm", "skill": "getSkills.htm"}
    if kinds is None:
        kinds = set(endpoints)
    else:
        kinds = set(kinds)
        if not kinds <= endpoints.keys():
            raise ApiError("API_INPUT_INVALID", "不支持的官方参考资料类别")
    files = {}
    for kind, endpoint in endpoints.items():
        if kind not in kinds:
            continue
        data = client.request(BASE + endpoint)
        if not isinstance(data, dict) or not isinstance(data.get("files"), list):
            raise ApiError("API_RESPONSE_INVALID", "平台资料应答缺少files")
        for item in data["files"]:
            required(item, ("path",))
            # The official package paths are kept below checkout and never executed.
            file = source_file(item["path"].replace("\\", "/").lstrip("/"),
                               item.get("context"), kind, {"managedBy": "official-api"}, True)
            key = file.path.casefold()
            previous = files.get(key)
            if previous is not None:
                if previous.path != file.path or previous.content != file.content:
                    raise ApiError("API_IDENTITY_AMBIGUOUS", "平台资料包含冲突的重复路径")
                continue
            files[key] = file
    return list(files.values())


def _download_pages(client, system_id, page_store):
    from .page_source import from_bulk

    pages = paged(client, BASE + "getModulePages.htm", {"systemId": system_id})
    return [from_bulk(client, file, page_store) for page in pages for file in page_files(page, system_id)]


def _download_data_source(client, data_source_id):
    files = []
    for proc in paged(client, BASE + "getProcedures.htm", {"dataSourceId": data_source_id}):
        required(proc, ("subPath", "procedureId"))
        if str(proc.get("dataSourceId", data_source_id)) != data_source_id:
            raise ApiError("API_IDENTITY_MISMATCH", "过程包数据源不匹配")
        for fun in records(proc.get("funs")):
            files.extend(function_files(fun, data_source_id, proc["subPath"], proc["procedureId"]))
    for kind, endpoint in [("table", "getTables.htm"), ("view", "getViews.htm")]:
        for obj in records(client.request(BASE + endpoint, {"dataSourceId": data_source_id})):
            files.extend(object_files(obj, kind, data_source_id))
    return files


def _download_source_groups(groups):
    """Run up to four independent groups and assemble results in scope order."""
    results = [[] for _ in groups]
    remaining = iter(enumerate(groups))
    pending = {}
    slots = 4
    with fixed_source_session(), ThreadPoolExecutor(max_workers=slots) as pool:
        while True:
            for position, group in islice(remaining, slots):
                checkpoint()
                pending[pool.submit(copy_context().run, group)] = position
            if not pending:
                break
            completed, _ = wait(pending, return_when=FIRST_COMPLETED)
            for future in sorted(completed, key=pending.__getitem__):
                results[pending.pop(future)] = future.result()
            slots = len(completed)
    return results


def download(client, config, *, on_project=None, page_store=None):
    client.ensure_login()
    systems = records(client.request("/develop/systems/apps/developSystemList.htm"))
    by_id = {str(x["systemId"]): x for x in systems if x.get("systemId") is not None}
    selected = list(by_id) if config["allSystems"] else config["systemIds"]
    if not selected:
        raise ApiError("API_SCOPE_REQUIRED", "请选择子系统，空选择不会自动拉取全部源码")
    if set(selected) - set(by_id):
        raise ApiError("API_SCOPE_INVALID", "选择的子系统不在当前平台项目中")
    data_sources = set(config["dataSourceIds"])
    data_sources.update(
        str(by_id[sid]["dataSourceId"])
        for sid in selected
        if by_id[sid].get("dataSourceId") not in (None, "")
    )
    if not data_sources:
        raise ApiError(
            "API_DATA_SOURCE_REQUIRED",
            "平台未返回子系统的数据源关联，请明确配置共享数据源 ID",
        )
    available = records(client.request("/develop/systems/datasource/list.htm"))
    if data_sources - {str(x.get("dataSourceId")) for x in available}:
        raise ApiError("API_SCOPE_INVALID", "配置的数据源不在当前平台项目中")
    if on_project:
        on_project(systems, available)
    ordered_data_sources = sorted(data_sources)
    groups = [partial(_download_pages, client, sid, page_store) for sid in selected]
    groups.extend(partial(_download_data_source, client, ds) for ds in ordered_data_sources)
    try:
        downloaded = _download_source_groups(groups)
    except ApiError as error:
        if error.code != "API_LOGIN_REQUIRED":
            raise
        # The workers have stopped. A renewed session must start from the first page.
        emit("平台登录已失效 · 恢复会话后重新下载源码分组")
        client.ensure_login()
        downloaded = _download_source_groups(groups)
    files = [file for group in downloaded[:len(selected)] for file in group]
    for script in records(client.request(BASE + "getSystemScripts.htm")):
        if str(script.get("systemId")) in selected:
            files.extend(script_files(script))
    for group in downloaded[len(selected):]:
        files.extend(group)
    from .module_parameters import download_parameters
    files.extend(download_parameters(client, [by_id[sid] for sid in selected]))
    if config.get("includeProjectFiles", True):
        files.extend(project_files(client))
    paths = [x.path.casefold() for x in files]
    if len(paths) != len(set(paths)):
        raise ApiError("API_IDENTITY_AMBIGUOUS", "下载对象映射到重复文件")
    return files, {
        "systemIds": selected,
        "dataSourceIds": ordered_data_sources,
        "dataSourceScope": "shared-datasource",
    }


def download_prefixes(client, prefixes, scope, systems, *, page_store=None):
    """Discover selected directories from official bounded lists, never the catalog."""
    from .page_source import from_bulk

    allowed = {
        "datasources": {"procedures", "tables", "views"},
        "systems": {"pages", "system-script", "module-parameters"},
    }
    groups = {}
    for prefix in prefixes:
        if not isinstance(prefix, str) or not prefix or prefix.endswith("/"):
            raise ApiError("API_INPUT_INVALID", "前缀必须是非空目录路径")
        # Apply the same path safety rules as source files.
        source_file(prefix, "", "prefix", {})
        parts = prefix.split("/")
        if len(parts) < 2 or parts[0] not in allowed:
            raise ApiError("API_INPUT_INVALID", "前缀必须指定子系统或数据源")
        root, identity = parts[:2]
        scope_key = "systemIds" if root == "systems" else "dataSourceIds"
        if identity not in scope[scope_key]:
            raise ApiError("API_SOURCE_OUT_OF_SCOPE", "前缀不在当前选定范围内")
        if len(parts) > 2 and parts[2] not in allowed[root]:
            raise ApiError("API_INPUT_INVALID", "不支持的源码分类前缀")
        if len(parts) > 3 and parts[2] not in {"procedures", "pages"}:
            raise ApiError("API_INPUT_INVALID", "该源码分类不支持子目录前缀")
        for category in ([parts[2]] if len(parts) > 2 else allowed[root]):
            groups.setdefault((root, identity, category), []).append(prefix)

    client.ensure_login()
    files = []
    parameter_directory_requested = False
    for (root, identity, category), selected in sorted(groups.items()):
        objects = []
        if category == "procedures":
            for proc in paged(client, BASE + "getProcedures.htm", {"dataSourceId": identity}):
                required(proc, ("subPath", "procedureId"))
                if str(proc.get("dataSourceId", identity)) != identity:
                    raise ApiError("API_IDENTITY_MISMATCH", "过程包数据源不匹配")
                for fun in records(proc.get("funs")):
                    if any(key in fun and str(fun[key]) != str(expected) for key, expected in (
                        ("dataSourceId", identity), ("procedureId", proc["procedureId"]),
                        ("subPath", proc["subPath"]),
                    )):
                        raise ApiError("API_IDENTITY_MISMATCH", "过程函数与所属包身份不匹配")
                    objects.append(function_files(fun, identity, proc["subPath"], proc["procedureId"]))
        elif category == "pages":
            objects = [page_files(page, identity) for page in paged(
                client, BASE + "getModulePages.htm", {"systemId": identity})]
        elif category in {"tables", "views"}:
            kind = "table" if category == "tables" else "view"
            endpoint = "getTables.htm" if category == "tables" else "getViews.htm"
            objects = [object_files(obj, kind, identity) for obj in records(
                client.request(BASE + endpoint, {"dataSourceId": identity}))]
        elif category == "system-script":
            objects = [script_files(script) for script in records(client.request(BASE + "getSystemScripts.htm"))
                       if str(script.get("systemId")) == identity]
        else:
            parameter_directory_requested = True
            continue
        for obj in objects:
            if any(item.path.startswith(prefix + "/") for item in obj for prefix in selected):
                files.extend(from_bulk(client, item, page_store) for item in obj)
    if parameter_directory_requested:
        from .module_parameters import download_parameters
        by_id = {str(item["systemId"]): item for item in systems if item.get("systemId") is not None}
        selected_ids = set(scope["systemIds"])
        if selected_ids - by_id.keys():
            raise ApiError("API_SCOPE_INVALID", "当前范围缺少子系统身份，请先刷新平台目录")
        files.extend(download_parameters(client, [by_id[sid] for sid in sorted(selected_ids)]))
    paths = [item.path.casefold() for item in files]
    if len(paths) != len(set(paths)):
        raise ApiError("API_IDENTITY_AMBIGUOUS", "下载对象映射到重复文件")
    return files


def fetch_object(client, metadata, *, page_store=None):
    """Fetch exactly one known object, including its inherited companion."""
    kind = metadata["sourceType"]
    m = metadata
    if kind == "module-parameter":
        from .module_parameters import fetch_parameter
        return [fetch_parameter(client, m)]
    if kind == "page":
        endpoint = "getModulePage.htm"
        params = {"pageId": m["pageId"]}
    elif kind == "procedure":
        endpoint = "getProcFun.htm"
        params = {k: m[k] for k in ("procedureId", "funId")}
    elif kind in {"table", "view"}:
        endpoint = "getTable.htm" if kind == "table" else "getView.htm"
        params = {
            "tableId" if kind == "table" else "viewId": m[
                "tableId" if kind == "table" else "viewId"
            ],
            "dataSourceId": m["dataSourceId"],
        }
    elif kind == "system-script":
        endpoint = "getSystemScript.htm"
        params = {k: m[k] for k in ("systemId", "scriptType")}
    else:
        raise ApiError("API_REFRESH_UNSUPPORTED", "请选择可刷新的源码对象")
    data = client.request(BASE + endpoint, params)
    item = data.get("item") if isinstance(data, dict) else None
    if not isinstance(item, dict):
        raise ApiError("API_SOURCE_NOT_FOUND", "平台未返回此精确源码对象")
    files = files_from_item(metadata, item)
    if kind == "page":
        from .page_source import resolve
        files = [resolve(client, file, store=page_store) for file in files]
    return files


def files_from_item(metadata, item, *, expected_path=None):
    """Decode one official download/upload item within the requested identity."""
    kind = metadata["sourceType"]
    m = metadata
    if not isinstance(item, dict):
        raise ApiError("API_RESPONSE_INVALID", "平台未返回完整源码 item")
    identity_keys = {
        "page": ("pageId",),
        "procedure": ("funId",),
        "table": ("tableId",),
        "view": ("viewId",),
        "system-script": ("systemId", "scriptType"),
    }[kind]
    if any(str(item.get(k)) != str(m[k]) for k in identity_keys):
        raise ApiError("API_IDENTITY_MISMATCH", "平台返回的对象与请求身份不一致")
    for key in ("systemId", "dataSourceId", "procedureId", "subPath", "pkid"):
        if key in item and key in m and str(item[key]) != str(m[key]):
            raise ApiError("API_IDENTITY_MISMATCH", "平台返回的对象上下文与请求不一致")
    if kind == "page":
        files = page_files(item, str(m["systemId"]))
    elif kind == "procedure":
        files = function_files(
            item, str(m["dataSourceId"]), m["subPath"], m["procedureId"]
        )
    elif kind in {"table", "view"}:
        files = object_files(item, kind, str(m["dataSourceId"]))
    else:
        files = script_files(item)
    primary = [file for file in files if file.kind == kind]
    if expected_path is not None and (
        len(primary) != 1 or primary[0].path != expected_path
    ):
        raise ApiError("API_REMOTE_PATH_CHANGED", "平台返回的源码路径与提交对象不一致")
    return files
