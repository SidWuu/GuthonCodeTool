"""Install, inspect, and aggregate team governance and project health."""
from __future__ import annotations

from contextlib import closing
import hashlib
import json
import os
from pathlib import Path
import re
import shutil
import sqlite3
import subprocess
import sys
import tempfile
from urllib.parse import urlsplit

from common import setup_progress
from common.command_errors import CommandError
from common.runtime_paths import runtime_home_context, workspace_root
from common.workspace_dialect import inspect_api_index, read_api_versions_file, resolve_workspace_dialect
from common.workspace_identity import validate_workspace_key


AGENTS_BEGIN = b"<!-- BEGIN GUTHON TEAM RULES -->"
AGENTS_END = b"<!-- END GUTHON TEAM RULES -->"
_STANDARDS_VERSION_RE = re.compile(r"^\d{4}\.\d{2}\.\d{2}\.\d+$")
_WRAPPER_FILES = (
    "tools/guthon-lint",
    "tools/guthon-lint.cmd",
    "tools/guthon-lint.ps1",
    "tools/guthon-python",
    "tools/guthon-python.cmd",
)
_CRITICAL_BUNDLE_FILES = {
    ".guthon/bin/guthon_lint.py",
    ".guthon/api-index.json",
}
_API_UPLOAD_TERMINAL_STAGES = {
    "REMOTE_READBACK_VERIFIED",
    "UNCHANGED",
    "ALREADY_REMOTE",
    "REJECTED_BEFORE_WRITE",
    "FAILED",
    "REMOTE_REJECTED",
}
_API_RESULT_PENDING_STAGES = {
    "UNKNOWN",
    "REMOTE_REQUEST_STARTED",
    "REMOTE_ACKNOWLEDGED",
    "REMOTE_REQUEST_PREPARED",
    "REMOTE_VERIFIED_LOCAL_CONFLICT",
}


GIT_AUTH_FAILURE = re.compile(
    r"could not read (?:username|password)|authentication failed|http basic: access denied"
    r"|permission denied \(publickey|host key verification failed|returned error: (?:401|403)\b",
    re.IGNORECASE,
)


def _source(value):
    # Explicit local Git checkouts are useful for development and offline testing.
    # Clone main even for a local checkout so working tree edits are never used.
    local = Path(value).expanduser()
    if local.is_absolute() and local.is_dir():
        return str(local.resolve())
    try:
        url = urlsplit(value)
        if (
            url.scheme in {"ssh", "https", "http"} and url.hostname and url.path.strip("/")
            and not url.password and not url.query and not url.fragment
            and (url.scheme == "ssh" or not url.username)
            and not re.search(r'[\x00-\x20"\\]', value)
        ):
            return value
    except ValueError:
        pass
    raise CommandError("TEAM_SOURCE_INVALID", "请提供团队的内网 Git 地址（不含密码或令牌），或本机 Git 仓库的绝对路径")


def _windows_governance_python() -> str | None:
    candidates: list[tuple[Path, tuple[str, ...]]] = []
    if configured := os.environ.get("GUTHON_PYTHON"):
        path = Path(configured)
        if path.is_absolute():
            candidates.append((path, ()))
        elif found := shutil.which(configured):
            candidates.append((Path(found), ()))

    local = Path(os.environ.get("LOCALAPPDATA", ""))
    if local.is_absolute():
        # Existing Windows installations may have registered a local runtime.
        managed = local / "Guthon"
        try:
            bundle_id = (managed / "python-version.txt").read_text(encoding="utf-8").strip()
        except (OSError, UnicodeError):
            bundle_id = ""
        if re.fullmatch(r"[a-f0-9]{20}", bundle_id):
            candidates.append((managed / "runtimes" / bundle_id / "python.exe", ()))

    directories = [Path(item.strip('"')) for item in os.get_exec_path()]
    python_names = ("python.exe", "python3.exe")
    candidates.extend((directory / name, ()) for directory in directories for name in python_names)
    windows = Path(os.environ.get("SystemRoot") or os.environ.get("WINDIR") or "")
    launcher_dirs = [*directories, windows, local / "Programs/Python/Launcher"]
    candidates.extend((directory / "py.exe", ("-3",)) for directory in launcher_dirs)

    # Discovery only queries installed runtimes, including through the Python launcher.
    env = {**os.environ, "PYTHON_MANAGER_AUTOMATIC_INSTALL": "false"}
    env.pop("PYLAUNCHER_ALLOW_INSTALL", None)
    env.pop("PYLAUNCHER_ALWAYS_INSTALL", None)
    probe = "import sys\nif sys.version_info < (3, 10): sys.exit(1)\nprint(sys.executable)"
    for candidate, args in dict.fromkeys(candidates):
        if not candidate.is_absolute():
            continue
        # The WindowsApps python/python3 aliases can fail with 9009 or open the Store.
        if candidate.parent.name.casefold() == "windowsapps" and candidate.name.casefold() in python_names:
            continue
        try:
            if not candidate.is_file():
                continue
            result = subprocess.run(
                [str(candidate), *args, "-X", "utf8", "-B", "-c", probe],
                env=env, stdin=subprocess.DEVNULL, capture_output=True, text=True,
                encoding="utf-8", errors="replace", timeout=5,
            )
            if result.returncode == 0:
                executable = Path(result.stdout.strip())
                if executable.is_absolute() and executable.is_file():
                    return str(executable)
        except (OSError, subprocess.TimeoutExpired):
            continue
    return None


