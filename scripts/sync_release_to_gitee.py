#!/usr/bin/env python3
"""Maintainer-only mirror of signed GitHub releases; never builds or signs files."""

from __future__ import annotations

import argparse
from contextlib import contextmanager
import getpass
import hashlib
import json
import math
import os
from pathlib import Path
import re
import shutil
import subprocess
import sys
import tempfile
import time
from urllib.parse import urlsplit

ROOT = Path(__file__).resolve().parents[1]
TRUST = ROOT / "plugins/GuthonNexus/gushen-vscode-completion/data/release-trust.json"
KEYCHAIN_SERVICE = "GuthonCodeTool.ReleaseMirror"
GITHUB_MIRROR_SOURCE = "SidWuu/GuthonCodeTool"
GITEE_MIRROR_TARGET = "sidwu/GuthonCodeTool"
MAX_ASSET_BYTES = 512 * 1024 * 1024
METADATA_BYTES = 4 * 1024 * 1024
SKILL_ARCHIVE = "guthon-database-query-verify.zip"
LEGACY_SKILL_ARCHIVE = "guthon-testing.zip"
WINDOWS_EXE = "GuthonCodeTool-windows-x64.exe"
WINDOWS_ZIP = "GuthonCodeTool-windows-x64.zip"
EXPECTED_ASSETS = frozenset((
    WINDOWS_ZIP, "GuthonCodeTool-macos-arm64.zip",
    "GuthonCodeTool-python.pyz", "GuthonCodeTool-python-requirements.txt",
    "GuthonCodeTool-chrome.zip", "guthon-nexus-vscode.vsix", SKILL_ARCHIVE,
    "GuthonCodeTool-release.json", "GuthonCodeTool-checksums.txt",
    "GuthonCodeTool-checksums.signature.json",
))
WINDOWS_ONEDIR_VERSION = (0, 4, 21)
INSTALLER_RETIREMENT_VERSION = (0, 4, 19)
WINDOWS_EXE_ASSETS = (EXPECTED_ASSETS - {WINDOWS_ZIP}) | {WINDOWS_EXE}
LEGACY_INSTALLER_ASSETS = WINDOWS_EXE_ASSETS | {"GuthonCodeSetup.exe", "GuthonCodeSetup.sha256"}
LEGACY_BASE_SETS = (WINDOWS_EXE_ASSETS - {"GuthonCodeTool-release.json"}, WINDOWS_EXE_ASSETS, LEGACY_INSTALLER_ASSETS)
LEGACY_ASSET_SETS = LEGACY_BASE_SETS + tuple(
    (names - {SKILL_ARCHIVE}) | {LEGACY_SKILL_ARCHIVE} for names in LEGACY_BASE_SETS
)
KNOWN_ASSETS = EXPECTED_ASSETS | LEGACY_INSTALLER_ASSETS | {LEGACY_SKILL_ARCHIVE}
RELEASE_SOURCE = re.compile(r"^<!-- guthon-release-source: ([a-f0-9]{40}) -->$", re.M)


class MirrorError(Exception):
    pass


class TransferError(MirrorError):
    pass


class AttachmentQuotaError(TransferError):
    pass


def log(message: str) -> None:
    print(message, flush=True)


def file_hash(file: Path) -> str:
    digest = hashlib.sha256()
    with file.open("rb") as stream:
        for chunk in iter(lambda: stream.read(1024 * 1024), b""):
            digest.update(chunk)
    return digest.hexdigest()


def validate_tag(tag: str) -> str:
    if not re.fullmatch(r"v\d+\.\d+\.\d+", tag):
        raise MirrorError("版本必须为 v0.3.1 这样的稳定发行标签")
    return tag


def validate_repository(repository: str) -> str:
    if not re.fullmatch(r"[A-Za-z0-9][A-Za-z0-9_.-]*/[A-Za-z0-9][A-Za-z0-9_.-]*", repository):
        raise MirrorError("仓库必须为 owner/repository，不接受 URL 或路径")
    return repository


def validate_token(token: str) -> str:
    if not token or not re.fullmatch(r"[A-Za-z0-9_.-]{1,4096}", token):
        raise MirrorError("Gitee 令牌为空或格式无效")
    return token


def credential_store():
    try:
        import keyring
        store = keyring.get_keyring()
    except Exception:
        raise MirrorError("无法访问系统钥匙串；请使用仓库 .venv Python 或 CI 的 GITEE_TOKEN") from None
    if type(store).__module__ not in ("keyring.backends.macOS", "keyring.backends.Windows", "keyring.backends.SecretService"):
        raise MirrorError("需要系统凭据存储后端，不接受文件或明文 keyring 后端")
    return store


