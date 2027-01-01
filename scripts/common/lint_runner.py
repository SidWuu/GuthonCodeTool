"""Structured Guthon linter runner, output parser, and rule impact assessment."""

from __future__ import annotations

from contextlib import closing
from dataclasses import asdict, is_dataclass
import hashlib
import importlib.util
import io
import json
import os
from pathlib import Path
import re
import sqlite3
import subprocess
import sys
from typing import Iterable, Sequence

from common.runtime_paths import runtime_home_context, workspace_root
from common.workspace_dialect import resolve_workspace_dialect
from common.workspace_identity import validate_workspace_key


SUPPORTED_SOURCE_SUFFIXES = {".gss", ".java", ".js", ".sql", ".vm"}
IMPACT_FRAGMENT_TYPES = (
    "service-event",
    "procedure_script",
    "compscript",
    "script",
    "gss",
    "vm",
    "page-event",
    "query-sql",
)
_PASS_TEXT_RE = re.compile(
    r"^guthon-lint:\s*PASS\s+checked=(\d+)\s+mode=(\S+)\s+api=(\S+)",
    re.MULTILINE,
)
_PAGE_EVENT_NAME_RE = re.compile(r"(on[A-Za-z0-9_]+Script)$", re.IGNORECASE)
_MAX_IMPACT_FINDINGS = 500
_MAX_HOTSPOTS = 50


def _normalize_finding(item: object) -> dict:
    if is_dataclass(item):
        data = asdict(item)
    elif isinstance(item, dict):
        data = dict(item)
    else:
        data = {
            "path": getattr(item, "path", ""),
            "line": getattr(item, "line", 1),
            "column": getattr(item, "column", 1),
            "code": getattr(item, "code", ""),
            "severity": getattr(item, "severity", "error"),
            "message": getattr(item, "message", str(item)),
        }
    return {
        "path": str(data.get("path", "")),
        "line": int(data.get("line", 1) or 1),
        "column": int(data.get("column", 1) or 1),
        "code": str(data.get("code", "")),
        "severity": str(data.get("severity", "error") or "error"),
        "message": str(data.get("message", "")),
        **{
            k: v
            for k, v in data.items()
            if k not in {"path", "line", "column", "code", "severity", "message"}
        },
    }


def parse_guard_lint_output(stdout: str, stderr: str, exit_code: int) -> dict:
    """Parse Guard 0.6.0 and target-contract linter outputs into a unified result."""
    out = stdout or ""
    err = stderr or ""
    stripped = out.strip()

    if exit_code == 2 or exit_code not in (0, 1) or "GUTHON901" in err:
        reason = err.strip() or stripped or f"Linter 执行环境错误（exitCode={exit_code}）"
        return {
            "ok": False,
            "status": "env-error",
            "exitCode": exit_code,
            "checkedCount": 0,
            "errorCount": 0,
            "warningCount": 0,
            "guardOutputFormat": "none",
            "findings": [],
            "reason": reason,
        }

    # Target Guard contract & JSON findings array
    if stripped.startswith("["):
        try:
            parsed = json.loads(stripped)
        except ValueError:
            parsed = None
        if isinstance(parsed, list):
            findings = [_normalize_finding(item) for item in parsed if isinstance(item, dict)]
            error_count = sum(1 for item in findings if item["severity"] == "error")
            warning_count = sum(1 for item in findings if item["severity"] != "error")
            if exit_code == 1 or error_count > 0:
                status = "error"
                ok = False
            elif warning_count > 0:
                status = "warning"
                ok = True
            else:
                status = "clean"
                ok = True
            checked_count = len({item["path"] for item in findings if item["path"]}) if findings else 0
            return {
                "ok": ok,
                "status": status,
                "exitCode": exit_code,
                "checkedCount": checked_count,
                "errorCount": error_count,
                "warningCount": warning_count,
                "guardOutputFormat": "json",
                "findings": findings,
                "reason": err.strip(),
            }

    # Guard 0.6.0 quirk: --format json prints plain PASS line when there are 0 findings
    pass_match = _PASS_TEXT_RE.search(out)
    if pass_match:
        checked_count = int(pass_match.group(1))
        if exit_code == 0:
            return {
                "ok": True,
                "status": "clean",
                "exitCode": 0,
                "checkedCount": checked_count,
                "errorCount": 0,
                "warningCount": 0,
                "guardOutputFormat": "legacy-pass-text",
                "findings": [],
                "reason": "",
            }
        return {
            "ok": False,
            "status": "env-error",
            "exitCode": exit_code,
            "checkedCount": checked_count,
            "errorCount": 0,
            "warningCount": 0,
            "guardOutputFormat": "legacy-pass-text",
            "findings": [],
            "reason": err.strip() or stripped,
        }

    if not stripped and exit_code == 0:
        return {
            "ok": True,
            "status": "clean",
            "exitCode": 0,
            "checkedCount": 0,
            "errorCount": 0,
            "warningCount": 0,
            "guardOutputFormat": "none",
            "findings": [],
            "reason": "",
        }

    return {
        "ok": False,
        "status": "env-error",
        "exitCode": exit_code,
        "checkedCount": 0,
        "errorCount": 0,
        "warningCount": 0,
        "guardOutputFormat": "unparsed",
        "findings": [],
        "reason": err.strip() or stripped or f"无法解析 Linter 输出（exitCode={exit_code}）",
    }