def sync_team_governance(workspace, source):
    setup_progress.begin("检查团队规则运行环境")
    source = _source(source)
    frozen = getattr(sys, "frozen", False)
    if frozen and sys.platform == "win32":
        python = _windows_governance_python()
        if not python:
            raise CommandError(
                "TEAM_PYTHON_MISSING",
                "未找到可用的 Python。请安装 Python 3.10 或更新版本，重新打开 IDE 后重试。"
                "使用已安装的解释器时，可将 GUTHON_PYTHON 设为其完整路径。",
            )
    else:
        python = os.environ.get("GUTHON_PYTHON") or (
            shutil.which("python3") or shutil.which("python") if frozen else sys.executable
        )
    if not python:
        raise CommandError("TEAM_PYTHON_MISSING", "未找到团队规范安装所需的 Python 3，请设置 GUTHON_PYTHON")
    env = {**os.environ, "GIT_TERMINAL_PROMPT": "0", "LC_ALL": "C",
           "GIT_SSH_COMMAND": os.environ.get("GIT_SSH_COMMAND") or "ssh -o BatchMode=yes -o ConnectTimeout=10"}

    def run(command, phase, timeout, *, allow_check_failure=False, git_auth=False):
        setup_progress.begin(phase)
        interactive = git_auth and sys.stdin.isatty() and sys.stderr.isatty()
        if interactive:
            timeout = 300
        try:
            if interactive:
                # Leave Git's prompts attached to the terminal. Keep its stdout out of CLI JSON.
                result = subprocess.run(command, env={**os.environ, "GIT_TERMINAL_PROMPT": "1"},
                                        stdout=subprocess.DEVNULL, timeout=timeout)
            else:
                result = subprocess.run(command, env=env if git_auth else os.environ, stdin=subprocess.DEVNULL,
                                        capture_output=True, text=True, encoding="utf-8",
                                        errors="replace", timeout=timeout)
        except subprocess.TimeoutExpired as error:
            raise CommandError("SETUP_STAGE_TIMEOUT", f"{phase} · 等待超过 {timeout} 秒。") from error
        except OSError as error:
            raise CommandError("TEAM_SYNC_FAILED", f"{phase}失败：{type(error).__name__}") from error
        if result.returncode and not allow_check_failure:
            detail = ((result.stderr or "").strip() or (result.stdout or "").strip())[-4000:]
            if git_auth and GIT_AUTH_FAILURE.search(detail):
                raise CommandError("TEAM_GIT_AUTH_REQUIRED", f"guthon-team 需要 Git 认证或仓库权限：{detail}")
            raise CommandError("TEAM_SYNC_FAILED", f"{phase}失败：{detail or result.returncode}")
        return result

    with tempfile.TemporaryDirectory(prefix="guthon-team-") as temporary:
        checkout = Path(temporary) / "team"
        run(["git", "clone", "--no-local", "--depth", "1", "--single-branch", "--branch", "main",
             "--no-tags", "--", source, str(checkout)], "克隆 guthon-team 的 main", 40, git_auth=True)
        script = checkout / "plugins/guthon-guard/scripts/guthon_workspace.py"
        if not script.is_file():
            raise CommandError("TEAM_SOURCE_INVALID", "guthon-team 的 main 缺少工作区安装器")
        command = [python, "-X", "utf8", "-B", str(script)]
        target = ["--workspace", str(workspace)]
        status = run([*command, "status", *target], "检查团队规范", 15, allow_check_failure=True)
        hooks = run(["git", "-C", str(workspace), "config", "--local", "--get", "core.hooksPath"],
                    "检查 Git pre-commit", 10, allow_check_failure=True)
        if status.returncode == 0 and hooks.returncode == 0 and hooks.stdout.strip() == ".githooks":
            return
        # Preview and apply the same immutable bundle. The installer checks conflicts again on apply.
        run([*command, "init", *target, "--dry-run"], "预检查团队规范", 15)
        run([*command, "init", *target], "安装团队规范和开发门禁", 20)