def configure_token(repository: str) -> None:
    if not sys.stdin.isatty():
        raise MirrorError("请在本机交互终端配置令牌，不通过聊天、命令参数或重定向传入")
    store = credential_store()
    token = validate_token(getpass.getpass(f"输入 {repository} 的 Gitee 上传令牌（不回显）："))
    try:
        store.set_password(KEYCHAIN_SERVICE, repository, token)
    except Exception:
        raise MirrorError("系统钥匙串保存失败") from None
    log(f"已保存 {repository} 的令牌到系统钥匙串；未写入仓库或配置文件")


def load_token(repository: str) -> str:
    if "GITEE_TOKEN" in os.environ:
        return validate_token(os.environ["GITEE_TOKEN"])
    try:
        token = credential_store().get_password(KEYCHAIN_SERVICE, repository)
    except MirrorError:
        raise
    except Exception:
        raise MirrorError("系统钥匙串读取失败") from None
    if not token:
        raise MirrorError("尚未配置 Gitee 令牌；先运行 .venv/bin/python scripts/sync_release_to_gitee.py --configure-token")
    return validate_token(token)


def run_command(command: list[str], *, timeout: int = 300) -> str:
    try:
        environment = {k: v for k, v in os.environ.items() if k != "GITEE_TOKEN"}
        result = subprocess.run(command, capture_output=True, text=True, timeout=timeout, check=False, env=environment)
    except (OSError, subprocess.TimeoutExpired):
        raise MirrorError(f"{Path(command[0]).name} 不可用或执行超时") from None
    if result.returncode:
        # Do not print child output: authenticated URLs or environment values may be present.
        raise MirrorError(f"{Path(command[0]).name} 执行失败（退出码 {result.returncode}）")
    return result.stdout


def release_asset_sets(tag: str) -> tuple[frozenset[str], ...]:
    version = version_key(tag)
    if version >= WINDOWS_ONEDIR_VERSION:
        return (EXPECTED_ASSETS,)
    if version >= INSTALLER_RETIREMENT_VERSION:
        return (WINDOWS_EXE_ASSETS,)
    return LEGACY_ASSET_SETS


def verify_assets(directory: Path, tag: str) -> dict[str, str]:
    files = list(directory.iterdir())
    names = {file.name for file in files}
    if names not in release_asset_sets(tag):
        raise MirrorError(f"发行目录与 {tag} 的正式签名附件清单不匹配")
    for file in files:
        if file.is_symlink() or not file.is_file() or not 0 < file.stat().st_size <= MAX_ASSET_BYTES:
            raise MirrorError(f"发行附件类型或大小无效：{file.name}")
    try:
        evidence = json.loads(run_command([
            "node", str(ROOT / "scripts/verify_release.mjs"), "--release-dir", str(directory),
            "--trust-file", str(TRUST), "--version", tag[1:],
        ]))
    except MirrorError:
        raise MirrorError("发行签名、版本或附件哈希验证未通过；不会写入 Gitee") from None
    signed_assets = names - {"GuthonCodeTool-checksums.txt", "GuthonCodeTool-checksums.signature.json"}
    if (evidence.get("ok") is not True or evidence.get("signature", {}).get("verified") is not True
            or set(evidence.get("verifiedFiles", [])) != signed_assets):
        raise MirrorError("发行签名验证失败")
    log(f"{tag} 独立发行签名及附件哈希验证通过")
    return {file.name: file_hash(file) for file in files}


def curl_quote(value: str) -> str:
    return '"' + value.replace('\\', '\\\\').replace('"', '\\"').replace('\n', '\\n').replace('\r', '\\r').replace('\t', '\\t') + '"'


