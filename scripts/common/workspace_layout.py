"""The shared Git root and directories of its registered projects."""
from __future__ import annotations

from codecs import BOM_UTF8
from pathlib import Path
import re
import subprocess

from common import setup_progress
from common.command_errors import CommandError
from common.persistence import atomic_bytes, atomic_text

RESERVED = {"rules", "docs", "runtime", "nexus", "tools", ".guthon", ".codebuddy", ".codex", ".vscode", ".git"}
PROJECTS_DIRECTORY = "workspace"
IGNORE_BEGIN = b"# BEGIN Guthon workspace runtime"
IGNORE_END = b"# END Guthon workspace runtime"


def directory_name(value, *, reserved=RESERVED):
    if not isinstance(value, str) or not value or value != value.strip():
        raise ValueError("工作区目录名不能为空或包含首尾空格")
    if value in {".", ".."} or re.search(r'[\\/:*?"<>|\x00-\x1f\x7f]', value) or value.endswith("."):
        raise ValueError("工作区目录名包含文件系统不支持的字符")
    if value.casefold() in reserved or re.fullmatch(r"(?i)(?:con|prn|aux|nul|com[1-9]|lpt[1-9])(?:\..*)?", value):
        raise ValueError("工作区目录名与共用目录或系统保留名称冲突")
    return value


def workspace_directory_name(name):
    return directory_name(name, reserved={"config", "guthoncodetool", ".git"})


def workspace_directory(home, name):
    home = Path(home).resolve()
    root = home / workspace_directory_name(name)
    if root.is_symlink() or root.exists() and not root.is_dir():
        raise ValueError(f"开发目录必须是本地数据目录下的独立真实目录：{root}")
    return root


def projects_directory(space):
    directory = space / PROJECTS_DIRECTORY
    if directory.is_symlink() or directory.exists() and not directory.is_dir():
        raise ValueError(f"开发根目录下的 workspace 必须是真实目录：{directory}")
    return directory


def registered_project_directory(space, value):
    """Resolve the registered relative path, including earlier one-level entries."""
    prefix = PROJECTS_DIRECTORY + "/"
    if isinstance(value, str) and value.startswith(prefix):
        # The root ignore block still covers context/ of prior one-level projects.
        name = directory_name(value[len(prefix):], reserved=RESERVED | {"context"})
        root = projects_directory(space) / name
    else:
        root = space / directory_name(value)
    if root.is_symlink() or root.exists() and not root.is_dir():
        raise ValueError("项目目录必须是真实目录")
    return root


def rules_directory(space):
    """Use the existing team rules root, or the legacy docs root."""
    space = Path(space)
    rules = space / "rules"
    if rules.exists() and not rules.is_dir():
        raise ValueError(f"规范目录已被文件占用：{rules}")
    directory = rules if rules.is_dir() else space / "docs"
    if directory.exists() and not directory.is_dir():
        raise ValueError(f"规范目录已被文件占用：{directory}")
    return directory


def _run_setup_git(space, phase, args):
    setup_progress.begin(phase)
    try:
        result = subprocess.run(["git", *args], check=True, stdin=subprocess.DEVNULL,
                                capture_output=True, encoding="utf-8", errors="replace", timeout=15)
    except FileNotFoundError as error:
        raise CommandError("SETUP_GIT_NOT_FOUND", f"{phase}失败：当前运行环境找不到 Git。") from error
    except subprocess.TimeoutExpired as error:
        raise CommandError("SETUP_STAGE_TIMEOUT", f"{phase}超过 {error.timeout:g} 秒：{space}") from error
    except subprocess.CalledProcessError as error:
        detail = " ".join((error.stderr or "").split())[-1000:]
        reason = f"Git 退出码 {error.returncode}"
        if detail:
            reason += f" · {detail}"
        raise CommandError("SETUP_GIT_FAILED", f"{phase}失败：{space}（{reason}）") from error
    except OSError as error:
        raise CommandError("SETUP_GIT_FAILED", f"{phase}失败：无法启动 Git（{error.strerror}）") from error
    return result.stdout.strip()