def _sha256_file(path: Path) -> str:
    digest = hashlib.sha256()
    with path.open("rb") as stream:
        for chunk in iter(lambda: stream.read(1024 * 1024), b""):
            digest.update(chunk)
    return digest.hexdigest()


def _canonical_text_sha256(payload: bytes) -> str:
    text = payload.decode("utf-8")
    normalized = text.replace("\r\n", "\n").replace("\r", "\n").encode("utf-8")
    return hashlib.sha256(normalized).hexdigest()


def _read_lock_file(path: Path) -> dict:
    if not path.is_file():
        return {"present": False, "valid": False, "data": None, "error": None}
    try:
        data = json.loads(path.read_text(encoding="utf-8"))
    except (OSError, ValueError) as error:
        return {"present": True, "valid": False, "data": None, "error": f"锁文件 JSON 无效：{error}"}
    if (
        not isinstance(data, dict)
        or type(data.get("schemaVersion")) is not int
        or data["schemaVersion"] not in (1, 2)
        or not isinstance(data.get("files"), dict)
    ):
        return {"present": True, "valid": False, "data": None, "error": "锁文件结构或 schemaVersion 无效"}
    return {"present": True, "valid": True, "data": data, "error": None}


def _published_standards_version(team_source: str | Path | None) -> str | None:
    if not team_source:
        return None
    candidate = Path(team_source).expanduser()
    if not candidate.is_dir():
        return None
    for relative in ("standards.json", "plugins/guthon-guard/assets/workspace/standards.json"):
        manifest = candidate / relative
        if not manifest.is_file():
            continue
        try:
            payload = json.loads(manifest.read_text(encoding="utf-8"))
        except (OSError, ValueError):
            continue
        version = payload.get("standardsVersion") if isinstance(payload, dict) else None
        if isinstance(version, str) and version.strip():
            return version.strip()
    return None


def _version_tuple(version: str | None) -> tuple[int, ...] | None:
    if not isinstance(version, str) or not _STANDARDS_VERSION_RE.fullmatch(version.strip()):
        return None
    return tuple(int(part) for part in version.strip().split("."))


def _inspect_git_hook(space_root: Path) -> dict:
    pre_commit = space_root / ".githooks" / "pre-commit"
    pre_commit_present = pre_commit.is_file()
    pre_commit_executable = (
        os.access(pre_commit, os.X_OK) if (pre_commit_present and os.name != "nt") else (True if pre_commit_present else None)
    )
    try:
        top = subprocess.run(
            ["git", "-C", str(space_root), "rev-parse", "--show-toplevel"],
            stdin=subprocess.DEVNULL,
            capture_output=True,
            text=True,
            encoding="utf-8",
            errors="replace",
            timeout=10,
        )
    except (OSError, subprocess.TimeoutExpired):
        top = None
    is_git = bool(top is not None and top.returncode == 0 and top.stdout.strip())
    if not is_git:
        return {
            "isGitRepo": False,
            "hooksPath": None,
            "hooksPathConfigured": False,
            "gitConfigConflict": None,
            "preCommitPresent": pre_commit_present,
            "preCommitExecutable": pre_commit_executable,
            "ready": True,
        }
    try:
        configured = subprocess.run(
            ["git", "-C", str(space_root), "config", "--get", "core.hooksPath"],
            stdin=subprocess.DEVNULL,
            capture_output=True,
            text=True,
            encoding="utf-8",
            errors="replace",
            timeout=10,
        )
    except (OSError, subprocess.TimeoutExpired):
        configured = None

    hooks_path = None
    hooks_configured = False
    git_conflict = None
    if configured is not None:
        if configured.returncode == 0:
            value = configured.stdout.strip()
            hooks_path = value
            if value == ".githooks":
                hooks_configured = True
            else:
                git_conflict = value or "<空值>"
        elif configured.returncode == 1:
            hooks_path = None
            hooks_configured = False
    ready = hooks_configured and pre_commit_present and bool(pre_commit_executable) and git_conflict is None
    return {
        "isGitRepo": True,
        "hooksPath": hooks_path,
        "hooksPathConfigured": hooks_configured,
        "gitConfigConflict": git_conflict,
        "preCommitPresent": pre_commit_present,
        "preCommitExecutable": pre_commit_executable,
        "ready": ready,
    }