def _not_executed(
    *,
    mode: str,
    workspace_key: str | None,
    dialect: dict | None,
    reason: str,
) -> dict:
    return {
        "ok": False,
        "status": "not-executed",
        "executed": False,
        "exitCode": None,
        "mode": mode,
        "workspaceKey": workspace_key,
        "dialect": dialect,
        "checkedCount": 0,
        "errorCount": 0,
        "warningCount": 0,
        "guardOutputFormat": "none",
        "findings": [],
        "reason": reason,
    }


def _is_git_repo(directory: Path) -> bool:
    try:
        completed = subprocess.run(
            ["git", "-C", str(directory), "rev-parse", "--is-inside-work-tree"],
            stdin=subprocess.DEVNULL,
            capture_output=True,
            text=True,
            encoding="utf-8",
            errors="replace",
            timeout=10,
        )
    except (OSError, subprocess.TimeoutExpired):
        return False
    return completed.returncode == 0 and completed.stdout.strip().lower() == "true"


def _count_supported_files(paths: Iterable[Path]) -> int:
    seen: set[Path] = set()
    for path in paths:
        if not path.exists():
            continue
        candidates = path.rglob("*") if path.is_dir() else [path]
        for candidate in candidates:
            if (
                candidate.is_file()
                and candidate.suffix.lower() in SUPPORTED_SOURCE_SUFFIXES
                and ".git" not in candidate.parts
            ):
                seen.add(candidate.resolve())
    return len(seen)


def _resolve_target_paths(
    targets: Sequence[str | Path],
    scope_dir: Path,
    space_root: Path,
) -> list[Path]:
    resolved: list[Path] = []
    for raw in targets:
        candidate = Path(raw).expanduser()
        if candidate.is_absolute():
            resolved.append(candidate)
            continue
        under_scope = scope_dir / candidate
        # Accept a development-root-relative spelling only for this project.
        # A missing project file must never select a namesake in another project.
        under_root = space_root / candidate
        if not under_scope.exists() and under_root.resolve().is_relative_to(scope_dir):
            resolved.append(under_root)
        else:
            resolved.append(under_scope)
    return resolved


def _default_workspace_targets(workspace: dict) -> list[Path]:
    roots: list[Path] = []
    for entry in workspace.get("sourceRoots") or []:
        role = str(entry.get("role") or "")
        path = Path(entry["path"])
        if role != "readonly" and path.exists():
            roots.append(path)
    if not roots:
        checkout = workspace.get("checkoutPath")
        if checkout and Path(checkout).exists():
            roots.append(Path(checkout))
    if not roots and workspace.get("root") and Path(workspace["root"]).exists():
        roots.append(Path(workspace["root"]))
    return roots


def _resolve_python_executable() -> str | None:
    if not getattr(sys, "frozen", False):
        return sys.executable
    from common import team_governance

    if sys.platform == "win32":
        return team_governance._windows_governance_python()
    import shutil

    return os.environ.get("GUTHON_PYTHON") or shutil.which("python3") or shutil.which("python")


def _estimate_max_nesting(content: str, language: str = "") -> int:
    """Estimate maximum control-flow / brace nesting depth for impact hotspots."""
    depth = 0
    max_depth = 0
    lang = (language or "").lower()
    if lang == "javascript":
        for ch in content:
            if ch == "{":
                depth += 1
                if depth > max_depth:
                    max_depth = depth
            elif ch == "}":
                depth = max(0, depth - 1)
        return max_depth
    for raw_line in content.splitlines():
        line = raw_line.strip()
        if not line or line.startswith("##"):
            continue
        if re.match(r"^#(?:if|foreach|macro)\b", line):
            depth += 1
            if depth > max_depth:
                max_depth = depth
        elif re.match(r"^#end\b", line):
            depth = max(0, depth - 1)
        else:
            opens = line.count("{")
            closes = line.count("}")
            if opens:
                depth += opens
                if depth > max_depth:
                    max_depth = depth
            if closes:
                depth = max(0, depth - closes)
    return max_depth


def _load_linter_module(script_path: Path):
    if script_path.is_symlink():
        raise RuntimeError(f"已安装的 Linter 脚本不得为符号链接：{script_path}")
    resolved = script_path.resolve()
    try:
        source = resolved.read_bytes()
    except OSError as error:
        raise RuntimeError(f"无法读取已安装的 Linter 脚本：{error}") from error
    # One slot per installation. A same-size update inside a timestamp tick
    # must not load stale bytecode from either sys.modules or __pycache__.
    module_name = "_guthon_installed_lint_" + hashlib.sha256(str(resolved).encode()).hexdigest()
    digest = hashlib.sha256(source).digest()
    cached = sys.modules.get(module_name)
    if cached is not None and getattr(cached, "__guthon_digest__", None) == digest:
        return cached
    spec = importlib.util.spec_from_file_location(module_name, resolved)
    if spec is None or spec.loader is None:
        raise RuntimeError(f"无法加载已安装的 Linter 模块：{script_path}")
    module = importlib.util.module_from_spec(spec)
    # Dataclass annotations require a registered module during execution.
    sys.modules[module_name] = module
    try:
        exec(compile(source, str(resolved), "exec", dont_inherit=True), module.__dict__)
        module.__guthon_digest__ = digest
    except (Exception, SystemExit) as error:
        sys.modules.pop(module_name, None)
        raise RuntimeError(f"无法加载已安装的 Linter：{error}") from error
    return module