@contextmanager
def mirror_lock(repository: str):
    # Keep the lock inode after release; unlinking would let another process bypass it.
    user = str(os.getuid()) if hasattr(os, "getuid") else getpass.getuser()
    folder = Path(tempfile.gettempdir()) / ("guthon-release-mirror-locks-" + hashlib.sha256(user.encode()).hexdigest()[:16])
    folder.mkdir(mode=0o700, exist_ok=True)
    if folder.is_symlink() or not folder.is_dir():
        raise MirrorError("同步锁目录无效")
    if hasattr(os, "getuid") and (folder.stat().st_uid != os.getuid() or folder.stat().st_mode & 0o077):
        raise MirrorError("同步锁目录必须仅由当前用户访问")
    name = hashlib.sha256(repository.encode()).hexdigest() + ".lock"
    file = folder / name
    if file.is_symlink():
        raise MirrorError("同步锁不能是符号链接")
    fd = os.open(file, os.O_CREAT | os.O_RDWR | getattr(os, "O_NOFOLLOW", 0), 0o600)
    try:
        try:
            if os.name == "nt":
                import msvcrt
                if os.fstat(fd).st_size == 0:
                    os.write(fd, b"0")
                os.lseek(fd, 0, os.SEEK_SET)
                msvcrt.locking(fd, msvcrt.LK_NBLCK, 1)
            else:
                import fcntl
                fcntl.flock(fd, fcntl.LOCK_EX | fcntl.LOCK_NB)
        except OSError:
            raise MirrorError("本机已有此仓库的镜像同步在运行，请等待完成") from None
        yield
    finally:
        os.close(fd)


