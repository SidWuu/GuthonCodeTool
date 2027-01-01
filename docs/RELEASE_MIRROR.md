# 维护者发行与 Gitee 镜像同步

GitHub Actions 构建、签名并发布 GitHub Release。发布成功后，`Build Release` 自动触发独立的 `Sync Gitee Release`。常规镜像同步指定版本并回读发行说明、正式附件名称及大小。完整 SHA-256 回验可按需触发。镜像任务单独报告结果，GitHub 发行可独立完成。普通同事按 Nexus 中所选的 GitHub/Gitee 更新源使用工具。

## 从 main 发布

正式发行和同版本组件更新直接从 `main` 完成。仅为新功能验证创建分支，验证通过后先合入 `main`，再纳入发行。

1. 在 `main` 核对发布范围、组件版本和已确认的发行说明，执行与改动范围匹配的回归验证。
2. 在 `main` 完成发行提交并推送到 `origin/main`。同一次发行在 `[build]` 自动触发和 `--ref main` 手动触发之间选一种。手动触发仅接受 `refs/heads/main`，选择其他分支或标签时发布计划不会执行。
3. 发布和镜像回验完成后，核对发行来源提交、标签和本地 `main` 的基线。让本地工作区包含已发布的内容，并保留未纳入发行的改动和草稿。

完整发行中，若 Chrome 扩展和数据库只读验证技能均无变更，手动触发时可在 `reuse_plugins_from` 填写已有稳定版标签。工作流先验证原发行签名及附件摘要，再逐文件核对两个原包和当前源码，完全一致才沿用原包。任一检查失败会停止发布。浏览器扩展保留原版本与构建标识，随 Nexus 分发的本地 Bridge 仍按当前源码构建。

完整发行分别构建 Windows x64 和 macOS ARM64。若 macOS 作业因 GitHub 托管 runner 未分配而取消，在原运行中仅重跑 macOS 作业。首次使用 `macos-15`，应用构建作业重跑时 macOS 使用 `macos-26`。重跑保留原提交及发行说明，并复用该运行中已成功的其他构建。macOS 仍须通过 ARM64 架构及冒烟检查，完整附件齐备并验签后才会发布。