def _invoke_linter_cli(script_path: Path, space_root: Path, lint_args: list[str]) -> tuple[str, str, int]:
    python_exe = _resolve_python_executable()
    if python_exe:
        try:
            completed = subprocess.run(
                [python_exe, "-X", "utf8", "-B", str(script_path), *lint_args],
                cwd=str(space_root),
                stdin=subprocess.DEVNULL,
                capture_output=True,
                text=True,
                encoding="utf-8",
                errors="replace",
                timeout=120,
            )
            return completed.stdout, completed.stderr, completed.returncode
        except subprocess.TimeoutExpired:
            return "", "Linter 执行超时（120 秒）", 2
        except OSError as error:
            return "", f"无法启动 Linter 进程：{error}", 2

    # Fallback for frozen environments with no external Python interpreter.
    import contextlib

    out_buf, err_buf = io.StringIO(), io.StringIO()
    try:
        module = _load_linter_module(script_path)
        with contextlib.redirect_stdout(out_buf), contextlib.redirect_stderr(err_buf):
            code = module.main(lint_args)
        return out_buf.getvalue(), err_buf.getvalue(), int(code or 0)
    except SystemExit as exc:
        code = exc.code if isinstance(exc.code, int) else 2
        return out_buf.getvalue(), err_buf.getvalue(), code
    except Exception as error:
        return out_buf.getvalue(), err_buf.getvalue() or str(error), 2


def _strip_diff_prefix(path_token: str) -> str:
    token = path_token.strip()
    if "\t" in token:
        token = token.split("\t", 1)[0].strip()
    if token.startswith('"') and token.endswith('"') and len(token) >= 2:
        token = token[1:-1]
    if token.startswith("a/") or token.startswith("b/"):
        return token[2:]
    return token


def _parse_unified_diff(patch_text: str) -> tuple[dict[str, list[str]], dict[str, list[str]], dict[str, str], dict[str, str]]:
    additions: dict[str, list[str]] = {}
    originals: dict[str, list[str]] = {}
    before_lines: dict[str, list[str]] = {}
    after_lines: dict[str, list[str]] = {}

    current_file: str | None = None
    in_hunk = False

    for raw_line in patch_text.replace("\r\n", "\n").replace("\r", "\n").split("\n"):
        if raw_line.startswith("diff --git "):
            current_file = None
            in_hunk = False
            continue
        if raw_line.startswith("--- "):
            in_hunk = False
            continue
        if raw_line.startswith("+++ "):
            target = raw_line[4:].strip()
            if target == "/dev/null":
                current_file = None
            else:
                current_file = _strip_diff_prefix(target)
            in_hunk = False
            continue
        if raw_line.startswith("@@ "):
            in_hunk = True
            continue
        if not in_hunk or not current_file:
            continue
        if raw_line.startswith("\\ No newline at end of file"):
            continue
        if raw_line.startswith("+"):
            line = raw_line[1:]
            additions.setdefault(current_file, []).append(line)
            after_lines.setdefault(current_file, []).append(line)
        elif raw_line.startswith("-"):
            line = raw_line[1:]
            originals.setdefault(current_file, []).append(line)
            before_lines.setdefault(current_file, []).append(line)
        elif raw_line.startswith(" "):
            line = raw_line[1:]
            before_lines.setdefault(current_file, []).append(line)
            after_lines.setdefault(current_file, []).append(line)

    before_blocks = {path: "\n".join(lines) for path, lines in before_lines.items()}
    after_blocks = {path: "\n".join(lines) for path, lines in after_lines.items()}
    return additions, originals, before_blocks, after_blocks


def _git_diff_text(space_root: Path, scope_dir: Path, targets: Sequence[Path] | None = None) -> str:
    pathspecs: list[str] = []
    if targets:
        for item in targets:
            resolved = item.resolve()
            if resolved == space_root or space_root in resolved.parents:
                rel = resolved.relative_to(space_root).as_posix()
                pathspecs.append(rel if rel else ".")
    elif scope_dir != space_root and space_root in scope_dir.parents:
        pathspecs.append(scope_dir.relative_to(space_root).as_posix())

    head_check = subprocess.run(
        ["git", "-C", str(space_root), "rev-parse", "--verify", "HEAD"],
        stdin=subprocess.DEVNULL,
        capture_output=True,
        timeout=10,
    )
    diff_cmd = ["git", "-C", str(space_root), "diff", "--no-color", "--unified=3"]
    if head_check.returncode == 0:
        diff_cmd.append("HEAD")
    if pathspecs:
        diff_cmd.extend(["--", *pathspecs])
    completed = subprocess.run(
        diff_cmd,
        stdin=subprocess.DEVNULL,
        capture_output=True,
        text=True,
        encoding="utf-8",
        errors="replace",
        timeout=30,
    )
    if completed.returncode != 0:
        raise RuntimeError(completed.stderr.strip() or "git diff 执行失败")
    return completed.stdout


