# 快速查询

## 1. 固定工作区和目标

读取 Nexus 生成的 `<toolHome>/var/nexus/tool-runtime.json`。沿用本会话已核验的工作区；需要解析时，通过 `workspaceResolveCommand` 使用用户明确给出的精确 key、登记名或项目路径。共享开发根无法确定项目时，使用解析结果的候选继续选择。描述文件缺失时先核对 Nexus 的数据目录。

用 `databaseTargetResolveCommand` 附带 `--workspace <workspaceKey>`。项目已由目录确认的场合也可传 `--path <项目根>`。显式指定环境时附带 `--environment dev` 或 `--environment test`，否则交由工作区默认值或唯一目标选择。后续探测、查结构和查询沿用同一 workspace，并传入解析得到的 `--target-id` 及环境。简短告知用户选中的环境和适配器。

- `BINDING_MISSING` 表示缺少匹配目标。已有可用、已获准的临时 DBX 连接时，可按下节核验后排查。需要固定默认路由时，使用 Nexus 的工作区「配置资料 → 配置数据库排查」。
- `BINDING_AMBIGUOUS` 表示目标有多个。按明确的用户选择继续。需要对比两个环境时分别取数，保留各自的时间和查询口径。
- `CONNECTOR_UNAVAILABLE` 表示已选目标没有可用连接器。身份依据不足时标记 `ENVIRONMENT_UNVERIFIED`。返回 `ENVIRONMENT_MISMATCH` 时停止该目标的业务查询。

## 2. 调用适配器

### 内置连接器

用户已指定适配器时按其选择；一般优先使用已绑定的内置连接。有 `connectionRef` 时，使用 descriptor 的 `databaseProbeCommand`、`databaseDescribeCommand`、`databaseQueryCommand`。查结构追加 `--table <表名>`。查询使用 JSON 标准输入，形如 `{"sql":"…","maxRows":100}`，业务值和 SQL 留在输入正文。

必要的范围与结构已明确时，可使用统一 CLI 的 `database-diagnose`，在同一个只读连接内依次探测身份、按需查结构和查询。下面的 `<command…>` 表示 descriptor 的 `command` 数组，按原参数边界调用。`--stdin` 指定 JSON 查询输入。

```text
<command…> database-diagnose --home <home> --workspace <workspaceKey> --target-id <targetId> --environment <dev|test> --stdin
```

### DBX

使用当前会话实际可用的 DBX。连接清单用于核对精确 `connection_id`、引擎及配置端点。用户指定的连接与目标绑定的连接不一致时，先解决目标歧义，保留原配置。对已映射的 `connectionId`，可以生成身份优先的交接。如下调用追加 `--table <表名>` 可生成查结构参数，追加 `--stdin` 并提供上述 JSON 可生成业务查询参数。

```text
<command…> database-dbx-handoff --home <home> --workspace <workspaceKey> --target-id <targetId> --environment <dev|test>
```

执行交接里的身份调用并核对 `expectedIdentity`，身份匹配后再执行查结构或业务查询。身份查询、`dbx_describe_table` 与 `dbx_execute_query` 都传精确 `connection_id` 和同一个已核验的 `database`，连接默认库为空或指向另一库时仍显式传入目标库，以身份查询回执确认实际落点。查结构传入适用的 `schema`。Oracle 校验实际服务名和业务 schema 的对象可见性，业务 SQL 显式限定业务 schema。通过隧道访问时，配置端点和服务器自报身份按各自证据核对。

缺少映射时，仅在现有证据能唯一确定获准的项目、环境、连接及 database/schema，且项目 provider 允许的情况下，使用临时 DBX 目标执行同样的身份核验。用当前工具参数指定目标，按引擎读取实际库与 schema 身份。DBX 清单和连接名称只作定位线索。临时查询无需改写默认映射。

## 3. 解释结果

优先用业务键或租户／机构条件限制范围，通过计数、聚合或少量明细回答问题。普通查询无需创建测试工件或打开有状态会话。

| 回执 | 处理 |
|---|---|
| 查询成功且完整，返回零行 | 记录当前条件未命中和实际范围 |
| 工具返回错误 | 记录错误及受影响的查询 |
| 行截断 | 优先使用聚合或缩到精确业务键，按实际回执解释行数限制 |
| 单元格截断 | 只对所需行列补查，回执能证明完整后再引用 |
| 完整性未知 | 记录尚缺的证据，避免据此判断全量或完成集合断言 |

向用户说明实际环境、适配器及查询范围。跨环境比较时采用相同业务口径，分别报告证据或尚未取得数据的一侧。
