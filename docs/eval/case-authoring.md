# 用例编写指南（一页）

> 可执行目录只有 `scripts/eval/promptfoo/cases/` 下的章节 YAML。手册与报告是派生视图，不是第二份用例源。先写用户能看懂的场景，再选已有判据；不要为写用例另造一套 Runtime 或 Promptfoo 判定。

## 1. 选章节，先找可复用的 fixture / oracle

1. 看 [`manual.md`](manual.md) 的章节目录和同章样例，按业务场景选 `fixed`（逐句用户脚本）或 `sim`（模拟用户目标与对话）。
2. 在 `scripts/eval/sim/cases/fixtures.ts` 找已有 `fixtureId`，确认数据、窗口、故障和写入能力已覆盖；默认 `dummy-platform:default` 不需要外部平台。
3. 找语义相同的 `oracleId`：fixed 看 `scripts/eval/promptfoo/runner/fixed-oracles.ts`，sim 看 `scripts/eval/sim/cases/*oracles.ts` 与 `scripts/eval/sim/oracle.ts`。**复用 oracle 不等于复刻 TS 测试**：YAML 只声明用户场景与既有判据绑定，不为已有 oracle 再写一份断言。
4. 只有在现有 fixture/oracle 确实无法表达时才新增；新增 oracle 是判据变更，先与 owner 对齐，不能靠报告渲染补语义。

## 2. 只写用户可见场景

- 每例必填 `caseId`、`title`、`sourceCaseId`、`fixtureId`、`oracleId`、`trials`、`blocked`；章节文件必有 `schemaVersion: 2`、`suite`、`chapter`、`order`。
- fixed 的 `definition.turns` 写用户会说的话；`expected`、`hardAnchors`、`weakNotes` 是判定输入，不是提示词。不要写内部协议、UUID、工具名或让用户背系统结构。
- sim 写 `goal`、`persona`、`initialMessage`、`behaviorRules`、`terminal`；`forbiddenKnowledge` 防止模拟用户泄露答案，`limits` 防止无限对话。
- Sim 兼容跑批目录由 fixture 的 `pool` 声明派生（`read` / `finance` / `write` / `interaction`），章节名与 caseId 不写进 TS；新增或改名章节无需改目录测试。
- 暂时不能跑就保留登记：`blocked.reason` 写清原因；`enabled: false` 的 sim 还要写 `blockedBy`。不要删失败样例来凑绿。
- 日历敏感用例必须用绝对日期（如 `2026-10-31`），不要写「上个月/上月底/本月/这个月/今天/昨天/明天/最近一个月」等日历相对词；`lint` 会检查 Sim 的全部用户可见字段（`title`、`goal`、`persona`、`knowledge`、`initialMessage`、`behaviorRules`、`terminal`）。确需评测口语指代时，必须在同一 case 的 `knowledge` 声明当前绝对日期和每个相对词的绝对映射（例：`当前日期是 2026-11-15；口语上个月指 2026-10/W202610`），否则 fail-closed。对话相对的「刚才/之前」不是日历词，不拒绝。
- 文本锚点只做格式/泄漏的下限检查；语义判定沿用 oracle，不用关键词正则判「成功/失败/拒绝/编造」。

## 3. 自检并生成手册

在仓根执行（纯手册渲染不需要 Promptfoo 参与，也不需要模型）：

```sh
npm --prefix scripts/eval/promptfoo run lint
node --import tsx scripts/eval/promptfoo/run.mjs manual
node --import tsx scripts/eval/promptfoo/run.mjs manual:check
```

`lint` 校验 schema、章节身份、fixture/oracle/sourceCaseId 绑定与 Sim 日历日期锚点；`manual` 重生成 `docs/eval/manual.md`；`manual:check` 无漂移退出 0，漂移退出 1。只提交生成的 `manual.md`，不手改它。

需要看某次运行的全样本报告时：

```sh
node --import tsx scripts/eval/promptfoo/run.mjs report .runtime/promptfoo/<run-dir>
```

报告写入该目录的 `report.md`，合并当前 YAML 标题/章节与 `compatibility-summary.json` 的原始 verdict、失败码、证据链接；保留所有 case×trial，不重判语义、不筛绿。

## 4. 新 oracle 与 fixed 冻结

- 复用 oracle：不新增 TS 测试，跑 lint/manual check 即可证明声明和绑定有效；`scripts/eval/sim/cases/cases.test.ts` 按 YAML 共享遍历目录、形状、夹具与真值契约，行为通过率仍由真实运行决定。
- 新 oracle：至少三类用例——**正控**（真实达标必须 PASS）、**负控**（真实错误必须 FAIL）、**反向绊线**（故意破坏 oracle 必须红）。另加一条模型走岔路用例：错协议/错参数/重复提交至少一种，断言用户有可执行下一步、任务不误判终态、执行层不反复被打、用户界面不露内部词。把失败形态、机械判据和误伤边界写清；没有负例不许加文本锚点。
- fixed 新增或改动可执行定义会影响 `criteria.lock` 的 `casesSha256`（`scripts/eval/promptfoo/runner/fixed.ts:44-53`）：先完成 canary 投影与 oracle 绑定，再按需运行 `node --import tsx scripts/eval/convergence-r1/freeze.ts`，确认锁变化只来自本次预期变更；旧批次的锁和结果不得回写。仅改标题/章节等手册元数据不需要 freeze。