def _resolve_workspace_for_lint(home_path: Path, workspace_key: str | None) -> tuple[Path, dict | None, str | None]:
    try:
        space_root = workspace_root(home_path)
    except (ValueError, SystemExit, OSError) as error:
        return home_path, None, f"无法解析开发目录：{error}"

    if workspace_key is None or workspace_key == "":
        return space_root, None, None

    try:
        validated_key = validate_workspace_key(workspace_key)
    except ValueError as error:
        return space_root, None, f"工作区标识无效：{error}"

    try:
        from common import gusen_hub

        with runtime_home_context(home_path):
            config = gusen_hub.load_config()
            workspace = gusen_hub.resolve_workspace(config, validated_key)
            return Path(workspace["spaceRoot"]).resolve(), workspace, None
    except (ValueError, OSError, SystemExit) as error:
        return space_root, None, f"无法解析工作区 {validated_key}：{error}"


def run_workspace_lint(
    home: Path | str,
    *,
    workspace_key: str | None = None,
    targets: Sequence[str | Path] | None = None,
    mode: str = "full",
    guthon_version: str | None = None,
    patch_text: str | None = None,
) -> dict:
    """Run workspace-scoped Guthon linting in full or incremental mode."""
    if mode not in {"full", "incremental"}:
        raise ValueError(f"不支持的 lint 模式：{mode}（支持 full、incremental）")

    home_path = Path(home).expanduser().resolve()
    space_root, workspace, workspace_error = _resolve_workspace_for_lint(home_path, workspace_key)
    if workspace_error:
        return _not_executed(mode=mode, workspace_key=workspace_key, dialect=None, reason=workspace_error)

    try:
        dialect_info = resolve_workspace_dialect(
            home_path,
            workspace_key,
            guthon_version=guthon_version,
            workspace=workspace,
        )
    except ValueError as error:
        return _not_executed(mode=mode, workspace_key=workspace_key, dialect=None, reason=str(error))

    linter_script = space_root / ".guthon" / "bin" / "guthon_lint.py"
    api_index = space_root / ".guthon" / "api-index.json"
    if not linter_script.is_file():
        return _not_executed(
            mode=mode,
            workspace_key=workspace_key,
            dialect=dialect_info,
            reason=f"未安装 Guthon Linter：{linter_script}；请先初始化团队规范",
        )
    if not api_index.is_file():
        return _not_executed(
            mode=mode,
            workspace_key=workspace_key,
            dialect=dialect_info,
            reason=f"缺少 API 索引：{api_index}；请先初始化或同步团队规范",
        )

    scope_dir = Path(workspace["root"]).resolve() if workspace else space_root
    resolved_targets = _resolve_target_paths(targets, scope_dir, space_root) if targets else None

    if mode == "full":
        lint_args = [
            "--repo", str(space_root),
            "--scope-from", str(scope_dir),
            "--api-index", str(api_index),
            "--format", "json",
        ]
        if dialect_info.get("dialect"):
            lint_args.extend(["--guthon-version", dialect_info["dialect"]])

        checked_hint = 0
        if resolved_targets is not None:
            # Some Guard versions silently skip missing paths and report PASS.
            # Incremental checks, in contrast, can legitimately include deleted files.
            for target in resolved_targets:
                if not target.is_file() and not target.is_dir():
                    return {
                        **_not_executed(mode=mode, workspace_key=workspace_key, dialect=dialect_info,
                                        reason=f"规范检查目标不存在或不可访问：{target}"),
                        "status": "env-error",
                        "exitCode": 2,
                    }
            checked_hint = _count_supported_files(resolved_targets)
            lint_args.extend(str(item) for item in resolved_targets)
        elif workspace is not None:
            default_targets = _default_workspace_targets(workspace)
            checked_hint = _count_supported_files(default_targets)
            if checked_hint > 0:
                lint_args.extend(str(item) for item in default_targets)
            else:
                try:
                    lint_mod = _load_linter_module(linter_script)
                    lint_mod.load_api_catalog(
                        api_index,
                        guthon_version=dialect_info.get("dialect"),
                        workspace_key=workspace_key,
                    )
                except RuntimeError as error:
                    return {
                        "ok": False,
                        "status": "env-error",
                        "executed": True,
                        "exitCode": 2,
                        "mode": "full",
                        "workspaceKey": workspace_key,
                        "dialect": dialect_info,
                        "checkedCount": 0,
                        "errorCount": 0,
                        "warningCount": 0,
                        "guardOutputFormat": "none",
                        "findings": [],
                        "reason": str(error),
                    }
                return {
                    "ok": True,
                    "status": "clean",
                    "executed": True,
                    "exitCode": 0,
                    "mode": "full",
                    "workspaceKey": workspace_key,
                    "dialect": dialect_info,
                    "checkedCount": 0,
                    "errorCount": 0,
                    "warningCount": 0,
                    "guardOutputFormat": "none",
                    "findings": [],
                    "reason": "",
                }
        else:
            if _is_git_repo(space_root):
                lint_args.append("--changed")
            else:
                checked_hint = _count_supported_files([space_root])
                if checked_hint > 0:
                    lint_args.append(str(space_root))
                else:
                    return {
                        "ok": True,
                        "status": "clean",
                        "executed": True,
                        "exitCode": 0,
                        "mode": "full",
                        "workspaceKey": workspace_key,
                        "dialect": dialect_info,
                        "checkedCount": 0,
                        "errorCount": 0,
                        "warningCount": 0,
                        "guardOutputFormat": "none",
                        "findings": [],
                        "reason": "",
                    }

        stdout, stderr, exit_code = _invoke_linter_cli(linter_script, space_root, lint_args)
        parsed = parse_guard_lint_output(stdout, stderr, exit_code)
        checked_count = parsed["checkedCount"]
        if parsed["guardOutputFormat"] == "json" and checked_count == 0 and checked_hint > 0:
            checked_count = checked_hint
        return {
            "ok": parsed["ok"],
            "status": parsed["status"],
            "executed": True,
            "exitCode": parsed["exitCode"],
            "mode": "full",
            "workspaceKey": workspace_key,
            "dialect": dialect_info,
            "checkedCount": checked_count,
            "errorCount": parsed["errorCount"],
            "warningCount": parsed["warningCount"],
            "guardOutputFormat": parsed["guardOutputFormat"],
            "findings": parsed["findings"],
            "reason": parsed["reason"],
        }

    # mode == "incremental"
    try:
        lint_mod = _load_linter_module(linter_script)
        catalog = lint_mod.load_api_catalog(
            api_index,
            guthon_version=dialect_info.get("dialect"),
            workspace_key=workspace_key,
        )
    except RuntimeError as error:
        return {
            "ok": False,
            "status": "env-error",
            "executed": True,
            "exitCode": 2,
            "mode": "incremental",
            "workspaceKey": workspace_key,
            "dialect": dialect_info,
            "checkedCount": 0,
            "errorCount": 0,
            "warningCount": 0,
            "guardOutputFormat": "python-api",
            "findings": [],
            "reason": str(error),
        }

    if patch_text is None:
        if not _is_git_repo(space_root):
            return _not_executed(
                mode="incremental",
                workspace_key=workspace_key,
                dialect=dialect_info,
                reason="增量检查需要 patch_text 或 Git 工作树",
            )
        try:
            diff_text = _git_diff_text(space_root, scope_dir, resolved_targets)
        except (RuntimeError, OSError, subprocess.TimeoutExpired) as error:
            return {
                "ok": False,
                "status": "env-error",
                "executed": True,
                "exitCode": 2,
                "mode": "incremental",
                "workspaceKey": workspace_key,
                "dialect": dialect_info,
                "checkedCount": 0,
                "errorCount": 0,
                "warningCount": 0,
                "guardOutputFormat": "python-api",
                "findings": [],
                "reason": str(error),
            }
    else:
        diff_text = patch_text

    additions, originals, before_blocks, after_blocks = _parse_unified_diff(diff_text)
    supported_paths = [
        rel for rel in additions
        if Path(rel).suffix.lower() in SUPPORTED_SOURCE_SUFFIXES
    ]
    if not supported_paths:
        return {
            "ok": True,
            "status": "clean",
            "executed": True,
            "exitCode": 0,
            "mode": "incremental",
            "workspaceKey": workspace_key,
            "dialect": dialect_info,
            "checkedCount": 0,
            "errorCount": 0,
            "warningCount": 0,
            "guardOutputFormat": "python-api",
            "findings": [],
            "reason": "",
        }

    filtered_additions = {rel: additions[rel] for rel in supported_paths}
    filtered_originals = {rel: originals[rel] for rel in supported_paths if rel in originals}
    raw_findings = list(
        lint_mod.lint_patch_additions(
            filtered_additions,
            api_index=catalog,
            cwd=scope_dir,
            originals=filtered_originals or None,
        )
    )
    if hasattr(lint_mod, "lint_sql_indentation"):
        for rel in supported_paths:
            before_text = before_blocks.get(rel, "")
            after_text = after_blocks.get(rel, "")
            if not before_text and patch_text is None and _is_git_repo(space_root):
                head_blob = subprocess.run(
                    ["git", "-C", str(space_root), "show", f"HEAD:{rel}"],
                    stdin=subprocess.DEVNULL,
                    capture_output=True,
                    timeout=10,
                )
                if head_blob.returncode == 0:
                    before_text = head_blob.stdout.decode("utf-8", errors="replace")
                disk_file = space_root / rel
                if disk_file.is_file():
                    after_text = disk_file.read_text(encoding="utf-8", errors="replace")
            if after_text:
                raw_findings.extend(lint_mod.lint_sql_indentation(before_text, after_text, rel))

    deduped: list[dict] = []
    seen_keys: set[tuple] = set()
    for item in raw_findings:
        normalized = _normalize_finding(item)
        dedup_key = (
            normalized["path"],
            normalized["line"],
            normalized["column"],
            normalized["code"],
            normalized["message"],
        )
        if dedup_key not in seen_keys:
            seen_keys.add(dedup_key)
            deduped.append(normalized)
    deduped.sort(key=lambda item: (item["path"], item["line"], item["column"], item["code"]))

    error_count = sum(1 for item in deduped if item["severity"] == "error")
    warning_count = sum(1 for item in deduped if item["severity"] != "error")
    if error_count > 0:
        status, ok, exit_code = "error", False, 1
    elif warning_count > 0:
        status, ok, exit_code = "warning", True, 0
    else:
        status, ok, exit_code = "clean", True, 0

    return {
        "ok": ok,
        "status": status,
        "executed": True,
        "exitCode": exit_code,
        "mode": "incremental",
        "workspaceKey": workspace_key,
        "dialect": dialect_info,
        "checkedCount": len(supported_paths),
        "errorCount": error_count,
        "warningCount": warning_count,
        "guardOutputFormat": "python-api",
        "findings": deduped,
        "reason": "",
    }


