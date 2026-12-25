"""Unified workspace dialect and platform version resolver keyed by workspaceKey."""

from __future__ import annotations

import json
import re
from pathlib import Path

from common.persistence import atomic_text, file_lock
from common.runtime_paths import runtime_home_context, workspace_root
from common.workspace_identity import validate_workspace_key


SUPPORTED_DIALECTS = ("1.5", "2.0")
GUARD_REGISTERED_VERSIONS = ("1.5", "2.0", "3.0.0")
_V15_RE = re.compile(r"^v?1\.5(?:\.\d+)*$", re.IGNORECASE)
_V2_RE = re.compile(r"^v?2(?:\.\d+)*$", re.IGNORECASE)
_V3_RE = re.compile(r"^v?3(?:\.\d+)*$", re.IGNORECASE)


def map_version_to_dialect(version: str | None) -> str | None:
    """Map a Guthon platform version string to a supported dialect ('1.5' or '2.0')."""
    if not isinstance(version, str):
        return None
    raw = version.strip()
    if not raw:
        return None
    if raw == "1.5" or _V15_RE.fullmatch(raw):
        return "1.5"
    if raw == "2.0" or _V2_RE.fullmatch(raw):
        return "2.0"
    if raw == "3.0.0" or _V3_RE.fullmatch(raw):
        return "2.0"
    return None


def normalize_registered_version(version: str) -> str:
    """Normalize a version value to a Guard-compatible api-versions.json entry."""
    if not isinstance(version, str) or not version.strip():
        raise ValueError("谷神版本必须为非空字符串（支持 1.5、2.0、3.0.0）")
    raw = version.strip()
    if raw in GUARD_REGISTERED_VERSIONS:
        return raw
    if _V15_RE.fullmatch(raw):
        return "1.5"
    if _V2_RE.fullmatch(raw):
        return "2.0"
    if _V3_RE.fullmatch(raw):
        return "3.0.0"
    raise ValueError(f"不支持的谷神版本：{version}（支持 1.5、2.0、3.0.0）")


def _safe_space_root(home: Path | str | None, workspace: dict | None = None) -> Path:
    if isinstance(workspace, dict) and workspace.get("spaceRoot"):
        return Path(workspace["spaceRoot"]).expanduser().resolve()
    home_path = Path(home).expanduser().resolve() if home is not None else None
    if home_path is None:
        return workspace_root()
    try:
        return workspace_root(home_path)
    except (ValueError, SystemExit, OSError):
        return (home_path / "var").resolve()


def inspect_api_index(space_root: Path) -> dict:
    """Inspect .guthon/api-index.json without raising on missing or corrupt files."""
    index_path = space_root / ".guthon" / "api-index.json"
    if not index_path.is_file():
        return {
            "path": str(index_path),
            "present": False,
            "available": False,
            "schemaVersion": None,
            "dialects": [],
            "versions": {},
            "error": None,
        }
    try:
        payload = json.loads(index_path.read_text(encoding="utf-8"))
    except (OSError, ValueError) as error:
        return {
            "path": str(index_path),
            "present": True,
            "available": False,
            "schemaVersion": None,
            "dialects": [],
            "versions": {},
            "error": f"API 索引 JSON 无效：{error}",
        }
    if not isinstance(payload, dict):
        return {
            "path": str(index_path),
            "present": True,
            "available": False,
            "schemaVersion": None,
            "dialects": [],
            "versions": {},
            "error": "API 索引根节点必须为对象",
        }
    schema = payload.get("schemaVersion", 1)
    if type(schema) is not int or schema not in (1, 2):
        return {
            "path": str(index_path),
            "present": True,
            "available": False,
            "schemaVersion": schema if isinstance(schema, int) else None,
            "dialects": [],
            "versions": {},
            "error": f"不支持的 API 索引版本：{schema}",
        }
    versions: dict[str, set[str]] = {}
    if schema == 2:
        records = payload.get("versions")
        if not isinstance(records, dict):
            return {
                "path": str(index_path),
                "present": True,
                "available": False,
                "schemaVersion": 2,
                "dialects": [],
                "versions": {},
                "error": "schemaVersion 2 API 索引缺少 versions 对象",
            }
        for key, record in records.items():
            if not isinstance(record, dict) or not isinstance(record.get("apis"), list):
                return {
                    "path": str(index_path),
                    "present": True,
                    "available": False,
                    "schemaVersion": 2,
                    "dialects": [],
                    "versions": {},
                    "error": f"API 索引方言 {key} 结构无效",
                }
            apis = {item for item in record["apis"] if isinstance(item, str) and item.strip()}
            if apis:
                versions[str(key)] = apis
        dialects = sorted(versions)
        return {
            "path": str(index_path),
            "present": True,
            "available": bool(dialects),
            "schemaVersion": 2,
            "dialects": dialects,
            "versions": versions,
            "error": None if dialects else "API 索引为空",
        }
    apis_raw = payload.get("apis")
    if not isinstance(apis_raw, list):
        return {
            "path": str(index_path),
            "present": True,
            "available": False,
            "schemaVersion": 1,
            "dialects": [],
            "versions": {},
            "error": "schemaVersion 1 API 索引缺少 apis 数组",
        }
    apis = {item for item in apis_raw if isinstance(item, str) and item.strip()}
    fixed = payload.get("guthonVersion")
    if isinstance(fixed, str) and fixed.strip():
        versions[fixed.strip()] = apis
        dialects = [fixed.strip()] if apis else []
    else:
        versions[""] = apis
        dialects = []
    return {
        "path": str(index_path),
        "present": True,
        "available": bool(apis),
        "schemaVersion": 1,
        "dialects": dialects,
        "versions": versions,
        "error": None if apis else "API 索引为空",
    }