def _check_agents_conflict(space_root: Path, standards_lock: dict) -> bool:
    agents_path = space_root / "AGENTS.md"
    if not agents_path.is_file():
        return True
    try:
        current = agents_path.read_bytes()
    except OSError:
        return True
    block_hash = standards_lock.get("agentBlockHash")
    if isinstance(block_hash, str) and block_hash:
        if current.count(AGENTS_BEGIN) != 1 or current.count(AGENTS_END) != 1:
            return True
        start = current.index(AGENTS_BEGIN)
        end = current.index(AGENTS_END) + len(AGENTS_END)
        if start >= end:
            return True
        try:
            return _canonical_text_sha256(current[start:end]) != block_hash
        except UnicodeDecodeError:
            return True
    locked_hash = standards_lock.get("files", {}).get("AGENTS.md")
    if isinstance(locked_hash, str) and locked_hash:
        try:
            return _canonical_text_sha256(current) != locked_hash
        except UnicodeDecodeError:
            return True
    return False


def _registered_workspace_keys(home_path: Path, workspace_key: str | None) -> list[str]:
    if workspace_key:
        try:
            return [validate_workspace_key(workspace_key)]
        except ValueError:
            return []
    try:
        from common import gusen_hub

        with runtime_home_context(home_path):
            config = gusen_hub.load_config()
            return [item["workspaceKey"] for item in gusen_hub.list_workspaces(config, errors=[])]
    except (ValueError, TypeError, OSError, SystemExit):
        return []