def initialize_space(home, *, existing=False, directory="var", team_source=None):
    """Prepare a single Git root; retain human instructions and unrelated ignore rules."""
    setup_progress.begin("核对开发目录")
    space = workspace_directory(home, directory)
    git_directory = space / ".git"
    projects = projects_directory(space)
    rules_directory(space)
    if git_directory.is_dir() and next(git_directory.iterdir(), None) is None:
        raise CommandError("SETUP_GIT_DIRECTORY_EMPTY", f"Git 元数据目录为空：{git_directory}。请核对是否为中断初始化留下的目录。")
    gitignore = space / ".gitignore"
    if gitignore.exists() and not gitignore.is_file():
        raise CommandError("SETUP_DIRECTORY_INVALID", f"Git 忽略规则路径已被目录占用：{gitignore}")
    # Windows setup may create var/nexus before invoking this command.
    # Those runtime files alone do not indicate an existing governance space.
    previous_governance = existing or any(
        (space / name).exists()
        for name in ("AGENTS.md", "docs", ".guthon", ".githooks", "tools", ".git")
    )
    space.mkdir(parents=True, exist_ok=True)
    if not git_directory.exists():
        _run_setup_git(space, "创建本地 Git 仓库", ["init", "--quiet", str(space)])
    actual = _run_setup_git(space, "核对本地 Git 根", ["-C", str(space), "rev-parse", "--show-toplevel"])
    if not actual or Path(actual).resolve() != space:
        raise CommandError("SETUP_GIT_ROOT_MISMATCH", f"开发目录必须是独立 Git 工作空间根：{space}。Git 返回：{actual or '空路径'}")
    setup_progress.begin("准备开发目录与 Git 忽略规则")
    if not previous_governance:
        (space / "rules").mkdir(exist_ok=True)
    (space / "docs").mkdir(exist_ok=True)
    projects.mkdir(exist_ok=True)
    update_workspace_ignores(space)
    agents = space / "AGENTS.md"
    if team_source:
        from common.team_governance import sync_team_governance

        sync_team_governance(space, team_source)
    elif not agents.exists():
        atomic_text(agents, """# Guthon 工作空间

本文件适用于当前 Git 工作空间中的所有已注册目录。

- IDE 打开本开发目录，通过 Guthon Nexus 切换工作区。
- 新登记项目位于根 workspace/ 下。
- Codex 可打开具体工作区目录，继承本 Git 根目录的 AGENTS.md。
- 按任务读取开发规范：根 rules/ 存在时优先使用，否则使用根 docs/；根 docs/ 也保存共用参考资料。
- 每个工作区的 checkout/ 是唯一源码目录；docs/ 保存本工作区文档。
- context/ 保存索引、API 基线和恢复记录；runtime/ 保存运行产物。
- 从当前目录通过 workspace-resolve --path 定位工作区；后端操作始终传入明确 workspaceKey。
- Nexus 的当前选择只用于其窗口，不替代 Codex 当前目录或显式请求的目标。
- 本地修改、上传和平台业务验收分别核实，不把文件保存视为平台已生效。

规范正文由 guthon-team 维护和分发，更新时保留用户内容。
""")
    return space


def update_workspace_ignores(space):
    target = space / ".gitignore"
    try:
        original = target.read_bytes()
    except FileNotFoundError:
        original = b""
    projects = f"/{PROJECTS_DIRECTORY}/".encode("ascii")
    rules = [
        b"/*/runtime/", b"/*/context/",
        projects + b"*/runtime/", projects + b"*/context/",
        projects + b"**/checkout/", projects + b"**/readonly/", projects + b"**/database/",
        b"/runtime/", b"/nexus/", b"/tools/", b"/.guthon/", b"/.codebuddy/settings.json",
    ]
    lines = original.split(b"\n")
    contents = [line.removesuffix(b"\r") for line in lines]
    contents[0] = contents[0].removeprefix(BOM_UTF8)
    starts = [index for index, line in enumerate(contents) if line == IGNORE_BEGIN]
    ends = [index for index, line in enumerate(contents) if line == IGNORE_END]
    if not starts and not ends:
        newline = b"\r\n" if b"\r\n" in original else b"\n"
        if original not in (b"", BOM_UTF8) and not original.endswith(b"\n"):
            original += newline
        atomic_bytes(target, original + newline.join([IGNORE_BEGIN, *rules, IGNORE_END, b""]))
        return
    if len(starts) != 1 or len(ends) != 1 or starts[0] >= ends[0]:
        raise ValueError("工作空间 .gitignore 受管区块损坏，请先检查原文件")

    begin = starts[0]
    managed = set(contents[begin + 1:ends[0]])
    missing = [rule for rule in rules if rule not in managed]
    if missing:
        # Insert defaults before existing rules so custom exceptions can still override them.
        suffix = b"\r" if lines[begin].endswith(b"\r") else b""
        lines[begin + 1:begin + 1] = [rule + suffix for rule in missing]
        atomic_bytes(target, b"\n".join(lines))