class GiteeClient:
    def __init__(self, repository: str, work: Path, token: str = ""):
        self.repository = validate_repository(repository)
        self.api = f"https://gitee.com/api/v5/repos/{repository}"
        self.work = work
        self.token = token

    def transfer(self, url: str, target: Path, *, method: str = "GET", fields: dict[str, str] | None = None,
                 upload: Path | None = None, limit: int = METADATA_BYTES, download: bool = False) -> int:
        parsed = urlsplit(url)
        if parsed.scheme != "https" or parsed.username or parsed.password or parsed.fragment:
            raise MirrorError("仅接受无凭据的 HTTPS 地址")
        if parsed.hostname != "gitee.com":
            raise MirrorError("初始请求地址必须属于 gitee.com")
        if method != "GET" and not url.startswith(self.api + "/"):
            raise MirrorError("写入请求必须属于指定 Gitee 仓库 API")
        config = []
        if url.startswith(self.api + "/") and (
            method == "DELETE" or (method == "GET" and self.token)
        ):
            config.append("header = " + curl_quote("Authorization: Bearer " + validate_token(self.token)))
        elif method != "GET":
            field_option = "data-urlencode" if method == "PATCH" else "form-string"
            config.append(field_option + " = " + curl_quote("access_token=" + validate_token(self.token)))
            for name, value in (fields or {}).items():
                config.append(field_option + " = " + curl_quote(name + "=" + value))
        if upload:
            # Curl multipart file paths need their own quoted envelope.
            file_value = str(upload).replace('\\', '\\\\').replace('"', '\\"')
            config.append("form = " + curl_quote('file=@"' + file_value + '"'))
            # Allow slow uploads and give Gitee time to return the final response.
            budget = min(3600, math.ceil(upload.stat().st_size / (16 * 1024)) + 120)
        elif download:
            budget = min(300, max(90, math.ceil(limit / (128 * 1024)) + 30))
        else:
            budget = 30
        # Gitee's 302 redirect body can exceed a tiny signature/checksum file.
        # Bound the redirect response separately; final bytes still require exact size/hash.
        response_limit = max(METADATA_BYTES, limit) if download else limit
        low_speed_options = [] if upload else ["--speed-limit", "32768", "--speed-time", "30"]
        command = [
            "curl", "--disable", "--silent", "--show-error", "--http1.1", "--proto", "=https",
            "--proto-redir", "=https", "--connect-timeout", "8", "--max-time", str(budget),
            *low_speed_options, "--max-filesize", str(response_limit),
            "--request", method, "--output", str(target), "--write-out", "%{json}",
            "--config", "-", "--user-agent", "GuthonCodeTool-ReleaseMirror", url,
        ]
        if download:
            command[1:1] = ["--location", "--max-redirs", "5"]
            # --disable must be first, so ~/.curlrc cannot alter credential routing.
            command.remove("--disable")
            command.insert(1, "--disable")
        environment = {k: v for k, v in os.environ.items() if k not in ("GITEE_TOKEN", "GH_TOKEN", "GITHUB_TOKEN")}
        started = time.monotonic()
        process = subprocess.Popen(command, stdin=subprocess.PIPE, stdout=subprocess.PIPE, stderr=subprocess.PIPE, env=environment)
        try:
            initial_input = ("\n".join(config) + "\n").encode()
            while True:
                try:
                    stdout, _ = process.communicate(input=initial_input, timeout=10)
                    break
                except subprocess.TimeoutExpired:
                    initial_input = None
                    elapsed = time.monotonic() - started
                    if (target.exists() and target.stat().st_size > response_limit) or elapsed > budget + 10:
                        process.kill()
                        process.communicate()
                        raise TransferError("传输超过大小或时间上限")
                    log(f"  传输中：已耗时 {elapsed:.0f}s（本次上限 {budget}s）")
            try:
                metrics = json.loads(stdout)
                status = int(metrics.get("http_code", 0))
            except (ValueError, TypeError):
                raise TransferError("curl 未返回有效传输结果") from None
            rate = metrics.get("speed_upload" if upload else "speed_download", 0)
            log(f"  HTTP {status} · {metrics.get('time_total', 0):.1f}s · TLS {metrics.get('time_appconnect', 0):.2f}s · {rate / 1024:.1f} KiB/s")
            if process.returncode or (target.exists() and target.stat().st_size > limit):
                raise TransferError(f"传输失败（curl {process.returncode}，HTTP {status}）；不输出响应或令牌")
            return status
        finally:
            if process.poll() is None:
                process.kill()
                process.communicate()

    def json_request(self, suffix: str, *, method: str = "GET", fields: dict[str, str] | None = None,
                     upload: Path | None = None, allow_missing: bool = False):
        target = self.work / "api-response.json"
        for attempt in range(3 if method == "GET" else 1):
            try:
                status = self.transfer(self.api + suffix, target, method=method, fields=fields, upload=upload)
                if status == 404 and allow_missing:
                    return None
                if not 200 <= status < 300:
                    if status == 400 and upload is not None:
                        try:
                            message = json.loads(target.read_bytes()).get("message", "")
                        except (ValueError, AttributeError):
                            message = ""
                        if isinstance(message, str) and "文件大小已超出仓库附件配额" in message:
                            raise AttachmentQuotaError("Gitee 仓库附件配额不足")
                    raise TransferError(f"Gitee API 请求失败（HTTP {status}）")
                try:
                    body = json.loads(target.read_bytes())
                except ValueError:
                    raise TransferError("Gitee API 返回无效 JSON") from None
                if body is None and not allow_missing:
                    raise TransferError("Gitee API 返回空结果")
                return body
            except TransferError:
                if method != "GET" or attempt == 2:
                    raise
                log("  只读请求失败，短暂等待后重试")
                time.sleep(2 * (attempt + 1))

    def release(self, tag: str):
        body = self.json_request("/releases/tags/" + validate_tag(tag), allow_missing=True)
        if body is None:
            return None
        if not isinstance(body, dict) or type(body.get("id")) is not int or body["id"] <= 0 or body.get("tag_name") != tag:
            raise MirrorError("Gitee 响应缺少有效发行 ID 或标签不一致")
        if body.get("prerelease") is not False or not isinstance(body.get("assets"), list):
            raise MirrorError("Gitee 目标不是有效的稳定发行")
        return body

    def download_hash(self, asset: dict, file: Path) -> str:
        url = asset.get("browser_download_url")
        if not isinstance(url, str) or not url.startswith(f"https://gitee.com/{self.repository}/releases/download/"):
            raise MirrorError("Gitee 附件地址与目标仓库不一致")
        return self._download_hash(url, name=file.name, size=file.stat().st_size)

    def _download_hash(self, url: str, *, name: str, size: int) -> str:
        target = self.work / "download-verification"
        for attempt in range(3):
            try:
                status = self.transfer(url, target, limit=size, download=True)
                if status != 200 or target.stat().st_size != size:
                    raise TransferError(f"附件下载失败或大小不一致：{name}")
                return file_hash(target)
            except TransferError:
                if attempt == 2:
                    raise
                time.sleep(2 * (attempt + 1))

    def list_releases(self):
        seen = set()
        for page in range(1, 101):
            rows = self.json_request(f"/releases?per_page=100&page={page}")
            if not isinstance(rows, list):
                raise MirrorError("Gitee 发行列表格式无效")
            for release in rows:
                tag = release.get("tag_name") if isinstance(release, dict) else None
                release_id = release.get("id") if tag else None
                if (not isinstance(tag, str) or type(release_id) is not int or release_id <= 0
                        or tag in seen or not isinstance(release.get("assets"), list)):
                    raise MirrorError("Gitee 发行列表存在无效或重复记录")
                seen.add(tag)
                yield release
            if len(rows) < 100:
                return
        raise MirrorError("Gitee 发行列表超出可安全核对范围")

    def attachments(self, release_id: int) -> dict[str, dict]:
        rows = self.json_request(f"/releases/{release_id}/attach_files")
        if not isinstance(rows, list):
            raise MirrorError("Gitee 发行附件列表格式无效")
        attachments = {}
        ids = set()
        for row in rows:
            name = row.get("name") if isinstance(row, dict) else None
            attachment_id, size = (row.get("id"), row.get("size")) if name else (None, None)
            if (not isinstance(name, str) or not re.fullmatch(r"[A-Za-z0-9][A-Za-z0-9_.-]{0,199}", name)
                    or name in attachments or type(attachment_id) is not int or attachment_id <= 0
                    or attachment_id in ids or type(size) is not int or not 0 < size <= MAX_ASSET_BYTES):
                raise MirrorError("Gitee 发行附件存在无效或重复标识")
            ids.add(attachment_id)
            attachments[name] = row
        return attachments

    def delete_attachment(self, release_id: int, attachment_id: int) -> None:
        url = f"{self.api}/releases/{release_id}/attach_files/{attachment_id}"
        result = self.transfer(url, self.work / "delete-response", method="DELETE")
        if result not in (200, 204):
            raise TransferError(f"Gitee 删除附件失败（HTTP {result}）")