def _virtual_fragment_path(
    source_path: str,
    source_id: str,
    fragment_type: str,
    json_pointer: str,
    label: str,
    language: str,
) -> str:
    base = source_path or source_id or "fragment"
    if json_pointer:
        base = f"{base}#{json_pointer}"
    ftype = (fragment_type or "").lower()
    lang = (language or "").lower()
    if ftype == "page-event" or lang == "javascript":
        tail = json_pointer.rsplit("/", 1)[-1] if json_pointer else label
        match = _PAGE_EVENT_NAME_RE.search(tail or "")
        if match:
            return f"{base}.{match.group(1)}.js"
        return f"{base}.js"
    if ftype == "query-sql" or lang == "sql":
        return f"{base}.sql"
    return f"{base}.vm"


def _aggregate_impact_from_findings(
    *,
    workspace_key: str,
    dialect_info: dict,
    total_fragments: int,
    fragment_items: list[dict],
    all_findings: list[dict],
    truncated: bool,
    reason: str = "",
) -> dict:
    by_rule: dict[str, dict] = {}
    rule_fragments: dict[str, set[str]] = {}
    for finding in all_findings:
        code = finding["code"]
        entry = by_rule.setdefault(
            code,
            {
                "count": 0,
                "severity": finding["severity"],
                "fragments": 0,
                "sampleMessage": finding["message"],
            },
        )
        entry["count"] += 1
        if finding["severity"] == "error":
            entry["severity"] = "error"
        frag_key = finding.get("fragmentKey") or finding["path"]
        rule_fragments.setdefault(code, set()).add(frag_key)
    for code, entry in by_rule.items():
        entry["fragments"] = len(rule_fragments.get(code, set()))
    by_rule = dict(sorted(by_rule.items(), key=lambda pair: (-pair[1]["count"], pair[0])))

    error_count = sum(1 for item in all_findings if item["severity"] == "error")
    warning_count = sum(1 for item in all_findings if item["severity"] != "error")
    blocked_fragments = sum(1 for item in fragment_items if item["errorCount"] > 0)

    hotspots = [
        item for item in fragment_items
        if item["errorCount"] > 0 or item["warningCount"] > 0
    ]
    hotspots.sort(
        key=lambda item: (-item["errorCount"], -item["warningCount"], -item["lineCount"], item["sourceId"])
    )
    hotspots = hotspots[:_MAX_HOTSPOTS]

    trimmed_findings = all_findings
    if len(trimmed_findings) > _MAX_IMPACT_FINDINGS:
        trimmed_findings = trimmed_findings[:_MAX_IMPACT_FINDINGS]
        truncated = True
    cleaned_findings = [
        {k: v for k, v in item.items() if k != "fragmentKey"}
        for item in trimmed_findings
    ]

    if error_count > 0:
        status = "error"
    elif warning_count > 0:
        status = "warning"
    else:
        status = "clean"

    return {
        "ok": True,
        "workspaceKey": workspace_key,
        "dialect": dialect_info,
        "executed": True,
        "status": status,
        "summary": {
            "totalFragments": total_fragments,
            "blockedFragments": blocked_fragments,
            "errorCount": error_count,
            "warningCount": warning_count,
        },
        "byRule": by_rule,
        "hotspots": hotspots,
        "findings": cleaned_findings,
        "truncated": truncated,
        "reason": reason,
    }