def inspect_team_governance(
    home: Path | str,
    *,
    workspace_key: str | None = None,
    team_source: str | Path | None = None,
) -> dict:
    """Read-only inspection of installed standards, linter bundle, hooks, and conflicts."""
    home_path = Path(home).expanduser().resolve()
    try:
        space_root = workspace_root(home_path)
    except (ValueError, SystemExit, OSError):
        space_root = (home_path / "var").resolve()

    guthon_dir = space_root / ".guthon"
    config_path = guthon_dir / "config.json"
    linter_script = guthon_dir / "bin" / "guthon_lint.py"
    standards_lock_path = guthon_dir / "standards-lock.json"
    bootstrap_lock_path = guthon_dir / "bootstrap-lock.json"
    hook_runtime_path = guthon_dir / "hook-runtime.json"
    api_versions_path = guthon_dir / "api-versions.json"

    published_version = _published_standards_version(team_source)
    git_hook = _inspect_git_hook(space_root)

    # API versions inspection (even if governance not installed)
    api_versions_present = api_versions_path.is_file()
    registered_versions, api_versions_error = read_api_versions_file(space_root)
    registered_keys = _registered_workspace_keys(home_path, workspace_key)
    covered = [key for key in registered_keys if key in registered_versions]
    uncovered = [key for key in registered_keys if key not in registered_versions]
    api_versions_info = {
        "present": api_versions_present,
        "valid": api_versions_error is None,
        "workspaces": registered_versions,
        "registeredCount": len(registered_versions),
        "coveredWorkspaces": covered,
        "uncoveredWorkspaces": uncovered,
        "error": api_versions_error,
    }

    installed = any(
        path.exists()
        for path in (config_path, standards_lock_path, bootstrap_lock_path, linter_script)
    )
    if not installed:
        return {
            "ok": True,
            "workspaceRoot": str(space_root),
            "workspaceKey": workspace_key,
            "installed": False,
            "status": "not-installed",
            "governance": "not-installed",
            "standardsVersion": None,
            "publishedStandardsVersion": published_version,
            "updateAvailable": False,
            "pluginVersion": None,
            "rulesDirectory": None,
            "locks": {
                "standardsLock": {"present": False, "valid": False, "schemaVersion": None, "standardsVersion": None, "syncedAt": None, "source": None, "error": None},
                "bootstrapLock": {"present": False, "valid": False, "schemaVersion": None, "standardsVersion": None, "pluginVersion": None, "installedAt": None, "error": None},
                "versionMismatch": False,
            },
            "linter": {
                "present": False,
                "valid": False,
                "configPresent": False,
                "scriptPresent": False,
                "wrappers": {rel: (space_root / rel).is_file() for rel in _WRAPPER_FILES},
                "missingFiles": [],
                "hashMismatches": [],
            },
            "apiIndex": {
                "present": False,
                "valid": False,
                "schemaVersion": None,
                "dialects": [],
                "hashMatchesLock": None,
                "error": None,
            },
            "gitHook": git_hook,
            "hookRuntime": {
                "present": False,
                "valid": False,
                "pluginVersion": None,
                "event": None,
                "ready": None,
                "observedAt": None,
                "versionMatchesBootstrap": None,
                "stale": False,
                "error": None,
            },
            "apiVersions": api_versions_info,
            "conflicts": [],
            "conflictCount": 0,
            "hookObserved": False,
            "warnings": [],
            "errors": [],
        }

    errors: list[str] = []
    warnings: list[str] = []
    conflicts: list[str] = []

    standards_lock_res = _read_lock_file(standards_lock_path)
    bootstrap_lock_res = _read_lock_file(bootstrap_lock_path)
    standards_lock = standards_lock_res["data"]
    bootstrap_lock = bootstrap_lock_res["data"]

    if standards_lock_res["present"] and not standards_lock_res["valid"]:
        errors.append(f"standards-lock.json 无效：{standards_lock_res['error']}")
    if bootstrap_lock_res["present"] and not bootstrap_lock_res["valid"]:
        errors.append(f"bootstrap-lock.json 无效：{bootstrap_lock_res['error']}")

    standards_version = (
        (standards_lock or {}).get("standardsVersion")
        or (bootstrap_lock or {}).get("standardsVersion")
    )
    plugin_version = (bootstrap_lock or {}).get("pluginVersion")
    rules_dir = (standards_lock or {}).get("rulesDirectory")

    version_mismatch = bool(
        standards_lock
        and bootstrap_lock
        and standards_lock.get("standardsVersion") != bootstrap_lock.get("standardsVersion")
    )
    if version_mismatch:
        errors.append(
            f"规范锁与运行锁版本不一致（standards={standards_lock.get('standardsVersion')} vs "
            f"bootstrap={bootstrap_lock.get('standardsVersion')}）"
        )
    if (
        standards_lock
        and standards_lock.get("schemaVersion") == 2
        and not bootstrap_lock_res["present"]
    ):
        errors.append("缺少 .guthon/bootstrap-lock.json，规范与运行载荷不配套")
    if (
        bootstrap_lock
        and bootstrap_lock.get("schemaVersion") == 2
        and not standards_lock_res["present"]
    ):
        errors.append("缺少 .guthon/standards-lock.json，规范锁缺失")

    update_available = False
    installed_tuple = _version_tuple(standards_version)
    published_tuple = _version_tuple(published_version)
    if installed_tuple and published_tuple and published_tuple > installed_tuple:
        update_available = True
        warnings.append(f"团队规范有新版本可更新：{standards_version} -> {published_version}")

    # Linter bundle & config inspection
    config_present = config_path.is_file()
    config_valid = False
    if not config_present:
        errors.append("缺少 .guthon/config.json")
    else:
        try:
            cfg_data = json.loads(config_path.read_text(encoding="utf-8"))
            if isinstance(cfg_data, dict):
                config_valid = True
            else:
                errors.append(".guthon/config.json 必须为 JSON 对象")
        except (OSError, ValueError) as error:
            errors.append(f".guthon/config.json 无效：{error}")

    script_present = linter_script.is_file()
    if not script_present:
        errors.append("缺少 .guthon/bin/guthon_lint.py")

    wrappers = {rel: (space_root / rel).is_file() for rel in _WRAPPER_FILES}
    missing_files: list[str] = []
    hash_mismatches: list[str] = []

    bootstrap_files = (bootstrap_lock or {}).get("files") or {}
    for relative, expected_hash in bootstrap_files.items():
        if not isinstance(relative, str) or not isinstance(expected_hash, str):
            continue
        target = space_root / relative
        if not target.is_file():
            missing_files.append(relative)
            if relative in _CRITICAL_BUNDLE_FILES or relative == ".guthon/config.json":
                errors.append(f"运行载荷缺失：{relative}")
            else:
                warnings.append(f"辅助文件缺失：{relative}")
            continue
        actual_hash = _sha256_file(target)
        if actual_hash != expected_hash:
            hash_mismatches.append(relative)
            if relative in _CRITICAL_BUNDLE_FILES:
                errors.append(f"运行核心文件摘要不一致：{relative}")
            else:
                conflicts.append(relative)

    # API index inspection
    api_index_raw = inspect_api_index(space_root)
    api_index_hash_match: bool | None = None
    expected_api_hash = bootstrap_files.get(".guthon/api-index.json")
    api_index_file = guthon_dir / "api-index.json"
    if api_index_file.is_file() and isinstance(expected_api_hash, str):
        api_index_hash_match = _sha256_file(api_index_file) == expected_api_hash
    if not api_index_raw["present"]:
        errors.append("缺少 .guthon/api-index.json")
    elif not api_index_raw["available"]:
        errors.append(api_index_raw["error"] or ".guthon/api-index.json 无效")

    api_index_info = {
        "present": api_index_raw["present"],
        "valid": bool(api_index_raw["available"]) and (api_index_hash_match is not False),
        "schemaVersion": api_index_raw["schemaVersion"],
        "dialects": api_index_raw["dialects"],
        "hashMatchesLock": api_index_hash_match,
        "error": api_index_raw["error"],
    }

    # Manual modification conflicts on standards-lock.json
    if standards_lock and isinstance(standards_lock.get("files"), dict):
        for relative, expected_hash in standards_lock["files"].items():
            if not isinstance(relative, str) or not isinstance(expected_hash, str):
                continue
            if relative == "AGENTS.md":
                if _check_agents_conflict(space_root, standards_lock):
                    conflicts.append("AGENTS.md")
                continue
            target = space_root / relative
            if not target.is_file():
                conflicts.append(relative)
                continue
            try:
                if _canonical_text_sha256(target.read_bytes()) != expected_hash:
                    conflicts.append(relative)
            except (OSError, UnicodeDecodeError):
                conflicts.append(relative)

    conflicts = list(dict.fromkeys(conflicts))

    # Git hook checks (tolerant of non-Git workspace)
    if git_hook["isGitRepo"]:
        if git_hook["gitConfigConflict"]:
            warnings.append(f"Git core.hooksPath 指向其他目录：{git_hook['gitConfigConflict']}")
        elif not git_hook["hooksPathConfigured"]:
            warnings.append("Git core.hooksPath 尚未配置为 .githooks")
        if git_hook["preCommitPresent"] and git_hook["preCommitExecutable"] is False:
            warnings.append(".githooks/pre-commit 缺少可执行权限")

    # Hook runtime receipt inspection
    hook_runtime_info = {
        "present": hook_runtime_path.is_file(),
        "valid": False,
        "pluginVersion": None,
        "event": None,
        "ready": None,
        "observedAt": None,
        "versionMatchesBootstrap": None,
        "stale": False,
        "error": None,
    }
    if hook_runtime_path.is_file():
        try:
            runtime_data = json.loads(hook_runtime_path.read_text(encoding="utf-8"))
            if not isinstance(runtime_data, dict):
                raise ValueError("hook-runtime.json 必须为 JSON 对象")
            rt_plugin = runtime_data.get("pluginVersion")
            rt_ready = runtime_data.get("ready")
            version_matches = (
                (rt_plugin == plugin_version)
                if (isinstance(rt_plugin, str) and isinstance(plugin_version, str))
                else None
            )
            stale = (version_matches is False) or (rt_ready is False)
            hook_runtime_info.update(
                valid=True,
                pluginVersion=rt_plugin if isinstance(rt_plugin, str) else None,
                event=runtime_data.get("event") if isinstance(runtime_data.get("event"), str) else None,
                ready=rt_ready if isinstance(rt_ready, bool) else None,
                observedAt=runtime_data.get("observedAt") if isinstance(runtime_data.get("observedAt"), str) else None,
                versionMatchesBootstrap=version_matches,
                stale=stale,
            )
            if version_matches is False:
                warnings.append(
                    f"宿主 Hook 插件版本（{rt_plugin}）与工作区运行锁（{plugin_version}）不一致"
                )
            if rt_ready is False:
                warnings.append("宿主 Hook 最近一次检查报告工作区未就绪")
        except (OSError, ValueError) as error:
            hook_runtime_info["error"] = str(error)
            hook_runtime_info["stale"] = True
            warnings.append(f"hook-runtime.json 无法读取或无效：{error}")

    if api_versions_present and not api_versions_info["valid"]:
        warnings.append(api_versions_error or "api-versions.json 无效")

    if errors:
        status = "corrupted"
    elif conflicts or git_hook["gitConfigConflict"]:
        status = "conflict"
    elif warnings:
        status = "warning"
    else:
        status = "ready"

    linter_valid = (
        config_valid
        and script_present
        and ".guthon/bin/guthon_lint.py" not in hash_mismatches
        and ".guthon/config.json" not in missing_files
    )

    return {
        "ok": True,
        "workspaceRoot": str(space_root),
        "workspaceKey": workspace_key,
        "installed": True,
        "status": status,
        "governance": status,
        "standardsVersion": standards_version,
        "publishedStandardsVersion": published_version,
        "updateAvailable": update_available,
        "pluginVersion": plugin_version,
        "rulesDirectory": rules_dir,
        "locks": {
            "standardsLock": {
                "present": standards_lock_res["present"],
                "valid": standards_lock_res["valid"],
                "schemaVersion": (standards_lock or {}).get("schemaVersion"),
                "standardsVersion": (standards_lock or {}).get("standardsVersion"),
                "syncedAt": (standards_lock or {}).get("syncedAt"),
                "source": (standards_lock or {}).get("source"),
                "error": standards_lock_res["error"],
            },
            "bootstrapLock": {
                "present": bootstrap_lock_res["present"],
                "valid": bootstrap_lock_res["valid"],
                "schemaVersion": (bootstrap_lock or {}).get("schemaVersion"),
                "standardsVersion": (bootstrap_lock or {}).get("standardsVersion"),
                "pluginVersion": (bootstrap_lock or {}).get("pluginVersion"),
                "installedAt": (bootstrap_lock or {}).get("installedAt"),
                "error": bootstrap_lock_res["error"],
            },
            "versionMismatch": version_mismatch,
        },
        "linter": {
            "present": script_present,
            "valid": linter_valid,
            "configPresent": config_present,
            "scriptPresent": script_present,
            "wrappers": wrappers,
            "missingFiles": missing_files,
            "hashMismatches": hash_mismatches,
        },
        "apiIndex": api_index_info,
        "gitHook": git_hook,
        "hookRuntime": hook_runtime_info,
        "apiVersions": api_versions_info,
        "conflicts": conflicts,
        "conflictCount": len(conflicts),
        "hookObserved": bool(hook_runtime_info["present"]),
        "warnings": warnings,
        "errors": errors,
    }


