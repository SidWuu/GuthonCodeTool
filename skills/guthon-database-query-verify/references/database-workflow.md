# 复用 GuthonCodeTool 项目连接

## 固定项目与目标

使用本轮已核验的精确 `workspaceKey`。从已明确的工具数据目录读取 `<toolHome>/var/nexus/tool-runtime.json`，沿用其中的 `command` 数组和 `home`。保持原参数边界，禁止拼接为 shell 文本。没有 Nexus 时也可用用户明确提供的工具命令和数据目录。不要从工具源码路径猜数据目录，或遍历多个工作区寻找配置。独立 DBX 排查见[直接使用 DBX](dbx.md)。

下例的 `<command…>` 是登记的命令数组。已知项目根时可用 `workspaceResolveCommand` 追加 `-- --path <项目根>`，已知登记名时追加 `-- --name <准确名称>`。共享开发根不代表具体项目。

```text
<command…> database-target-list --home <home> --workspace <workspaceKey>
<command…> database-target-resolve --home <home> --workspace <workspaceKey> -- --environment test --target-id <targetId>
```

已知目标时直接用 `database-target-resolve`，不需要每次都列清单。解析回执的 `target.connectionId` 代表 DBX 绑定，`target.connectionRef` 代表内置账号引用。两者可在同一目标上共存。只传用户已指定的筛选条件，无明确选择时用工作区默认或唯一非生产目标。指定生产库必须有明确授权并显式传 `--environment prod`。解析后固定工作区、目标 ID、环境、引擎、端点、库与 schema。多候选只呈现必要的区别。环境不符或身份缺失时停止。

## 执行一次排查

- **已绑定 DBX**。若当前会话有只读 DBX MCP，按[直接使用 DBX](dbx.md)核对绑定并执行。可用 `database-dbx-handoff` 取得查询参数。交接返回 `executed=false`，必须实际完成身份调用、核验和业务查询。旧版交接给出可写工具名时只取已验证的 SELECT 参数，使用只读工具。
- **无 DBX 或明确选内置连接**。有 `connectionRef` 就用 `database-diagnose`，一次只读连接依次验证身份、按需查结构和运行查询。无需安装 DBX 或源码 MCP。只核身份可用 `database-probe`。SQL 和业务值通过标准输入传递，避免出现在命令行。
- **仅绑定 DBX、会话未提供 DBX**。用户明确使用本机 DBX 且当前后端支持 `database-dbx-readonly` 时，可使用其 `--query`。没有本机 DBX 时按下节添加内置连接。不要把源码连接或平台凭据当成数据库排查账号。

```text
<command…> database-diagnose --home <home> --workspace <workspaceKey> -- --target-id <targetId> --environment <environment> --stdin
<command…> database-dbx-readonly --home <home> --workspace <workspaceKey> -- --target-id <targetId> --environment <environment> --query
```

解析回执含 `revision` 时，内置查询追加 `--expected-revision <revision>`，本机 DBX 查询在标准输入中增加 `expectedRevision`。遇到配置变化须先重新解析。不要将账号、密码、密钥或凭据文件写入 SQL、命令参数、任务计划或聊天内容。

标准输入示例为 `{"sql":"SELECT COUNT(*) AS total FROM DEMO_ORDER WHERE TENANT_ID = 7 AND ORDER_ID = 1001","maxRows":10}`。内置命令可追加 `--table <表名>`。只查结构时去掉 `--stdin`，不传 SQL。内置查询读取 `result.identityCheck` 与 `result.result`，DBX 直连核对 `identityVerified`、`executed` 和 `result`。错误、身份不符或截断均不能作为零行或通过证据。

## 首次连接

未登记且无可用 DBX 时，提示用户在 Nexus 的「当前项目 → … → 项目设置 → 数据库查询与验证」选择环境，输入连接地址、只读用户名和密码。地址示例为 `mysql://192.0.2.10:3306/basicdata` 或 `oracle://db.invalid:1521/pdb?schema=APP`。密码只在本地掩码框输入。保存后重新解析目标，无需再填目标标识。已有可用 DBX 时也可从「使用 DBX MCP 查询」直接查或核验后登记。给同一目标补另一种连接时，核对名称、端点、库名和 schema。内置目标可在 DBX 入口选“关联已保存的…”。已有唯一匹配的 DBX 只读目标时，内置向导会在用户名和密码步骤提示保留该绑定。技能只使用已获准的连接，不自行保存或修改默认目标。