def assess_rule_impact(
    home: Path | str,
    workspace_key: str,
    *,
    guthon_version: str | None = None,
    patch_text: str | None = None,
    limit: int = 200,
) -> dict:
    """Assess rule and complexity impact across indexed workspace fragments or a patch."""
    if type(limit) is not int or not 1 <= limit <= 10000:
        raise ValueError("limit 必须为 1 至 10000 的整数")

    home_path = Path(home).expanduser().resolve()
    space_root, workspace, workspace_error = _resolve_workspace_for_lint(home_path, workspace_key)
    if workspace_error or workspace is None:
        return {
            "ok": False,
            "workspaceKey": workspace_key,
            "dialect": None,
            "executed": False,
            "status": "not-executed",
            "summary": {"totalFragments": 0, "blockedFragments": 0, "errorCount": 0, "warningCount": 0},
            "byRule": {},
            "hotspots": [],
            "findings": [],
            "truncated": False,
            "reason": workspace_error or "无法解析工作区",
        }

    try:
        dialect_info = resolve_workspace_dialect(
            home_path,
            workspace["workspaceKey"],
            guthon_version=guthon_version,
            workspace=workspace,
        )
    except ValueError as error:
        return {
            "ok": False,
            "workspaceKey": workspace["workspaceKey"],
            "dialect": None,
            "executed": False,
            "status": "not-executed",
            "summary": {"totalFragments": 0, "blockedFragments": 0, "errorCount": 0, "warningCount": 0},
            "byRule": {},
            "hotspots": [],
            "findings": [],
            "truncated": False,
            "reason": str(error),
        }

    if patch_text is not None:
        lint_result = run_workspace_lint(
            home_path,
            workspace_key=workspace["workspaceKey"],
            mode="incremental",
            guthon_version=guthon_version,
            patch_text=patch_text,
        )
        if not lint_result["executed"] or lint_result["status"] == "env-error":
            return {
                "ok": False,
                "workspaceKey": workspace["workspaceKey"],
                "dialect": dialect_info,
                "executed": lint_result["executed"],
                "status": lint_result["status"],
                "summary": {"totalFragments": 0, "blockedFragments": 0, "errorCount": 0, "warningCount": 0},
                "byRule": {},
                "hotspots": [],
                "findings": [],
                "truncated": False,
                "reason": lint_result["reason"],
            }
        per_file: dict[str, dict] = {}
        enriched_findings = []
        for item in lint_result["findings"]:
            path = item["path"]
            slot = per_file.setdefault(
                path,
                {
                    "sourceId": path,
                    "sourceName": Path(path).name,
                    "sourcePath": path,
                    "fragmentType": "patch",
                    "jsonPointer": "",
                    "label": Path(path).name,
                    "lineCount": 0,
                    "errorCount": 0,
                    "warningCount": 0,
                    "codes": [],
                },
            )
            if item["severity"] == "error":
                slot["errorCount"] += 1
            else:
                slot["warningCount"] += 1
            if item["code"] not in slot["codes"]:
                slot["codes"].append(item["code"])
            enriched_findings.append({**item, "fragmentKey": path})
        return _aggregate_impact_from_findings(
            workspace_key=workspace["workspaceKey"],
            dialect_info=dialect_info,
            total_fragments=lint_result["checkedCount"],
            fragment_items=list(per_file.values()),
            all_findings=enriched_findings,
            truncated=False,
        )

    linter_script = space_root / ".guthon" / "bin" / "guthon_lint.py"
    api_index = space_root / ".guthon" / "api-index.json"
    if not linter_script.is_file() or not api_index.is_file():
        return {
            "ok": False,
            "workspaceKey": workspace["workspaceKey"],
            "dialect": dialect_info,
            "executed": False,
            "status": "not-executed",
            "summary": {"totalFragments": 0, "blockedFragments": 0, "errorCount": 0, "warningCount": 0},
            "byRule": {},
            "hotspots": [],
            "findings": [],
            "truncated": False,
            "reason": "未安装 Guthon Linter 或缺少 API 索引，无法执行规则影响评估",
        }

    index_path = Path(workspace["indexPath"])
    if not index_path.is_file():
        return {
            "ok": False,
            "workspaceKey": workspace["workspaceKey"],
            "dialect": dialect_info,
            "executed": False,
            "status": "not-executed",
            "summary": {"totalFragments": 0, "blockedFragments": 0, "errorCount": 0, "warningCount": 0},
            "byRule": {},
            "hotspots": [],
            "findings": [],
            "truncated": False,
            "reason": f"工作区索引不存在：{index_path}；请先建立索引",
        }

    try:
        lint_mod = _load_linter_module(linter_script)
        catalog = lint_mod.load_api_catalog(
            api_index,
            guthon_version=dialect_info.get("dialect"),
            workspace_key=workspace["workspaceKey"],
        )
    except RuntimeError as error:
        return {
            "ok": False,
            "workspaceKey": workspace["workspaceKey"],
            "dialect": dialect_info,
            "executed": True,
            "status": "env-error",
            "summary": {"totalFragments": 0, "blockedFragments": 0, "errorCount": 0, "warningCount": 0},
            "byRule": {},
            "hotspots": [],
            "findings": [],
            "truncated": False,
            "reason": str(error),
        }

    rows = []
    truncated = False
    try:
        with closing(sqlite3.connect(index_path.resolve().as_uri() + "?mode=ro", uri=True)) as conn:
            conn.row_factory = sqlite3.Row
            conn.execute("PRAGMA query_only=ON")
            tables = {
                row[0]
                for row in conn.execute("SELECT name FROM sqlite_master WHERE type='table'")
            }
            if not {"gusen_source_fragment", "source_body_content", "gusen_source_record"}.issubset(tables):
                return {
                    "ok": False,
                    "workspaceKey": workspace["workspaceKey"],
                    "dialect": dialect_info,
                    "executed": False,
                    "status": "not-executed",
                    "summary": {"totalFragments": 0, "blockedFragments": 0, "errorCount": 0, "warningCount": 0},
                    "byRule": {},
                    "hotspots": [],
                    "findings": [],
                    "truncated": False,
                    "reason": "工作区索引缺少片段正文表，请先重建索引",
                }
            record_cols = {
                row["name"]
                for row in conn.execute("PRAGMA table_info(gusen_source_record)")
            }
            path_expr = "s.source_path" if "source_path" in record_cols else "coalesce(s.local_path, '')"
            local_expr = "s.local_path" if "local_path" in record_cols else "NULL"
            scope_candidates = list(
                dict.fromkeys(
                    value for value in (workspace.get("workspaceKey"), workspace.get("scopeId")) if value
                )
            )
            placeholders_types = ",".join("?" for _ in IMPACT_FRAGMENT_TYPES)
            where_clauses = [f"f.fragment_type IN ({placeholders_types})"]
            params: list[object] = list(IMPACT_FRAGMENT_TYPES)
            if "status" in record_cols:
                where_clauses.append("s.status IN ('OK', 'SVN_DIRTY')")
            if "scope_id" in record_cols and scope_candidates:
                placeholders_scope = ",".join("?" for _ in scope_candidates)
                where_clauses.append(f"s.scope_id IN ({placeholders_scope})")
                params.extend(scope_candidates)
            sql = (
                f"SELECT f.fragment_id, f.source_record_id, f.fragment_type, f.json_pointer, "
                f"f.label, f.language, f.line_count, b.content, "
                f"s.source_id, s.source_name, s.source_table, s.fun_id, {path_expr} AS display_path, "
                f"{local_expr} AS local_path, s.record_id "
                f"FROM gusen_source_fragment f "
                f"JOIN gusen_source_record s ON s.record_id = f.source_record_id "
                f"JOIN source_body_content b ON b.source_record_id = f.source_record_id "
                f"AND b.json_pointer = f.json_pointer "
                f"WHERE {' AND '.join(where_clauses)} "
                f"ORDER BY f.line_count DESC, f.fragment_id ASC "
                f"LIMIT ?"
            )
            params.append(limit + 1)
            fetched = conn.execute(sql, params).fetchall()
            truncated = len(fetched) > limit
            rows = [dict(row) for row in fetched[:limit]]
    except (sqlite3.Error, OSError) as error:
        return {
            "ok": False,
            "workspaceKey": workspace["workspaceKey"],
            "dialect": dialect_info,
            "executed": False,
            "status": "not-executed",
            "summary": {"totalFragments": 0, "blockedFragments": 0, "errorCount": 0, "warningCount": 0},
            "byRule": {},
            "hotspots": [],
            "findings": [],
            "truncated": False,
            "reason": f"无法只读打开工作区索引：{error}",
        }

    fragment_items: list[dict] = []
    all_findings: list[dict] = []
    for row in rows:
        content = str(row.get("content") or "")
        source_path = str(row.get("display_path") or "")
        if workspace["sourceMode"] == "database" and row["source_table"] in {"page", "procedure"}:
            from common.legacy_source_read import database_workcopy_identity

            with runtime_home_context(home_path):
                identity = database_workcopy_identity(workspace, row)
            source_path = identity.get("sourcePath", source_path)
        source_id = str(row.get("source_id") or "")
        source_name = str(row.get("source_name") or source_id)
        fragment_type = str(row.get("fragment_type") or "")
        json_pointer = str(row.get("json_pointer") or "")
        label = str(row.get("label") or json_pointer or fragment_type)
        language = str(row.get("language") or "")
        line_count = int(row.get("line_count") or len(content.splitlines()))
        virtual_path = _virtual_fragment_path(
            source_path, source_id, fragment_type, json_pointer, label, language
        )
        raw_findings = lint_mod.lint_text(
            content,
            virtual_path,
            api_index=catalog,
            structural=True,
        )
        frag_key = f"{row['fragment_id']}:{virtual_path}"
        frag_errors = 0
        frag_warnings = 0
        codes: list[str] = []
        for item in raw_findings:
            normalized = _normalize_finding(item)
            if normalized["severity"] == "error":
                frag_errors += 1
            else:
                frag_warnings += 1
            if normalized["code"] not in codes:
                codes.append(normalized["code"])
            all_findings.append(
                {
                    **normalized,
                    "sourceId": source_id,
                    "sourceName": source_name,
                    "sourcePath": source_path,
                    "fragmentType": fragment_type,
                    "jsonPointer": json_pointer,
                    "label": label,
                    "fragmentKey": frag_key,
                }
            )
        fragment_items.append(
            {
                "sourceId": source_id,
                "sourceName": source_name,
                "sourcePath": source_path,
                "fragmentType": fragment_type,
                "jsonPointer": json_pointer,
                "label": label,
                "lineCount": line_count,
                "maxNesting": _estimate_max_nesting(content, language),
                "errorCount": frag_errors,
                "warningCount": frag_warnings,
                "codes": codes,
            }
        )

    return _aggregate_impact_from_findings(
        workspace_key=workspace["workspaceKey"],
        dialect_info=dialect_info,
        total_fragments=len(rows),
        fragment_items=fragment_items,
        all_findings=all_findings,
        truncated=truncated,
    )
