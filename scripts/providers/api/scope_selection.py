"""API scope selection, exit preview and verified cleanup of clean files."""

from contextlib import closing
import hashlib
import json
import os
from pathlib import Path
import sqlite3
import stat

from common.persistence import atomic_bytes, file_lock
from . import baseline
from .client import ApiError
from .editor_state import _live
from .store import ApiStore, digest
from .upload_history import check_pending
from .workspace import (
    active_scope, clear_pending_scope, configuration_lock, configure, in_scope, pending_selection,
    project_metadata, save_project, settings, store_pending_scope, validate_scope_selection,
)


def associations(systems, scope):
    selected = set(scope["systemIds"])
    result = {}
    for row in systems:
        if row.get("systemId") is None:
            continue
        sid = str(row["systemId"])
        if scope["allSystems"] or sid in selected:
            if sid in result:
                raise ApiError("API_SCOPE_INVALID", "子系统目录中存在重复 ID，请核对平台配置")
            result[sid] = str(row["dataSourceId"]) if row.get("dataSourceId") is not None else ""
    return result


def _revision(workspace, current, pending, systems):
    return digest(json.dumps([workspace["workspaceKey"], workspace.get("workspaceBinding"), current, pending,
                              associations(systems, current)], sort_keys=True))


def describe(workspace):
    current = settings(workspace)
    pending = pending_selection(workspace, current)
    project = project_metadata(workspace)
    return {"settings": current, "pendingScope": pending["settings"] if pending else None,
            "scopeRevision": _revision(workspace, current, pending, project.get("systems", [])),
            "dataSources": project.get("dataSources", [])}


def _same_selection(left, right):
    return (left["allSystems"] == right["allSystems"]
            and left["includeProjectFiles"] == right["includeProjectFiles"]
            and all(set(left[key]) == set(right[key]) for key in ("systemIds", "dataSourceIds")))


def _mapping(payload, selected, systems):
    mapping = payload.get("associations")
    if mapping is None:
        return associations(systems, selected)
    if (not isinstance(mapping, dict) or not mapping
            or not all(isinstance(key, str) and key and isinstance(value, str) for key, value in mapping.items())
            or not selected["allSystems"] and set(mapping) != set(selected["systemIds"])):
        raise ApiError("API_SCOPE_INVALID", "子系统与所选数据源关联不完整，请重新选择")
    return mapping


def impact(workspace, current, selected, mapping, excluded, *, recovery=None):
    previous = associations(project_metadata(workspace).get("systems", []), current)
    removed = sorted(set(previous) - mapping.keys() | (set(current["systemIds"]) - mapping.keys()))
    changed = sorted(sid for sid in previous.keys() & mapping.keys() if previous[sid] != mapping[sid])
    removed_sources = sorted(set(current["dataSourceIds"]) - set(selected["dataSourceIds"]))
    hide_files = current["includeProjectFiles"] and not selected["includeProjectFiles"]
    if not (excluded or removed or changed or removed_sources or hide_files or current["allSystems"] and not selected["allSystems"]):
        return None
    identity = [workspace["workspaceKey"], current, selected, previous, mapping, excluded]
    if recovery:
        identity.append(recovery)
    return {"impactHash": digest(json.dumps(identity, sort_keys=True)),
            "changedSystems": changed, "removedSystems": removed, "removedDataSourceIds": removed_sources,
            "excludedPaths": sorted(excluded), "excludeProjectFiles": hide_files}


def remember(workspace, current, selected, mapping, *, review=None, recovery=None):
    record = {"serverUrl": current["serverUrl"], "settings": selected, "associations": mapping}
    if review:
        record["impactHash"] = review["impactHash"]
    if recovery:
        record["recoveryOperationId"] = recovery
    store_pending_scope(workspace, record)
    return record