def _collect_index_summary(workspace: dict) -> dict:
    from common import gusen_hub

    state = gusen_hub.workspace_index_state(workspace)
    ready = bool(state.get("ready"))
    source_count = state.get("sourceCount")
    diagnostic_count = state.get("partialSourceCount", 0) if isinstance(state.get("partialSourceCount"), int) else 0
    index_path = Path(workspace["indexPath"])
    if index_path.is_file():
        try:
            with closing(sqlite3.connect(index_path.resolve().as_uri() + "?mode=ro", uri=True)) as conn:
                conn.execute("PRAGMA query_only=ON")
                columns = {
                    row[1]
                    for row in conn.execute("PRAGMA table_info(gusen_source_record)")
                }
                if "scope_id" in columns:
                    scope_id = workspace["workspaceKey"] if workspace["sourceMode"] == "api" else workspace["scopeId"]
                    row_count = conn.execute(
                        "SELECT COUNT(*) FROM gusen_source_record WHERE scope_id=?",
                        (scope_id,),
                    ).fetchone()[0]
                    if source_count is None:
                        source_count = int(row_count)
                    if "status" in columns:
                        diagnostic_count = int(
                            conn.execute(
                                "SELECT COUNT(*) FROM gusen_source_record WHERE scope_id=? AND status NOT IN ('OK', 'SVN_DIRTY')",
                                (scope_id,),
                            ).fetchone()[0]
                        )
        except (sqlite3.Error, OSError):
            pass
    if source_count is None:
        source_count = 0
    complete = bool(state["complete"]) if "complete" in state else (ready and diagnostic_count == 0)
    return {
        "ready": ready,
        "complete": complete,
        "diagnosticCount": int(diagnostic_count),
        "sourceCount": int(source_count),
    }


