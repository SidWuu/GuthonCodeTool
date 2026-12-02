# 正式验证

## 制定计划与核验目标

从验收条件提取 `taskId`、`workspaceKey`、实际 `sourceMode`、源码摘要、系统和数据源、预期值及业务范围。用 `resolve-target` 按 `workspaceKey + systemId + dataSourceId` 确定唯一 `full` 目标，必要时加 `--target-id`。记录实际目标及 `targetDigest`。遇到系统或数据源路由缺项时，继续独立用例。

正式计划 Schema v1 仅支持 `sourceMode: api`，并要求使用配置中登记的 `full` 目标。DATABASE、SVN、临时连接或 `diagnosis-only` 目标可依项目规则提供快速查询证据，相应正式用例保留待验证状态。表白名单为可选的历史配置字段。

`query` 验证当前库状态。`platform-result` 需要与目标、源码摘要及业务键关联的实际生效版本、触发证据，以及验收条件要求的前后状态。持久化夹具和清理由原业务流程处理。缺失平台证据时记录 `VERSION_UNVERIFIED` 等实际状态。

## 调用和回读

从 Nexus runtime descriptor 取 `command` 数组和 `home`，从共享开发根或项目目录均可调用。下例中的 `<command…>` 保留数组参数边界，`<config>` 在统一配置中使用 `<home>/config/guthon.json` 的 `databaseTesting`，在旧 YAML 布局中使用已有的 `<home>/config/database-testing.yaml`。计划和结果放在任务私有目录。参考 [演示计划](../assets/database-test-plan.example.json) 和 [演示结果](../assets/database-test-results.example.json)。

```text
<command…> database-test-artifacts --home <home> -- resolve-target <config> --workspace <workspaceKey> --system-id <systemId> --data-source-id <dataSourceId>
<command…> database-test-artifacts --home <home> -- validate-plan <plan.json> --config <config>
```

校验随包示例结构时可省略 `--config`。真实计划带配置校验，记录输出的 `planDigest`。静态校验后，通过实际适配器核对环境、业务 schema 和访问范围。

- **内置目标**。使用 `run-readonly` 执行并生成结果和报告；平台用例按需传入 `--platform-evidence <evidence.json>`。需要清理的用例由原流程处理并记录证据，执行器只读且会拒绝标为需要清理的计划。
- **DBX 目标**。使用 `export-dbx-plan` 获得调用参数。调用身份查询并核对目标后，先执行前置条件，断言满足后继续对应检查。平台用例在实际版本和触发证据齐备时继续。核对每个调用的列、行、时间、状态和完整性，保存原始回执引用。用 `import-dbx-results` 导入规范化 capture，再运行 `evaluate`。Capture 以 [演示结果](../assets/database-test-results.example.json) 中的字段为基础，由计划提供 `taskId` 和 `workspaceKey`，其他字段取自本次证据和摘要。

```text
<command…> database-test-artifacts --home <home> -- run-readonly <plan.json> --config <config> --out-dir <new-private-run>
<command…> database-test-artifacts --home <home> -- export-dbx-plan <plan.json> --config <config> --out <handoff.json>
<command…> database-test-artifacts --home <home> -- import-dbx-results <plan.json> <capture.json> --config <config> --out <results.json>
<command…> database-test-artifacts --home <home> -- evaluate <plan.json> <results.json> --config <config> --report <database-test-report.md>
```

结果保留 `none/rows/cell/unknown` 完整性，完整性不足时用精确键或聚合重查。工具错误、前置条件不满足、目标不符和断言失败按各自证据处理。计划、源码、目标或实际平台版本变化时新建运行，保留旧证据。必需断言满足、平台用例证据齐备且必要清理已有记录后，才能报告整体验收通过。