def save(workspace, payload):
    """Save intent only. Applying a risk-bearing plan requires the exact same evidence."""
    options = {"associations", "expectedRevision", "previewOnly", "impactHash"}
    if type(payload.get("previewOnly", False)) is not bool:
        raise ApiError("API_INPUT_INVALID", "previewOnly 必须为布尔值")
    with configuration_lock(workspace):
        current = settings(workspace)
        pending = pending_selection(workspace, current)
        systems = project_metadata(workspace).get("systems", [])
        revision = _revision(workspace, current, pending, systems)
        if payload.get("expectedRevision", revision) != revision:
            raise ApiError("API_SCOPE_STALE", "同步范围已变化，请重新打开选择")
        original = pending["settings"] if pending else current
        selected = validate_scope_selection({k: v for k, v in payload.items() if k not in options}, original)
        if not selected["allSystems"] and not selected["systemIds"]:
            raise ApiError("API_INPUT_INVALID", "请至少选择一个子系统")
        if not current["serverUrl"]:
            raise ApiError("API_CONFIG_REQUIRED", "请先配置 API 项目地址")
        mapping = _mapping(payload, selected, systems)
        recovery = (pending or {}).get("recoveryOperationId")
        previous_map = pending.get("associations") if pending else None
        unchanged = (_same_selection(selected, original)
                     and mapping == (previous_map or associations(systems, original)))
        response = {"pendingScope": pending["settings"] if pending else None, "changed": False,
                    "scopeRevision": revision}
        if unchanged and not payload.get("previewOnly") and not pending:
            return response
        restore = bool(pending and not unchanged and _same_selection(selected, current)
                       and mapping == associations(systems, current))
        if restore:
            review = {"impactHash": digest(revision + "restore"), "restoreCurrent": True}
        else:
            store = ApiStore(workspace)
            _, excluded, _ = snapshot(workspace, store, selected, mapping)
            review = impact(workspace, current, selected, mapping, excluded, recovery=recovery)
        if unchanged and pending and (review or {}).get("impactHash") == pending.get("impactHash"):
            return response
        if review and payload.get("impactHash") != review["impactHash"]:
            if "impactHash" in payload:
                raise ApiError("API_SCOPE_STALE", "退出范围的影响已变化，请重新预览")
            return {**response, **review, "requiresConfirmation": True}
        if payload.get("previewOnly"):
            return {**response, "requiresConfirmation": False}
        if restore:
            clear_pending_scope(workspace)
            record = None
        else:
            record = remember(workspace, current, selected, mapping, review=review, recovery=recovery)
        return {"pendingScope": record["settings"] if record else None, "changed": True,
                "scopeRevision": _revision(workspace, current, record, systems)}


def restore_selection(workspace, before, project, operation):
    """Called under the configuration lock, before reporting an interrupted transition."""
    try:
        actual = settings(workspace)
        if actual != before:
            if actual != operation.get("settings"):
                raise ApiError("API_SCOPE_STALE", "项目设置另有变化，未覆盖，请检查当前和待应用范围")
            actual = configure(workspace, {key: before[key] for key in (
                "systemIds", "dataSourceIds", "allSystems", "includeProjectFiles")})
        operation.update(settings=actual, settingsSaved=False)
        if project is not None and project_metadata(workspace) != project:
            save_project(workspace, project.get("systems", []), project.get("dataSources", []))
    except (ApiError, OSError, ValueError, RuntimeError) as error:
        operation.update(settingsSaved=None, restoreError=str(error))


def _dirty_paths(workspace):
    path = workspace['contextDir'] / 'api' / 'editors.json'
    try:
        state = json.loads(path.read_text(encoding='utf-8'))
    except FileNotFoundError:
        return set()
    return {item['path'] for entry in state.values() if _live(entry['pid'])
            for item in entry['documents'] if item['dirty']}


def _has_symlink(root, path):
    relative = path.relative_to(root)
    current = root
    for part in relative.parts:
        current = current / part
        if current.is_symlink():
            return True
    return False


def _file_identity(info):
    return (info.st_dev, info.st_ino, info.st_size, info.st_mtime_ns, info.st_ctime_ns, stat.S_IMODE(info.st_mode))