def _collect_pending_operations(workspace: dict) -> dict:
    items: list[dict] = []
    context_dir = Path(workspace["contextDir"])
    workspace_key = workspace["workspaceKey"]

    # 1. API unverified uploads / operations
    api_ops_dir = context_dir / "api" / "operations"
    if api_ops_dir.is_dir():
        for record_path in sorted(api_ops_dir.glob("*/record.json")):
            try:
                record = json.loads(record_path.read_text(encoding="utf-8"))
            except (OSError, ValueError):
                continue
            if not isinstance(record, dict):
                continue
            kind = str(record.get("kind") or "")
            if kind not in {"upload", "create-function", "database-structure", "module-parameter-upload", "platform-request"}:
                continue
            stage = str(record.get("stage") or "")
            results = record.get("results") if isinstance(record.get("results"), list) else []
            has_pending_result = any(
                isinstance(entry, dict) and str(entry.get("stage") or "") in _API_RESULT_PENDING_STAGES
                for entry in results
            )
            stage_pending = stage not in _API_UPLOAD_TERMINAL_STAGES and (
                stage != "PARTIAL" or has_pending_result
            )
            if has_pending_result or stage_pending:
                pending_paths = [
                    entry.get("path", "")
                    for entry in results
                    if isinstance(entry, dict) and str(entry.get("stage") or "") in _API_RESULT_PENDING_STAGES
                ] or (record.get("paths") if isinstance(record.get("paths"), list) else [])
                effective_stage = stage or "UNKNOWN"
                items.append({
                    "kind": "api-upload",
                    "operationId": str(record.get("operationId") or record_path.parent.name),
                    "operationKind": kind,
                    "stage": effective_stage,
                    "state": effective_stage,
                    "paths": pending_paths,
                    "summary": f"{kind} ({effective_stage})" + (f" · {len(pending_paths)} 项" if pending_paths else ""),
                })

    # 2. API module parameter upload latches
    latch_dir = context_dir / "api" / "module-upload-pending"
    if latch_dir.is_dir():
        for latch_path in sorted(latch_dir.glob("*.json")):
            try:
                record = json.loads(latch_path.read_text(encoding="utf-8"))
            except (OSError, ValueError):
                continue
            if not isinstance(record, dict):
                continue
            if record.get("workspaceKey") and record.get("workspaceKey") != workspace_key:
                continue
            items.append({
                "kind": "api-module-parameter-latch",
                "operationId": str(record.get("operationId") or latch_path.stem),
                "latchFile": latch_path.name,
            })

    # 3. DATABASE PLATFORM_UNKNOWN publications
    pub_dir = Path(workspace["spaceRoot"]) / "nexus" / "bridge" / "database-publication"
    if pub_dir.is_dir():
        for pub_path in sorted(pub_dir.glob("*.json")):
            try:
                record = json.loads(pub_path.read_text(encoding="utf-8"))
            except (OSError, ValueError):
                continue
            if not isinstance(record, dict):
                continue
            if (
                record.get("workspaceKey") == workspace_key
                and record.get("state") == "PLATFORM_UNKNOWN"
                and not any(
                    pub_path.with_suffix(pub_path.suffix + suffix).is_file()
                    for suffix in (".verified", ".rejected")
                )
            ):
                items.append({
                    "kind": "database-publication",
                    "operationId": str(record.get("operationId") or pub_path.stem),
                    "state": "PLATFORM_UNKNOWN",
                    "sourcePath": str(record.get("sourcePath") or ""),
                })

    return {"count": len(items), "items": items}


