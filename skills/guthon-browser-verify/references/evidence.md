# 验收记录与判定

同一对话中的少量用例可直接按下表报告。需要批量汇总或反复核验时，将观察写成私有 JSON，并用 `node <skill-root>/scripts/evaluate.mjs < run.json` 计算状态。脚本只依据记录计算归属、断言和汇总结果。证据真实性、业务比较和脱敏由执行者核实。

| 记录位置 | 需要提供的信息 |
|---|---|
| 运行 | `runId`、项目（实际 `workspaceKey`、`sourceMode` 或独立目标）、环境、候选版本、必要的数据处置证据 |
| 用例 | `caseId`、是否必验、需求引用、现场身份、本次动作、版本、业务键或查询条件、各项预期与依据、实际值及证据引用 |
| 报告 | 行为观察、本次提交结论、差异或未完成条件，以及对应证据。失败现场先保留必要记录再刷新或继续诊断。 |

## 脚本输入

每个用例保留全部已声明的检查，包括未运行项。下例是合成数据。项目、环境、候选和需求引用可和其他记录一起保存在同一文件中。脚本读取下例所示字段，额外字段供人工追溯。

```json
{
    "runId": "synthetic-1",
    "disposition": {"status": "not-required"},
    "cases": [{
        "caseId": "R1",
        "required": true,
        "target": {"status": "verified", "ref": "target-observation"},
        "version": {"status": "unknown"},
        "trigger": {"status": "verified", "ref": "query-B-and-render"},
        "checks": [{
            "checkId": "displayed-amount",
            "expected": "25.50",
            "expectedRef": "independent-fixture",
            "result": {"status": "match", "actual": "25.50", "ref": "rendered-B-row"}
        }]
    }]
}
```

- `target`、`version` 和 `trigger` 使用 `verified`、`mismatch` 或 `unknown`。已验证或明确不匹配时写对应本次证据的 `ref`。缺项可省略或写为 `unknown`。缺证据的声明按待核验处理。
- `checks` 的每条记录带唯一 `checkId`。结果使用 `match`、`mismatch` 或 `unknown`。匹配与不匹配均需要 `expected`、`expectedRef`、`result.actual` 和 `result.ref`。业务上的空值可用 JSON `null` 表示。尚无依据或未观察到结果时保留该项并省略缺失信息。精度、集合、时限或权限断言先由对应业务断言执行，再记录结果。
- `disposition` 使用 `not-required`、`verified` 或 `unknown`。约定的数据处置完成时，以 `verified` 加相关回读 `ref` 表示。存在处置要求而尚未完成时使用 `unknown`。
- 脚本输出运行级 `acceptance` 和每个用例的 `behavior`、`acceptance`、`issues`。状态分别使用 `MATCH / MISMATCH / INSUFFICIENT` 与 `PASS / FAIL / PENDING`。若有一条证据齐全的断言不符，保留该差异及其余缺项。没有必验项的运行待核验。脚本退出码 `0` 表示成功计算，`2` 表示输入记录无效；业务通过由输出状态表达。

## 关联只读数据库证据

仅在落库、回写、独立汇总等需求需要时，使用已核实的开发／测试环境及同一业务键调用数据库 Skill。留意角色可见范围、租户、单位和数据截断。已有原生页面回读足以证明要求时，可以独立报告。

API 源码工作区的正式 `platform-result` 使用实际 `caseId`、`targetId`、`sourceDigest`、`versionEvidenceRef`、`triggerEvidenceRef` 和 `correlationId`。只有可回溯的真实版本与触发记录才支持 `status=VERIFIED`。数据库值正确但缺平台触发证据时可报告已得数据，平台用例保留待核验。DATABASE／SVN 使用真实 provider 和适用的只读能力。当前数据库工具的计划范围、只读查询及数据处置职责以该版本契约为准。