def snapshot(workspace, store, proposed, mapping):
    selected = set(mapping) if proposed['allSystems'] else set(proposed['systemIds'])
    rows = []
    if store.path.is_file():
        with closing(sqlite3.connect(store.path)) as conn:
            rows = conn.execute('SELECT path,metadata,readonly FROM source ORDER BY path').fetchall()
    metadata_complete = not (selected - set(mapping)) and (not proposed['allSystems'] or bool(mapping))
    current_settings = settings(workspace)
    if not metadata_complete and (rows or current_settings['systemIds'] or current_settings['allSystems'] or current_settings['dataSourceIds']):
        raise ApiError('API_SCOPE_METADATA_REQUIRED', '项目子系统目录未包含所选范围，请先刷新子系统列表后重新选择')
    target = {'systemIds': selected, 'dataSourceIds': set(proposed['dataSourceIds']),
              'includeProjectFiles': proposed['includeProjectFiles']}
    target['dataSourceIds'].update(mapping[sid] for sid in selected & mapping.keys() if mapping[sid])
    current = active_scope(workspace)
    registered = {row[0] for row in rows}
    dirty = _dirty_paths(workspace)
    excluded = {}; blocked = []
    roots = {('systems', sid) for sid in current['systemIds'] - target['systemIds']}
    roots.update(('datasources', ds) for ds in current['dataSourceIds'] - target['dataSourceIds'])
    for path, rawmeta, readonly in rows:
        meta = json.loads(rawmeta)
        if in_scope(workspace, path, meta, scope=target):
            continue
        parts = path.split('/')
        if len(parts) > 1 and parts[0] in {'systems', 'datasources'}:
            roots.add((parts[0], parts[1]))
        target_path = store._path(path)
        if _has_symlink(store.root, target_path):
            blocked.append((path, 'SYMLINK')); continue
        if target_path.exists() and not target_path.is_file():
            blocked.append((path, 'PATH_NOT_FILE')); continue
        identity = _file_identity(target_path.stat()) if target_path.is_file() else None
        raw = target_path.read_bytes() if identity is not None else None
        if identity is not None and _file_identity(target_path.stat()) != identity:
            raise ApiError('API_SCOPE_STALE', f'检查期间源码已变化，请重新选择：{path}')
        current_hash = hashlib.sha256(raw).hexdigest() if raw is not None else None
        base_hash = meta.get('remoteHash')
        if not base_hash:
            with closing(sqlite3.connect(store.path)) as conn:
                content = conn.execute('SELECT content FROM source WHERE path=?', (path,)).fetchone()[0]
                base_hash = digest(baseline.decode(content))
        reason = ('DIRTY' if path in dirty else 'CONFLICT' if store._conflict_path(path).is_file()
                  else 'REMOTE_DELETED' if meta.get('remoteDeleted') else
                  'MODIFIED' if current_hash is not None and current_hash != base_hash else None)
        if reason:
            blocked.append((path, reason))
        excluded[path] = {'hash': current_hash, 'identity': identity, 'baseHash': base_hash, 'metadata': rawmeta,
                          'readonly': readonly}
    managed = {'systems': ('pages', 'system-script'), 'datasources': ('procedures', 'tables', 'views')}
    for kind, identifier in sorted(roots):
        for area in managed[kind]:
            root = store.root / kind / identifier / area
            relative_root = f'{kind}/{identifier}/{area}'
            if _has_symlink(store.root, root):
                blocked.append((relative_root, 'SYMLINK')); continue
            for path in dirty - registered:
                if path.startswith(relative_root + '/'):
                    blocked.append((path, 'DIRTY'))
            if not root.is_dir():
                continue
            def fail_scan(error):
                raise error
            for directory, subdirs, files in os.walk(root, followlinks=False, onerror=fail_scan):
                for name in list(subdirs):
                    if name.startswith('.'):
                        subdirs.remove(name); continue
                    candidate = Path(directory) / name
                    if candidate.is_symlink():
                        blocked.append((candidate.relative_to(store.root).as_posix(), 'SYMLINK'))
                        subdirs.remove(name)
                for name in files:
                    if name.startswith('.'):
                        continue
                    candidate = Path(directory) / name
                    relative = candidate.relative_to(store.root).as_posix()
                    if relative not in registered and relative not in dirty:
                        blocked.append((relative, 'UNREGISTERED'))
    if excluded:
        check_pending(store, excluded)
    if blocked:
        detail = ', '.join(f'{path} ({reason})' for path, reason in blocked[:100])
        raise ApiError('API_SCOPE_LOCAL_CHANGES', f'退出范围存在 {len(blocked)} 项本地修改、草稿或未登记文件，请先处理并重新选择：{detail}')
    return target, excluded, metadata_complete


def _remove_backed_up(target, expected, mode):
    # Windows refuses unlink on read-only exports. A sharing violation must
    # not leave an otherwise unchanged export writable.
    if os.name != "nt" or not expected["readonly"] or mode & stat.S_IWUSR:
        target.unlink()
        return
    target.chmod(mode | stat.S_IWUSR)
    try:
        target.unlink()
    except OSError:
        if target.is_file() and not target.is_symlink() and _file_identity(target.stat())[:2] == expected["identity"][:2]:
            target.chmod(mode)
        raise