def asset_map(release: dict) -> dict[str, dict]:
    result = {}
    for asset in release["assets"]:
        if not isinstance(asset, dict) or not isinstance(asset.get("name"), str):
            raise MirrorError("Gitee 返回无效附件记录")
        name = asset["name"]
        if name in KNOWN_ASSETS:
            if name in result:
                raise MirrorError(f"Gitee 存在重复附件，请人工核查：{name}")
            result[name] = asset
    return result


def version_key(tag: str) -> tuple[int, int, int]:
    major, minor, patch = validate_tag(tag)[1:].split(".")
    return int(major), int(minor), int(patch)


def require_github_backups(repository: str, tag: str, attachments: dict[str, dict]) -> None:
    release = json.loads(run_command(["gh", "api", f"repos/{repository}/releases/tags/{tag}"]))
    if release.get("tag_name") != tag or release.get("draft") is not False or release.get("prerelease") is not False:
        raise MirrorError(f"GitHub {tag} 缺少对应的正式发行备份")
    backups = {asset["name"]: asset for asset in release["assets"]}
    for name, attachment in attachments.items():
        backup = backups.get(name, {})
        digest = backup.get("digest") or ""
        if (backup.get("size") != attachment["size"] or not isinstance(digest, str)
                or not re.fullmatch(r"sha256:[0-9a-f]{64}", digest)):
            raise MirrorError(f"GitHub {tag} 缺少可核验的附件备份：{name}")


def gitee_tags(repository: str) -> dict[str, str]:
    output = run_command(["git", "ls-remote", "--refs", "--tags", f"https://gitee.com/{repository}.git"])
    return {ref.removeprefix("refs/tags/"): commit for commit, ref in (
        line.split("\t", 1) for line in output.splitlines()
    )}


