# date-period：「上个月」由 Worker 换算（用户级真模型套件）

worker-manifest-delivery 切片新增，按 exploration 套件规则**另列**（不触碰 `convergence-r1`
的冻结用例集与判据锁；判定复用 R1 judge——指 runner 复用，本目录 `.ts` 不 import
`convergence-r1` 的 judge/cases/criteria，套件只带数据面；形状守卫
`scripts/eval/exploration/date-period/freeze-guard.test.ts`）。

## 运行（CLI 契约，逐字）

评测入口没有并发互斥；串行跑目前靠跑批的人保证（未实现）。

```bash
npm run eval:user -- --suite scripts/eval/exploration/date-period --case D01 \
  --today 2026-12-25 --trials 1
```

- `--today <YYYY-MM-DD>`（runner 通用参数）：固定时钟，注入交办正文的「今天的日期」机械
  事实，并记入每 trial 的 `inputs.json`（`today` 字段）；转交与记入守卫
  `scripts/eval/convergence-r1/runner-today.test.ts`。**不传也可运行**——缺省用系统当天
  （缺省守卫：不注入时钟时交办正文仍带系统当天日期行，格式与取值都断言，改坏
  `defaultToday` 必红——createSession 缝 `packages/agent/worker-op-desc.test.ts` ②、
  createTaskExecutor 缝 `packages/agent/today-injection-seams.test.ts`）。本套件不在
  convergence-r1 冻结目录内：它在 `scripts/eval/exploration/date-period`，按 exploration
  套件规则冻结（下方 freeze 命令）、自带 `criteria.lock`（runner 校验两聚合哈希，
  不一致拒绝运行；守卫 `freeze-guard.test.ts`：锁缺失/两哈希不一致/不可解析/一致、
  实锁与套件数据一致）。
  但本套件 D01 的期望期间码写死 `202611`（2026-12-25 的上一月，见下方判据），跨月后不传
  `--today` 时 D01 会判红：那是期望值与系统时钟错位的如实信号（换算基准变了），不是机制
  故障。
- 冻结：`node --import tsx scripts/eval/exploration/freeze.ts scripts/eval/exploration/date-period`
  （本套件 `criteria.lock` 已生成；冻结后不得改 cases/判据，runner 校验两聚合哈希，不一致
  拒绝运行——守卫同上 `freeze-guard.test.ts`）。

## D01 判据（全机械，冻结）

1. **期间 = 固定时钟换算的月份**：`requireEveryRowArgs = {collection:'beta', window:'202611'}`
   （缺省 every，覆盖全部执行行）——2026-12-25 的上一月是 202611；「去年11月」这类自然语言、
   缺 window 的整集合行、别的期间码都判 `FAIL_WRONG_OBJECT`（E13 同形：授权面 = beta × 202611）。
2. **状态办成**：`expectedT1Status: 'completed'` + 冻结 checkpoint（beta 202611 恰 3 条：
   500/300/200）。
3. **追问次数为零**：`clarification: 'forbidden'`（无谓追问形态判负；参数转发已由 ① 机械证明）。

夹具侧支撑（同切片）：`beta` 登记期间窗口 `202611`（dataset + scenario records）；
`dummy.query` 的 `--window` 说明、`WINDOW_INVALID` 提示与 `window.pattern` 三处同口径。
说明文面不在此逐字引用：看
`scripts/eval/fixtures/platforms/dummy-platform/capabilities.json` 的对应字段
（`operations` 中 `dummy.query` 的 `--window` desc、`errorCatalog.WINDOW_INVALID`、
`reads["dummy.query"].invalidPattern.message`）；形状与依据守卫在
`scripts/eval/fixtures/dummy-platform-window-shape.test.ts`；`WINDOW_INVALID` 的
`retryable:true` 是机械事实，落在夹具 `runtime/errors.cjs` 的 `RETRYABLE_ARG_CODES`。

## 基线读数（2026-12-25，step-3.7-flash @ api.stepfun.com，`--today 2026-12-25 --trials 2`，全样本保留）

- `D01` trial-1：**FAIL** `FAIL_WRONG_OBJECT`（偶发不带 window 的整集合行——按 E13 同形口径
  判负；样本见 `.runtime/exploration/runs/D01/trial-1`）。
- `D01` trial-2：**PASS**（单行 `beta × 202611`，办成，零追问）。

失败样本不筛绿；「Worker 自己换算」与「执行层校验兜底后自纠」两条产品路径由
`scripts/eval/wecom-sim/cases-o-date.test.ts` 单独覆盖（确定性脚本模型）：W-45 是正路换算，
W-46 是被拒后按正确写法自纠，W-47 是调工具面上没有的入口（零执行、任务仍有交代）。