def interrupted_cleanup(store, directory, record):
    """Reconstruct only removals with a verified backup, never declare the batch complete."""
    record["complete"] = False
    backup = directory / "cleanup"
    cleanup = record["cleanup"]
    try:
        manifest_path = backup / "manifest.ndjson"
        if _has_symlink(store.directory, manifest_path):
            raise ValueError("invalid backup manifest")
        with manifest_path.open("rb") as manifest:
            cleanup.update(removedPaths=[], removedCount=0, backupPath=str(backup))
            for line in manifest:
                if not line.endswith(b"\n"):
                    raise ValueError("incomplete manifest")
                entry = json.loads(line)
                path = entry["path"]
                target = store._path(path)
                filename = digest(path) + ".bin"
                if (entry["backupFile"] != filename or _has_symlink(store.directory, backup / filename)
                        or _has_symlink(store.root, target)):
                    raise ValueError("invalid backup path")
                with (backup / filename).open("rb") as source:
                    if hashlib.file_digest(source, "sha256").hexdigest() != entry["sha256"]:
                        raise ValueError("invalid backup content")
                try:
                    target.lstat()
                except FileNotFoundError:
                    cleanup["removedCount"] += 1
                    if len(cleanup["removedPaths"]) < 100:
                        cleanup["removedPaths"].append(path)
    except (ApiError, OSError, KeyError, TypeError, ValueError):
        cleanup["blocked"].append("CLEANUP_EVIDENCE_INCOMPLETE")
    cleanup["truncated"] = cleanup["removedCount"] > len(cleanup["removedPaths"])
    record["removedPaths"] = cleanup["removedPaths"]
    return record


def cleanup_excluded(workspace, store, operation, excluded):
    backup = store.directory / 'operations' / operation['operationId'] / 'cleanup'
    cleanup = operation['cleanup']
    dirty_lock = store.directory / 'editors.lock'
    with file_lock(store.directory / 'source.lock'):
        with closing(sqlite3.connect(store.path)) as conn, conn:
            for path, expected in excluded.items():
                with file_lock(dirty_lock):
                    if path in _dirty_paths(workspace):
                        raise ApiError('API_SCOPE_LOCAL_CHANGES', f'清理前出现未保存草稿，请处理并重新选择：{path}')
                    row = conn.execute('SELECT metadata,readonly FROM source WHERE path=?', (path,)).fetchone()
                    target = store._path(path)
                    if not row or row[0] != expected['metadata'] or row[1] != expected['readonly'] or store._conflict_path(path).is_file():
                        raise ApiError('API_SCOPE_STALE', f'清理前源码基线已变化：{path}')
                    if not json.loads(row[0]).get('remoteHash'):
                        content = conn.execute('SELECT content FROM source WHERE path=?', (path,)).fetchone()[0]
                        if digest(baseline.decode(content)) != expected['baseHash']:
                            raise ApiError('API_SCOPE_STALE', f'清理前源码基线已变化：{path}')
                    if expected['hash'] is None:
                        if _has_symlink(store.root, target) or target.exists():
                            raise ApiError('API_SCOPE_STALE', f'清理前源码路径已变化：{path}')
                        conn.execute('DELETE FROM source WHERE path=?', (path,))
                        continue
                    if _has_symlink(store.root, target) or not target.is_file():
                        raise ApiError('API_SCOPE_STALE', f'清理前源码路径已变化：{path}')
                    if _file_identity(target.stat()) != expected['identity']:
                        raise ApiError('API_SCOPE_LOCAL_CHANGES', f'清理前源码身份或状态已变化，请处理并重新选择：{path}')
                    raw = target.read_bytes()
                    if hashlib.sha256(raw).hexdigest() != expected['hash']:
                        raise ApiError('API_SCOPE_LOCAL_CHANGES', f'清理前源码已修改，请处理并重新选择：{path}')
                    mode = stat.S_IMODE(target.stat().st_mode)
                    backup_file = hashlib.sha256(path.encode()).hexdigest() + '.bin'
                    atomic_bytes(backup / backup_file, raw)
                    cleanup['backupPath'] = str(backup)
                    if hashlib.sha256((backup / backup_file).read_bytes()).hexdigest() != expected['hash']:
                        raise ApiError('API_SCOPE_BACKUP_FAILED', f'源码备份核验失败：{path}')
                    with open(backup / 'manifest.ndjson', 'a', encoding='utf-8',
                              opener=lambda name, flags: os.open(name, flags, 0o600)) as manifest:
                        manifest.write(json.dumps({'path': path, 'sha256': expected['hash'], 'mode': mode,
                                                   'backupFile': backup_file}, ensure_ascii=False) + '\n')
                        manifest.flush(); os.fsync(manifest.fileno())
                    if _file_identity(target.stat()) != expected['identity']:
                        raise ApiError('API_SCOPE_LOCAL_CHANGES', f'备份期间源码已变化，请处理并重新选择：{path}')
                    _remove_backed_up(target, expected, mode)
                    conn.execute('DELETE FROM source WHERE path=?', (path,))
                    cleanup['removedCount'] += 1
                    if len(cleanup['removedPaths']) < 100:
                        cleanup['removedPaths'].append(path)
                    parent = target.parent
                    while parent != store.root and parent.is_relative_to(store.root):
                        try: parent.rmdir()
                        except OSError: break
                        parent = parent.parent