def load_api_index_symbols(home: Path | str, dialect: str | None = None) -> set[str]:
    """Query 1.5, 2.0, or common-intersection symbols from .guthon/api-index.json."""
    space_root = _safe_space_root(home)
    info = inspect_api_index(space_root)
    if not info["available"]:
        return set()
    versions: dict[str, set[str]] = info["versions"]
    mapped = None
    if dialect is not None:
        mapped = map_version_to_dialect(dialect)
        if mapped is None:
            raise ValueError(f"不支持的谷神方言版本：{dialect}")
    if "" in versions:
        return set(versions[""])
    if mapped is not None:
        return set(versions.get(mapped, set()))
    if not versions:
        return set()
    return set.intersection(*versions.values())


def read_api_versions_file(space_root: Path) -> tuple[dict[str, str], str | None]:
    """Read <spaceRoot>/.guthon/api-versions.json and return (workspaces, error)."""
    path = space_root / ".guthon" / "api-versions.json"
    if not path.is_file():
        return {}, None
    try:
        payload = json.loads(path.read_text(encoding="utf-8"))
    except (OSError, ValueError) as error:
        return {}, f"api-versions.json 无法读取或 JSON 无效：{error}"
    if not isinstance(payload, dict) or not isinstance(payload.get("workspaces"), dict):
        return {}, "api-versions.json 必须包含 workspaces 对象"
    workspaces: dict[str, str] = {}
    for key, value in payload["workspaces"].items():
        try:
            validated_key = validate_workspace_key(key)
        except ValueError:
            return {}, f"api-versions.json 包含无效工作区键：{key}"
        if not isinstance(value, str) or map_version_to_dialect(value) is None:
            return {}, f"api-versions.json 包含无效谷神版本：{key}={value!r}"
        workspaces[validated_key] = value.strip()
    return workspaces, None


def _resolve_workspace_record(home: Path | str | None, workspace_key: str, *, config: dict | None = None) -> dict | None:
    if not home or not workspace_key:
        return None
    home_path = Path(home).expanduser().resolve()
    try:
        from common import gusen_hub

        with runtime_home_context(home_path):
            loaded = config if config is not None else gusen_hub.load_config()
            return gusen_hub.resolve_workspace(loaded, workspace_key)
    except (ValueError, OSError, SystemExit, KeyError):
        return None


def _last_login_version(workspace: dict | None, workspace_key: str | None) -> tuple[str | None, str | None]:
    if not isinstance(workspace, dict) or not workspace_key:
        return None, None
    context_dir = workspace.get("contextDir")
    if not context_dir:
        return None, None
    path = Path(context_dir) / "api" / "last-login.json"
    if not path.is_file():
        return None, None
    try:
        payload = json.loads(path.read_text(encoding="utf-8"))
    except (OSError, ValueError):
        return None, None
    if not isinstance(payload, dict):
        return None, None
    if payload.get("workspaceKey") != workspace_key:
        return None, None
    for field in ("mainVersion", "dateVersion"):
        raw = payload.get(field)
        if isinstance(raw, str) and raw.strip():
            mapped = map_version_to_dialect(raw)
            if mapped is not None:
                return raw.strip(), mapped
    return None, None