def prune_attachments(client: GiteeClient, github: str, target: str, *,
                      before: str | None = None, bytes_needed: int = 0) -> None:
    if (github, client.repository) != (GITHUB_MIRROR_SOURCE, GITEE_MIRROR_TARGET):
        raise MirrorError("附件清理仅适用于已配置的 GuthonCodeTool 镜像")
    if before is not None and version_key(before) > version_key(target):
        raise MirrorError("清理截止版本不能晚于目标发行")
    releases = sorted((release for release in client.list_releases()
                       if release.get("prerelease") is False and not release.get("draft")
                       and re.fullmatch(r"v\d+\.\d+\.\d+", release["tag_name"])),
                      key=lambda release: version_key(release["tag_name"]))
    complete = [release["tag_name"] for release in releases
                if frozenset(asset_map(release)) in release_asset_sets(release["tag_name"])]
    protected = {target, *complete[-2:]}
    cutoff = version_key(before or target)
    plan = []
    planned_bytes = 0
    for release in releases:
        tag = release["tag_name"]
        if version_key(tag) >= cutoff:
            break
        if tag in protected:
            continue
        names = [asset["name"] for asset in release["assets"]
                 if asset.get("browser_download_url", "").startswith(f"https://gitee.com/{client.repository}/releases/download/")]
        if not names:
            continue
        attachments = client.attachments(release["id"])
        if sorted(attachments) != sorted(names):
            raise MirrorError(f"Gitee {tag} 附件清单发生变化，请重新同步")
        require_github_backups(github, tag, attachments)
        plan.append((tag, release["id"], attachments))
        planned_bytes += sum(attachment["size"] for attachment in attachments.values())
        if before is None and planned_bytes >= bytes_needed:
            break
    if planned_bytes < bytes_needed:
        raise MirrorError(f"可核验的旧发行附件只有 {planned_bytes} 字节，低于待补的 {bytes_needed} 字节")
    if not plan:
        log("已授权范围内没有待清理的发行附件")
        return

    tags = gitee_tags(client.repository)
    tag_names = {target, *(tag for tag, _, _ in plan)}
    if not tag_names <= tags.keys():
        raise MirrorError("Gitee 缺少目标或旧发行的 Git 标签")
    log(f"清理计划 · {len(plan)} 个旧发行 · {sum(len(assets) for _, _, assets in plan)} 个附件 · {planned_bytes} 字节")
    for tag, release_id, attachments in plan:
        current = client.release(tag)
        if current is None or current["id"] != release_id or client.attachments(release_id) != attachments:
            raise MirrorError(f"Gitee {tag} 发行或附件标识已变化")
        for name, attachment in sorted(attachments.items()):
            try:
                client.delete_attachment(release_id, attachment["id"])
            except TransferError:
                result = client.attachments(release_id)
                if name in result:
                    raise
            log(f"已清理 Gitee 旧附件 · {tag} · {name} · {attachment['size']} 字节")
        remaining = client.release(tag)
        if (remaining is None or remaining["id"] != release_id or remaining.get("body") != current.get("body")
                or remaining.get("name") != current.get("name")
                or client.attachments(release_id)):
            raise MirrorError(f"Gitee {tag} 发行页或附件清理结果校验失败")
    retained = gitee_tags(client.repository)
    if any(retained.get(tag) != tags[tag] for tag in tag_names):
        raise MirrorError("清理后 Git 标签核验失败")
    log(f"旧附件清理已回读核验 · {planned_bytes} 字节 · Git 标签保留")


def verify_mirror(client: GiteeClient, tag: str, directory: Path, hashes: dict[str, str], notes: str) -> None:
    release = client.release(tag)
    if release is None:
        raise MirrorError("Gitee 尚无此版本；只读验收不会创建发行")
    assets = asset_map(release)
    if set(assets) != set(hashes):
        raise MirrorError("Gitee 附件清单与 GitHub 发行不一致")
    if release.get("body", "").replace("\r\n", "\n").strip() != notes.strip():
        raise MirrorError("Gitee 发行说明与指定 GitHub 版本不一致")
    for name, asset in sorted(assets.items()):
        file = directory / name
        log(f"下载核验 {name}（{file.stat().st_size} 字节）")
        if client.download_hash(asset, file) != hashes[name]:
            raise MirrorError(f"远端附件 SHA-256 与 GitHub 发行不一致：{name}")
    final = client.release(tag)
    if (final is None or final["id"] != release["id"] or asset_map(final) != assets
            or final.get("body", "").replace("\r\n", "\n").strip() != notes.strip()):
        raise MirrorError("Gitee 发行在 SHA-256 回验期间发生变化")
    log(f"完成：Gitee {tag} 的发行说明和全部 {len(hashes)} 个附件的 SHA-256 与 GitHub 签名发行一致")