def workspace_project_health(
    home: Path | str,
    workspace_key: str,
    *,
    include_lint: bool = True,
    team_source: str | Path | None = None,
) -> dict:
    """Aggregate dialect, governance, index, pending ops, and lint into one health report."""
    from common import gusen_hub
    from common.lint_runner import run_workspace_lint

    home_path = Path(home).expanduser().resolve()
    key = validate_workspace_key(workspace_key)
    with runtime_home_context(home_path):
        config = gusen_hub.load_config()
        workspace = gusen_hub.resolve_workspace(config, key)
        dialect_info = resolve_workspace_dialect(home_path, key, workspace=workspace, config=config)
        governance_info = inspect_team_governance(home_path, workspace_key=key, team_source=team_source)
        index_info = _collect_index_summary(workspace)
        pending_ops = _collect_pending_operations(workspace)
        if include_lint:
            lint_full = run_workspace_lint(home_path, workspace_key=key, mode="full")
            lint_summary = {
                "status": lint_full["status"],
                "executed": lint_full["executed"],
                "exitCode": lint_full["exitCode"],
                "checkedCount": lint_full["checkedCount"],
                "errorCount": lint_full["errorCount"],
                "warningCount": lint_full["warningCount"],
                "reason": lint_full["reason"],
            }
        else:
            lint_summary = {
                "status": "not-executed",
                "executed": False,
                "exitCode": None,
                "checkedCount": 0,
                "errorCount": 0,
                "warningCount": 0,
                "reason": "skipped",
            }

    if (
        governance_info["status"] == "corrupted"
        or pending_ops["count"] > 0
        or lint_summary["status"] in {"error", "env-error"}
    ):
        overall = "error"
    elif (
        governance_info["status"] in {"conflict", "warning", "not-installed"}
        or not index_info["ready"]
        or not index_info["complete"]
        or index_info["diagnosticCount"] > 0
        or not dialect_info["confirmed"]
        or lint_summary["status"] in {"warning", "not-executed"}
    ):
        overall = "warning"
    else:
        overall = "healthy"

    return {
        "ok": True,
        "workspaceKey": key,
        "sourceMode": workspace["sourceMode"],
        "dialect": dialect_info,
        "governance": governance_info,
        "index": index_info,
        "pendingOperations": pending_ops,
        "lint": lint_summary,
        "status": overall,
    }