macOS 作业用[构建脚本](../.github/scripts/macos_runtime.py)在临时目录校验并编译 CPython 和 SQLite，使用构建机的 Clang、OpenSSL 3 和 xz 头文件。标准库扩展随解释器加载，减少独立 Hook 解析工作区时反复解压的文件。维护版本时同步核对 [Python 源码](https://www.python.org/downloads/source/)和 [SQLite 下载页](https://www.sqlite.org/download.html)公布的摘要。保留单文件 ZIP 和原启动路径，用户无需自行编译。

从成品解压后，工作流核对启动文件和内置库的系统版本要求、依赖路径及本地代码签名，再用实际程序分别按工作区键和路径解析同一目标。两次解析各自限时 15 秒，身份、目录或来源不一致时停止。应用检查与发行附件验签分别执行。

## 按组件更新当前 GitHub 版本

`release.yml` 继续由 main 上含 `[build]` 的提交或手动运行触发。默认 `release_mode=auto`，以当前 `VERSION` 对应 Release 上记录的最后成功发布源码为基线判断改动范围；旧 Release 没有记录时使用原 tag 的提交。未发布的累计改动也纳入判断。

- 只有 Bridge、Nexus 或 `skills/guthon-database-query-verify/` 改动时，只重建受影响的组件附件，替换同一个 Release 中的同名附件，不改 `VERSION`、不创建新 tag，不重建 Python、Windows/macOS 应用。
- 首次发布更名后的数据库只读验证技能时，提高 `VERSION` 并执行完整发行。旧版本继续使用其原有签名附件。
- 仅修改 Bridge 本地服务时只重打包内置该服务的 Nexus。仅修改浏览器扩展时只重打包 Chrome 附件。两处都有改动时同时更新两个附件。组件发布同步重建发行清单、完整附件摘要和签名，并在发布前验证保留附件与新附件。
- 签名发行清单从 Python 脚本包读取后端版本和构建标识，从 VSIX 和 Chrome 附件计算各自的构建标识。完整构建在两个原生平台分别核对应用、ToolHost 和同批脚本包的版本及构建标识。组件更新保留原脚本包的后端身份。旧清单没有后端构建标识时，仍按原版本和签名摘要核验。首次向仅支持按版本更新的 Nexus 分发该能力时，须提高 Nexus 组件版本。组件安装完成后分别核对实际加载的 Nexus 构建和托管 Chrome 运行回执。
- 后端、运行配置模板、版本或构建流程等改动仍执行全量构建。文档、Python 测试、组件的 <code>*.test.js</code> 及发布范围判定脚本自身不进入组件附件，仅这些文件变化时不发布；服务目录中的测试变化也不触发 Nexus 重建。当前版本没有已发布 Release 时执行全量构建。
- Windows ZIP 从 v0.4.21 起随完整发行交付，同版 VSIX 为 Nexus 2.9.21。旧版 Nexus 会在 Windows 和 macOS 上按原 EXE 名称校验发行清单，两端都需先手动安装同版 VSIX。镜像按各标签的附件集合验签。[安装 Nexus](GuthonCodeTool_使用手册.html#1-3-安装-nexus)及[连接已有工作区](GuthonCodeTool_使用手册.html#1-4-设置工作空间)。
- 手动选择 `release_mode=full` 可强制全量构建。组件替换要求目标 Release 未启用 GitHub 不可变保护、当前发行签名有效且 CI 配有签名私钥；不能验证时停止，不以未签名元数据覆盖已签名发行。

已发布的不可变 Release 无法解除附件保护，必须提升 `VERSION` 后发布新版本；工作流会在构建前拒绝替换，不自动提升版本或修改仓库保护设置。

组件替换保留原发行说明、追加组件更新记录，不改 Release 的 tag 指向或 latest 状态。GitHub 附件逐个替换，客户端在短暂的元数据不一致期间会拒绝校验；上传或说明更新报错时流程尝试恢复原附件和说明。应用沿用原构建，新组件通过单独附件分发。组件更新成功后也会触发独立的 Gitee 镜像任务。同版本的发行来源提交变化且 Gitee 已有附件时，镜像任务先比较单个签名校验清单；清单缺失或不一致时保留旧发行说明和附件。需要确认镜像附件的实际字节时，执行完整 SHA-256 回验。

## 私有发行说明与公开材料

维护者在本机 `docs/private/releases/v<版本>.md` 准备提交及发行说明；该目录已被 Git 忽略，源文件不提交。提交备注与 GitHub/Gitee Release 最终正文仍是公开内容，发布前需检查正文，不将凭据或内部地址直接作为发行正文。

自动发行使用提交说明。需要直接使用私有文件中的可公开正文时，先在 `main` 提交并推送对应版本的代码，再从仓库根目录手动触发发行：

```bash
.venv/bin/python - <<'PY'
import json
from pathlib import Path
import subprocess

version = Path("VERSION").read_text().strip()
notes = Path(f"docs/private/releases/v{version}.md").read_text(encoding="utf-8")
if not notes.strip():
    raise SystemExit("发行说明不能为空")
subprocess.run(
    ["gh", "workflow", "run", "release.yml", "--ref", "main", "--json"],
    input=json.dumps({"release_notes": notes}), text=True, check=True,
)
PY
```

命令只将正文传入 `release_notes` 工作流参数，不上传私有文件，不将正文拼接进 shell。触发前确认本机 `VERSION` 与已推送的 main 一致；不要同时触发自动发行和手动发行。

Windows 指南使用的 `docs/windows-install-images/` 配图继续随指南提交和部署。额外原始全过程截图保存在本机 `docs/private/windows-install-originals/`，不提交、不被 Pages 复制。本地开发打包得到的 `*.vsix` 同样只保留在磁盘；正式 VSIX 由 CI 构建并通过 Release 分发。

## 本机准备

从 GuthonCodeTool 工具仓库根目录执行。需要 `gh`、Node.js、`curl` 和 Python；使用仓库 `.venv` 可复用已安装的 `keyring`。GitHub CLI 需能读取对应公开 Release。本机同步器不需要发行签名私钥。

准备具有目标 Gitee 仓库发行与附件写入权限的上传令牌，在本机交互终端输入一次：

```bash
.venv/bin/python scripts/sync_release_to_gitee.py --configure-token
```

输入不回显。macOS 使用系统钥匙串，服务名为 `GuthonCodeTool.ReleaseMirror`，默认账户为 `sidwu/GuthonCodeTool`；不创建令牌文件，不把令牌放进命令参数、Git 或聊天。脚本不接受明文文件凭据后端。使用其他目标仓库时，配置和同步两次命令都需显式提供相同的 `--gitee-repo owner/repository`。

## 本机手动补同步

GitHub 对应版本发布后执行：

```bash
.venv/bin/python scripts/sync_release_to_gitee.py --tag v0.3.3
```

版本必须明确指定。默认来源为 `SidWuu/GuthonCodeTool`，目标为 `sidwu/GuthonCodeTool`。从 `v0.4.19` 起，完整签名发行包含 10 个附件，包括 Windows x64 应用、macOS 应用、Python 脚本及依赖清单、Nexus、Bridge、数据库只读验证技能和签名元数据。v0.4.19 和 v0.4.20 的 Windows 附件是独立 EXE，从 v0.4.21 起为 ZIP。同步需要指定已有的稳定版 Git 标签。

执行过程：

1. 下载 GitHub 正式附件到临时目录，使用仓库中已固定的公钥验证版本、独立签名和全部附件哈希。
2. 核对 Gitee 目标发行，缺失时以已有同名标签创建发行；更新对应版本说明。
3. 回读 Gitee 附件清单。同名附件大小一致时跳过，大小冲突或重复同名附件时停止。
4. 补传缺失附件。上传超时后先回查附件清单，仍缺失时才补传。常规上传每个附件最多尝试两次。收到明确的配额错误且回查发现当前附件仍缺失时，按下节规则自动清理，清理后可再尝试上传一次。
5. 回读确认发行说明和正式附件的名称、大小与 GitHub 一致。常规同步无需从 Gitee 逐项下载附件正文。

连接上限为 8 秒。附件上传按 16 KiB/s 估算传输时间，另留 120 秒等待最终响应，单次最长 60 分钟。上传期间由总时限控制等待。附件下载按大小设置 90–300 秒上限，普通 API 请求上限为 30 秒，两者仍会在持续 30 秒低于 32 KiB/s 时停止。传输期间每 10 秒显示耗时，结束时显示 HTTP 状态、TLS 时间和平均速度。上传失败时记录脱敏的传输原因，再回查远端。只读网络请求最多尝试三次，已完成的远端附件会保留。

本机同一仓库的同步使用进程锁，退出后自动释放。开始手动补同步前，确认同一目标仓库的自动镜像任务及其他机器上的同步均已结束。

## 旧发行附件保留规则

GitHub Actions 镜像任务和本机同步均对默认 GuthonCodeTool 镜像启用配额清理。Gitee 明确返回仓库附件配额不足且回查发现当前附件仍缺失时，直接执行清理，无需另行批准。上传超时或其他传输错误只触发回查和常规重试。本机可传入 `--no-quota-cleanup` 保留旧附件。清理会保留当前同步目标和 Gitee 最近两个附件齐全的稳定版，在比目标早的稳定发行中，从最早开始选择仍带附件的版本，预计释放量达到本次待补附件的总大小即停止选择。每次同步最多执行一批配额清理。

清理前匹配旧镜像的附件名称和大小，确认 GitHub 对应的正式发行备份带有 SHA-256 摘要。Gitee 旧附件只读取清单。清理调用附件级接口，保留 Gitee 发行页、Git 标签与 GitHub 正式附件。回读确认发行页和标签仍在、目标旧附件已清除后继续补传。接口失败或清单不一致时停止，并保留已处理的结果。

维护者也可以在确认清理边界后，把一次性清理和目标镜像同步放在同一任务中。下例清理早于 `v0.3.0` 的旧附件并补传 `v0.4.0`：

```bash
.venv/bin/python scripts/sync_release_to_gitee.py --tag v0.4.0 --prune-before v0.3.0
```

## 只读验收与失败补传

需要确认两端附件的实际字节一致时，可以单独执行完整 SHA-256 回验。此操作无需 Gitee 上传令牌。

```bash
.venv/bin/python scripts/sync_release_to_gitee.py --tag v0.3.3 --verify-only
```

只读模式不会创建发行、修改说明或补传附件。发现缺失、签名错误、哈希冲突时返回非零退出码，不声称镜像完整。

也可在 GitHub Actions 手动运行 `Sync Gitee Release`，填写已有版本的 `tag` 并勾选 `verify_only`。勾选后只执行只读回验，逐项下载并比较 SHA-256，同时核对发行说明。

网络恢复后，重新运行相同的同步命令即可补齐。遇到哈希冲突或重复附件，先核查 GitHub 原始发行、Gitee 下载内容及其他同步进程，再决定人工处理；同步器不会自行删除冲突文件。

## GitHub Actions 自动同步与重试

完整发布或同版本组件替换成功后，`Build Release` 向 `Sync Gitee Release` 传入版本标签与发行来源提交。默认任务同步该提交所发布的签名附件并核对清单。完整 SHA-256 回验由 `verify_only` 手动触发。工作流排队串行运行，每次最长 180 分钟。同步使用已有 Secret `SYNCRELEASETOGITEE` 和变量 `GITEE_OWNER`、`GITEE_REPO`。

在 Actions 的 `Sync Gitee Release` 查看镜像任务摘要和失败步骤。同步或回验失败时，可重跑镜像任务，或手动运行同一工作流并填写原版本标签。触发请求失败时，`Build Release` 摘要会提供镜像工作流入口。使用已有的 GitHub 发行附件重试即可。

维护者脚本也支持 `--release-dir` 与 `--notes-file` 指向已下载的对应正式附件及说明。输入会复制到独立临时快照后验签；附件目录须与指定标签的正式签名清单完全匹配。符号链接和超大附件会被拒绝。