def mirror(client: GiteeClient, tag: str, directory: Path, hashes: dict[str, str], notes: str,
           *, quota_cleanup=None) -> None:
    release = client.release(tag)
    if release is None:
        try:
            client.json_request("/releases", method="POST", fields={
                "tag_name": tag, "target_commitish": tag, "name": "GuthonCodeTool " + tag,
                "body": notes, "prerelease": "false",
            })
        except TransferError:
            log("创建请求未确认，先重新查询目标发行，避免重复创建")
        release = client.release(tag)
        if release is None:
            raise MirrorError("未确认 Gitee 发行已创建；可重新运行同一命令")
    release_id = release["id"]
    published_notes = release.get("body", "").replace("\r\n", "\n").strip()
    if published_notes != notes.strip():
        expected_source = RELEASE_SOURCE.findall(notes)
        if expected_source and expected_source != RELEASE_SOURCE.findall(published_notes):
            previous_assets = asset_map(release)
            if previous_assets:
                checksum_name = "GuthonCodeTool-checksums.txt"
                checksum = previous_assets.get(checksum_name)
                if checksum is None or client.download_hash(checksum, directory / checksum_name) != hashes[checksum_name]:
                    raise MirrorError("Gitee 同版本附件的签名校验清单与当前发行不一致，保留原发行和附件")
        client.json_request(f"/releases/{release_id}", method="PATCH", fields={
            "tag_name": tag, "name": "GuthonCodeTool " + tag, "body": notes, "prerelease": "false",
        })
        release = client.release(tag)
        if (release is None or release["id"] != release_id
                or release.get("body", "").replace("\r\n", "\n").strip() != notes.strip()):
            raise MirrorError("Gitee 发行说明更新未通过核验")
    sizes = {name: (directory / name).stat().st_size for name in hashes}
    remote_assets = client.attachments(release_id)
    for name in sorted(hashes):
        file = directory / name
        uploads, upload_limit = 0, 2
        quota_error = None
        while True:
            existing = remote_assets.get(name)
            if existing:
                if existing["size"] != sizes[name]:
                    raise MirrorError(f"远端同名附件大小冲突，保留原文件并停止：{name}")
                log(f"已登记 {name}（{sizes[name]} 字节），不重复上传")
                break
            if quota_error is not None:
                if quota_cleanup is None:
                    raise quota_error
                missing = hashes.keys() - remote_assets.keys()
                quota_cleanup(sum(sizes[asset] for asset in missing))
                quota_cleanup = None
                quota_error = None
                upload_limit = max(upload_limit, uploads + 1)
                remote_assets = client.attachments(release_id)
                continue
            if uploads >= upload_limit:
                raise MirrorError(f"未确认 {name} 已上传；已完成附件保留，重新运行可补齐")
            # Recheck local bytes before transmission: the verifier may use a caller-owned folder.
            if file.is_symlink() or file_hash(file) != hashes[name]:
                raise MirrorError(f"上传前本地附件发生变化：{name}")
            uploads += 1
            log(f"上传 {name}（{sizes[name]} 字节，第 {uploads}/{upload_limit} 次）")
            try:
                client.json_request(f"/releases/{release_id}/attach_files", method="POST", upload=file)
            except AttachmentQuotaError as error:
                quota_error = error
            except TransferError as error:
                log(f"上传结果未确认（{error}）。重新查询附件清单后再决定是否补传")
            time.sleep(2)
            remote_assets = client.attachments(release_id)
    final = client.release(tag)
    if final is None or final["id"] != release_id or set(asset_map(final)) != set(hashes):
        raise MirrorError("同步结束后附件集合发生变化")
    if final.get("body", "").replace("\r\n", "\n").strip() != notes.strip():
        raise MirrorError("Gitee 发行说明与指定 GitHub 版本不一致")
    final_sizes = {name: asset["size"] for name, asset in client.attachments(release_id).items()
                   if name in KNOWN_ASSETS}
    if final_sizes != sizes:
        raise MirrorError("Gitee 附件最终名称或大小与 GitHub 发行不一致")
    log(f"完成：Gitee {tag} 的发行说明和全部 {len(hashes)} 个附件的名称、大小与 GitHub 发行一致")