def resolve_workspace_dialect(
    home: Path | str | None,
    workspace_key: str | None = None,
    *,
    guthon_version: str | None = None,
    workspace: dict | None = None,
    config: dict | None = None,
) -> dict:
    """Resolve workspace dialect strictly scoped by workspaceKey."""
    if workspace is not None and not workspace_key:
        workspace_key = workspace.get("workspaceKey")
    if workspace_key is not None and workspace_key != "":
        workspace_key = validate_workspace_key(workspace_key)
    else:
        workspace_key = None

    if workspace is None and workspace_key is not None and home is not None:
        workspace = _resolve_workspace_record(home, workspace_key, config=config)

    space_root = _safe_space_root(home, workspace)
    index_info = inspect_api_index(space_root)

    platform_version: str | None = None
    dialect: str | None = None
    source = "unspecified"
    confirmed = False

    # 1. Explicit guthon_version argument
    if guthon_version is not None and str(guthon_version).strip():
        raw = str(guthon_version).strip()
        mapped = map_version_to_dialect(raw)
        if mapped is None:
            raise ValueError(f"不支持的谷神版本：{guthon_version}（支持 1.5、2.0、3.0.0）")
        platform_version = raw
        dialect = mapped
        source = "explicit"
        confirmed = True

    # 2. <workspaceRoot>/.guthon/api-versions.json (workspaces[workspaceKey])
    if dialect is None and workspace_key is not None:
        registered, _error = read_api_versions_file(space_root)
        registered_version = registered.get(workspace_key)
        if registered_version is not None:
            mapped = map_version_to_dialect(registered_version)
            if mapped is not None:
                platform_version = registered_version
                dialect = mapped
                source = "api-versions.json"
                confirmed = True

    # 3. Workspace config guthonVersion
    if dialect is None and isinstance(workspace, dict):
        cfg_version = workspace.get("guthonVersion")
        if cfg_version is None and isinstance(workspace.get("config"), dict):
            cfg_version = workspace["config"].get("guthonVersion")
        if isinstance(cfg_version, str) and cfg_version.strip():
            mapped = map_version_to_dialect(cfg_version)
            if mapped is not None:
                platform_version = cfg_version.strip()
                dialect = mapped
                source = "workspace-config"
                confirmed = True

    # 4. API last-login.json (mainVersion / dateVersion)
    if dialect is None and workspace_key is not None:
        login_version, login_dialect = _last_login_version(workspace, workspace_key)
        if login_dialect is not None:
            platform_version = login_version
            dialect = login_dialect
            source = "api-last-login"
            confirmed = False

    return {
        "workspaceKey": workspace_key,
        "platformVersion": platform_version,
        "dialect": dialect,
        "confirmed": confirmed,
        "source": source,
        "fallbackMode": "exact" if dialect in SUPPORTED_DIALECTS else "common-set",
        "apiIndexAvailable": bool(index_info["available"]),
        "availableDialects": list(index_info["dialects"]),
    }


def set_workspace_dialect(home: Path | str, workspace_key: str, version: str | None) -> dict:
    """Atomically update <workspaceRoot>/.guthon/api-versions.json for one workspaceKey."""
    key = validate_workspace_key(workspace_key)
    home_path = Path(home).expanduser().resolve()
    space_root = _safe_space_root(home_path)
    guthon_dir = space_root / ".guthon"
    versions_path = guthon_dir / "api-versions.json"

    normalized: str | None = None
    if version is not None and str(version).strip():
        normalized = normalize_registered_version(str(version))

    if guthon_dir.is_symlink():
        raise ValueError(f"拒绝写入符号链接目录：{guthon_dir}")
    guthon_dir.mkdir(parents=True, exist_ok=True)
    if versions_path.is_symlink():
        raise ValueError(f"拒绝写入符号链接文件：{versions_path}")
    try:
        versions_path.resolve().relative_to(space_root.resolve())
    except ValueError as error:
        raise ValueError(f"api-versions.json 路径超出工作区根目录：{versions_path}") from error
    with file_lock(guthon_dir / ".api-versions.lock"):
        payload: dict = {"schemaVersion": 1, "workspaces": {}}
        if versions_path.is_file():
            try:
                existing = json.loads(versions_path.read_text(encoding="utf-8"))
            except (OSError, ValueError) as error:
                raise ValueError(f"无法读取现有 api-versions.json：{error}") from error
            if not isinstance(existing, dict) or not isinstance(existing.get("workspaces"), dict):
                raise ValueError("现有 api-versions.json 结构无效，未覆盖")
            payload = {
                **existing,
                "schemaVersion": existing.get("schemaVersion", 1),
                "workspaces": dict(existing["workspaces"]),
            }
        if normalized is None:
            payload["workspaces"].pop(key, None)
        else:
            payload["workspaces"][key] = normalized
        atomic_text(versions_path, json.dumps(payload, ensure_ascii=False, indent=2) + "\n")

    return resolve_workspace_dialect(home_path, key)