def main(argv: list[str] | None = None) -> int:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--tag", help="稳定发行标签，例如 v0.3.1")
    parser.add_argument("--github-repo", default=GITHUB_MIRROR_SOURCE)
    parser.add_argument("--gitee-repo", default=GITEE_MIRROR_TARGET)
    parser.add_argument("--configure-token", action="store_true", help="交互输入令牌并保存到系统钥匙串")
    parser.add_argument("--verify-only", action="store_true", help="只读下载验收，不需要令牌，不写入 Gitee")
    parser.add_argument("--expected-source-sha", default="", help="核对 GitHub 发行说明中的发布来源提交（CI）")
    parser.add_argument("--no-quota-cleanup", action="store_true", help="附件配额不足时报告失败，保留旧附件")
    parser.add_argument("--prune-before", metavar="TAG", help="同步前清理早于指定标签的旧发行附件，保留发行和 Git 标签")
    parser.add_argument("--release-dir", type=Path, help="使用已下载的正式签名附件目录（CI）")
    parser.add_argument("--notes-file", type=Path, help="与指定版本匹配的发行说明（CI）")
    args = parser.parse_args(argv)
    try:
        github = validate_repository(args.github_repo)
        gitee = validate_repository(args.gitee_repo)
        if args.configure_token:
            if (args.tag or args.verify_only or args.expected_source_sha or args.no_quota_cleanup
                    or args.release_dir or args.notes_file or args.prune_before):
                raise MirrorError("令牌配置需单独执行，不同时同步发行")
            configure_token(gitee)
            return 0
        if not args.tag:
            raise MirrorError("请显式指定 --tag，不自动选择或创建版本")
        tag = validate_tag(args.tag)
        if args.expected_source_sha and not re.fullmatch(r"[a-f0-9]{40}", args.expected_source_sha):
            raise MirrorError("GitHub 发布来源提交必须为 40 位 SHA")
        if args.prune_before and args.verify_only:
            raise MirrorError("只读验收不能清理旧发行附件")
        for program in ("node", "curl", "gh"):
            if program == "gh" and args.release_dir and args.notes_file:
                continue
            if not shutil.which(program):
                raise MirrorError(f"缺少 {program}，请先安装本机维护工具")
        token = "" if args.verify_only else load_token(gitee)
        with mirror_lock(gitee), tempfile.TemporaryDirectory(prefix="guthon-release-mirror-") as temporary:
            work = Path(temporary)
            directory = work / "release"
            directory.mkdir()
            if args.release_dir:
                if args.release_dir.is_symlink():
                    raise MirrorError("附件目录不能是符号链接")
                source = args.release_dir.resolve(strict=True)
                if {file.name for file in source.iterdir()} not in release_asset_sets(tag):
                    raise MirrorError(f"输入目录与 {tag} 的正式签名附件清单不匹配")
                for file in source.iterdir():
                    if file.is_symlink() or not file.is_file() or not 0 < file.stat().st_size <= MAX_ASSET_BYTES:
                        raise MirrorError("输入附件类型或大小无效")
                    shutil.copyfile(file, directory / file.name)
            else:
                log(f"从 GitHub 下载 {github} {tag} 的正式附件，不重新构建")
                metadata = json.loads(run_command(["gh", "release", "view", tag, "--repo", github,
                                                   "--json", "tagName,isDraft,isPrerelease,assets"]))
                assets = metadata.get("assets", [])
                names = {asset.get("name") for asset in assets}
                if (metadata.get("tagName") != tag or metadata.get("isDraft") is not False
                        or metadata.get("isPrerelease") is not False or len(assets) != len(names)
                        or names not in release_asset_sets(tag)
                        or any(type(asset.get("size")) is not int or not 0 < asset["size"] <= MAX_ASSET_BYTES for asset in assets)):
                    raise MirrorError("GitHub 目标不是包含完整签名附件的稳定发行")
                run_command(["gh", "release", "download", tag, "--repo", github, "--dir", str(directory)])
            hashes = verify_assets(directory, tag)
            if args.notes_file:
                if args.notes_file.is_symlink() or args.notes_file.stat().st_size > METADATA_BYTES:
                    raise MirrorError("发行说明文件无效或过大")
                notes = args.notes_file.read_text(encoding="utf-8")
            else:
                notes = run_command(["gh", "release", "view", tag, "--repo", github, "--json", "body", "--jq", ".body"]).strip()
            if not notes.strip() or len(notes.encode()) > METADATA_BYTES:
                raise MirrorError("指定发行说明为空或过大")
            if args.expected_source_sha and RELEASE_SOURCE.findall(notes) != [args.expected_source_sha]:
                raise MirrorError("GitHub 发行来源与触发镜像的提交不一致")
            log(f"目标 Gitee {gitee} · {'只读 SHA-256 回验' if args.verify_only else '按附件清单补传'}")
            client = GiteeClient(gitee, work, token)
            if args.verify_only:
                verify_mirror(client, tag, directory, hashes, notes)
                return 0
            if args.prune_before:
                prune_attachments(client, github, tag, before=args.prune_before)
            auto_cleanup = (not args.prune_before and not args.no_quota_cleanup
                            and (github, gitee) == (GITHUB_MIRROR_SOURCE, GITEE_MIRROR_TARGET))
            def recover_quota(bytes_needed):
                prune_attachments(client, github, tag, bytes_needed=bytes_needed)
            mirror(client, tag, directory, hashes, notes, quota_cleanup=recover_quota if auto_cleanup else None)
        return 0
    except (MirrorError, OSError, ValueError) as error:
        # Arbitrary child/keyring errors are deliberately excluded from output.
        message = str(error) if isinstance(error, MirrorError) else type(error).__name__
        print("同步失败：" + message, file=sys.stderr)
        return 1


if __name__ == "__main__":
    raise SystemExit(main())
