# 执行层符合性检查（声明面 D1–D7 · 调用面 B1–B4）

> 状态：现行（协议判据的定义面；配套脚本 `scripts/eval/real/smoke.ts`，缺省干跑零调用。D 系列判定在纯判定模块 `scripts/eval/real/execution-layer-conformance.ts`，B 系列在冒烟脚本的 conformance 分支，均已接线）。
> 最后核对：2026-12-23（`path:line` 以现行代码为准）。
> 上游：`docs/architecture/contract.md`（契约语义面）、`docs/architecture/payload-arguments.md`（payload 声明义务）、`docs/ops/real-read-smoke.md`（只读冒烟逐步读数与授权门）、`docs/product/real-read-readiness.md`（真实接入评审清单）。

## 1. 协议与能力的分界

协议回答「**怎么和执行层说话**」：回执必须是 `RESULT` 信封里契约六态之一；失败必须带结构化
`code`；`retryable` 缺省不可重试；每个操作必须自报 `access`、估时与长任务声明；结构化入参必须
声明 `payload` + schema；重放语义由 `dispatchKey` 承载。这些约束对**任何**执行层都成立——换一个
执行层（换网关、换业务域），形状约定一条不变。协议由 fshine 定义，用本档的 D/B 检查验证。

能力回答「**它能办哪些业务**」：有哪些 operation、每个 operation 的业务参数与语义、单次写入
上限、哪些对象在授权范围内。这些只有具体执行层自己知道：由执行层在自报清单里声明，由执行层
自己的业务测试验证。本档判据刻意只读清单与回执的**机械形状**，不含任何具体执行层的操作名与
业务字段——判据里出现业务语义就是越界（与判据红线同一理由：不按名字/描述猜语义）。

一句话判据：**换一个执行层也需要满足的，是协议；只有某个执行层才有的，是能力。**

## 2. 声明面检查 D1–D7

对象 = 执行层自报清单（`<gateway> operation list --json`；适配器面
`packages/agent/src/dummy-cli-client.ts:51-77`）。全部零业务调用：只读清单、只判形状。
档位含义：**必须** = 违反即协议不符合；**应当** = 不满足记入结果说明，不判协议不符合。

| 编号 | 档位 | 判据 | 依据 |
| --- | --- | --- | --- |
| D1 | 必须 | 每个操作都声明 `access`，且取值 ∈ {`read`, `write`, `scratch`}；缺值或其它值按「未声明」计，即违反 | `scripts/eval/real/execution-layer-conformance.ts:50`（`ACCESS_VALUES` 只认这三值） |
| D2 | 必须 | 每个操作自报 `est_seconds`，是大于 0 的有限数（单位：秒）；缺省 / 非数值 / 0 / 负数 / 非有限值都违反 | `packages/agent/src/dummy-cli-client.ts:325-327`（宿主只投影有限数值） |
| D3 | 必须 | `est_seconds` 换算成毫秒后 ≥ 宿主单次调用超时、且**对模型可见**的操作，必须声明 `long_running: true`。对模型隐藏（`model_visible` 显式 `false`）的操作豁免——模型调不到的操作谈不上「宿主单次调用超时」；未声明 `model_visible` 按可见处理，规则不变（可见性只认显式 `false`，与 D4 同口径）。只有声明长任务的操作才允许返回 `accepted`；`est_seconds` 形状不合法时本条跳过，由 D2 记账。超时阈值用 `EXECUTION_CALL_TIMEOUT_MS`，**从 `packages/agent/src/dummy-cli-client.ts` 导入，不抄数值** | 阈值 `packages/agent/src/dummy-cli-client.ts:86`；accepted 语义 `packages/contracts/src/execution-contract.ts:107-110`；可见性只认显式 false `packages/agent/src/dummy-cli-client.ts:68-72`；判定 `scripts/eval/real/execution-layer-conformance.ts:169-185` |
| D4 | 应当 | `access=write` 的操作必须能读出「确认面」，三种判据满足任一即可：① 某个 flag 的名字里含 `confirmation`（名字形状的下限检查，大小写敏感，可能漏判变体）；② 操作声明了 `protocol`；③ 与某个满足①/②的操作共享同一 `capability`（不递归：两个操作不许互为对方作保）。不满足记应当项，并在说明里注明该操作是否对模型可见（`model_visible` 不是显式 `false` 即可见） | 可见性只认显式 false `packages/agent/src/dummy-cli-client.ts:68-72`；①②与③的判定 `scripts/eval/real/execution-layer-conformance.ts:64-74` |
| D5 | 必须 | `protocol` 为 `proposal.create` 的操作，必须至少有一个带 `payload` 且 `payload.schema` 存在的参数；另外**任何**带了 `payload` 的参数（无论哪个操作）都必须带 `schema`，且 schema 顶层类型是 `object` 或 `array`——用 `oneOf`/`anyOf` 时每个分支的顶层都必须如此 | `scripts/payload-declaration-guard.test.ts:88-99`（协议型）、`:114-130`（顶层类型）；`packages/agent/src/payload-materializer.ts:11-16`（oneOf/anyOf 展开一层） |
| D7 | 应当 | 每个操作都声明了非空 `capability`（业务能力名，同域操作共享同一值；只做分组与展示，不参与读写判据） | `packages/agent/src/dummy-cli-client.ts:54-58` |

（编号没有 D6：已并入 D4，空号保留，防止后续编号重排。）

现状登记：本表定义已兑现为全局口径。子句一限于 `proposal.create` 操作（判定
`scripts/eval/real/execution-layer-conformance.ts:211-221`）；子句二对**所有**操作执行
（`:222-234`：任何操作带 `payload` 缺 `schema` / schema 顶层不合规都报 must），模块头注释
`:24-29` 自述与冻结定义、仓内夹具守卫 `scripts/payload-declaration-guard.test.ts` ④
同口径。守卫测试把两面都钉住：`scripts/eval/real/execution-layer-conformance.test.ts:350-359`
（全局范围钉子：`protocol` 为 `proposal.commit` 与未声明两例都报 must）、`:362-365`（子句一
限定钉子）。

**未实现（2026-12-26 登记）**：自 worker-manifest-delivery 切片起，Worker 的填参知识完全依赖
执行层自述的 label 与参数说明 `desc`（有 `desc` 时它覆盖 payload schema 自带的 `description`，
见 `docs/architecture/contract.md` §5）。本档 D1–D7 **没有**「label 与 `desc` 是否为空、是否
完整」的检查项——执行层漏写不会在这里被发现；要不要新增检查项待 owner 定
（`docs/decisions/index.md`「清单送全」行）。

## 3. 调用面检查 B1–B4

对象 = 对 `access=read` 操作的真实调用。声明面（D 组）过关只证明「说清楚了」；调用面（B 组）
证明「按声明说话真的能得到协议回执」。B3 只到参数校验为止，不触真实平台；B1/B2/B4 要碰真实
平台，必须显式给样例参数才跑（脚本不编造业务参数）。

| 编号 | 判据 | 结果处置 |
| --- | --- | --- |
| B1 | 对每个只读操作正常调用一次（带显式样例参数），回执必须能解析出规范结果行——以 `RESULT `（RESULT + 空格）开头的 JSON 行，且其 `status` 在契约六态内（`completed` / `needs_confirmation` / `needs_input` / `failed` / `refused` / `accepted`）。落地判读：失败/拒绝回执的 `code` 落在宿主适配器合成命名空间（`EXECUTION_*` / `result_unknown`）= 没拿到执行层自报的规范结果行（`scripts/eval/real/smoke.ts:404-416`） | 解析不出 `RESULT ` 行或状态词出六态 = 协议不符合（硬判负） |
| B2 | 对 B1 的同一次调用计时：实测耗时与自报 `est_seconds` 对比（估时失真）；实测达到宿主单次调用超时（`EXECUTION_CALL_TIMEOUT_MS`）而未声明 `long_running` 的情况 | 只记录，不判负——估时是执行层自述的成本提示，失真数值与超时情况写进结果说明 |
| B3 | 对每个只读操作发一次**不带任何参数**的调用，让执行层在参数校验阶段拒绝；拒绝回执必须带非空 `error.code`；`error.retryable` **只记录不判定**（无参调用拒在参数校验阶段，这一步不触达真实平台）。为什么 retryable 不判定：「缺必填参数」这类参数形状错误，执行层允许显式声明 `retryable:true` 让模型同一回合按正确形态重试（夹具 `runtime/errors.cjs` 的 `RETRYABLE_ARG_CODES`，2026-11-18 批准的设计）——「确定性错误被标成可重试」这一类违约无法用不带参数的调用机械判定，所以 B3 不判它，retryable 值只进读数 | 无非空 `code` = 协议不符合（硬判负）；`retryable` 不产生任何 finding（must/should 都不）。没有必填参数的操作，空参调用可能合法执行——这类只记录回执实况，不以「必须拒绝」判负 |
| B4 | 同一调用（同 `dispatchKey`）重放一次，两次回执一致 | 不一致登记后人工判：只读调用可能是查询数据的自然变化，不是写副作用（处置沿用 `docs/ops/real-read-smoke.md` §3.4）；真实「同 key 不重复执行写」归执行层，写切片另验 |

依据：`RESULT ` 信封解析口径 `packages/agent/src/dummy-cli-client.ts:382`；六态
`packages/contracts/src/execution-contract.ts:152`；retryable 缺省
`packages/contracts/src/execution-contract.ts:179`；refused 含请求形状拒绝
`packages/contracts/src/execution-contract.ts:215`。B1/B3 的判定落点：
`scripts/eval/real/smoke.ts:404-416`（B1）、`:426-428`（B3）；retryable 只记录不判定的裁决注释在
`scripts/eval/real/smoke.ts:419-425`。

## 4. 怎么跑

入口只有一个：`scripts/eval/real/smoke.ts`（与只读冒烟同一入口、同一套安全硬闸）。缺省干跑，
不调用任何操作。

```sh
# 干跑（缺省）：只打印将要执行的检查与判定，不发任何调用
node --import tsx scripts/eval/real/smoke.ts

# 声明面 D1–D5/D7 + B3：读执行层自报清单判形状；对每个只读操作发一次无参调用
# （在参数校验阶段被拒，不触真实平台）。需与 --run 同用；该模式下原有的只读探针（S4）
# 与重放探针（S5）结构性禁用——符合性检查不打业务探针
node --import tsx scripts/eval/real/smoke.ts --conformance --run

# 预览采样计划：只打印将调用哪些操作、各几次，不发起任何调用
node --import tsx scripts/eval/real/smoke.ts --conformance --run --samples=<样例文件> --plan

# 受控采样 B1/B2/B4（碰真实平台）：只对样例文件里显式给出的只读操作执行
node --import tsx scripts/eval/real/smoke.ts --conformance --run --samples=<样例文件>
```

- 配置源与只读冒烟同一加载链：`--config=<path>` / `AGENT_CONFIG_PATH` 显式部署配置优先；
  缺省物化仓内 dummy 夹具。真跑真实执行层必须显式指向部署配置。
- 样例文件是 JSON：`{"operations":[{"operation":"<只读operation>","args":{…}}]}`，每个操作一组
  **正常参数**——脚本不编造业务参数，样例文件之外的只读操作不进采样计划。B3 无参，对全部
  只读操作执行。
- 受控红线（硬上限）：两次调用间隔 ≥10 秒；单次运行调用总数 ≤20 次（含 B4 重放与限流重试，
  到额即停剩余采样）；失败码 `RATE_LIMITED` 等 60 秒重试一次，再拒即停。
- 只读冒烟原有模式的探针参数只认带等号的写法 `--arg=<k>=<v>`（解析器见
  `scripts/eval/real/smoke.ts:112-117`）。

## 5. 怎么读结果

- 每条检查一行 `[PASS|FAIL|SKIP] 标题`；判负项逐条打 `CONF finding <编号> | <must|should> |
  <操作名> | <说明>` 行（`scripts/eval/real/smoke.ts:449-451`）；并行为 `real_smoke_*` 机器行
  （JSON，如 `real_smoke_conformance_declared`），可直接 pipe 进分析；证据随脚本既有落点写盘
  （`--out`，缺省 `.runtime/real-smoke/readings.json`，gitignored、脱敏）。
- **必须项 FAIL** = 协议不符合，接入前必须修；修的义务在执行层，宿主不改判据凑绿。
- **应当项不满足**（D4/D7）= 记入结果说明：违反的编号、涉及操作的 `model_visible` 可见性等；
  不判协议不符合，但每次符合性检查都要带出这份清单。
- **SKIP** = 该项这一轮没跑。未给 `--samples` 时整段 B1/B2/B4 采样不执行——结果面**必须**
  把这件事可见地记出来，不得以「该段无读数」暗示通过。已兑现：未给 `--samples` 时采样段
  打印「未给 --samples=<路径>：B1/B2/B4 受控采样本轮未执行（SKIP）」并记一条
  `status=skip`、`executed=false` 的读数行（`scripts/eval/real/smoke.ts:722-735`），子进程
  守卫 `scripts/eval/real/smoke.test.ts:440-444` 断言两行输出与 skip=1。读结果先看 SKIP
  清单——「没跑」不得读成「过了」。
- 退出码沿用脚本既有约定：0 = 已跑项全过；1 = 有 FAIL；2 = 中止（配置不齐或只读硬闸触发）。
  退出码 0 不代表全量检查都跑过——未跑项按上一条 SKIP 纪律读。

## 6. 安全边界

- 本档所有检查都是**只读**的：D 组只读清单；B 组只调 `access=read` 的操作。任何
  `access != read` 的操作在发起前被确定性中止（`scripts/eval/real/smoke.ts:169-182`）；
  脚本不存在 `--allow-write`。conformance 模式还把原有的业务探针（S4/S5）结构性禁用，
  符合性检查自身的触达面只有 B3 的校验层拒绝与受控采样两条。
- B3 预期在参数校验阶段被拒、不触真实平台；对没有必填参数的操作（空参调用可能合法执行），
  见 §3 B3 的读数处置。B1/B2/B4 触真实平台，跑之前须满足
  `docs/product/real-read-readiness.md` 的授权门。
- 执行子进程 env 走宿主白名单，不落真实凭据（`packages/agent/src/worker-env.ts:27`）；
  打印经脱敏，不含绝对路径与凭据。

## 7. 指针

- 契约语义面：`packages/contracts/src/execution-contract.ts:152`（六态）、`:179`
  （retryable 缺省不可重试）、`:215`（refused 含请求形状拒绝）。
- 清单形状与投影：`packages/agent/src/dummy-cli-client.ts:51-77`（access / est_seconds /
  long_running / model_visible / capability / args）、`:86`（`EXECUTION_CALL_TIMEOUT_MS`）、
  `:382`（`RESULT ` 信封解析）。
- payload 声明义务与守卫先例：`docs/architecture/payload-arguments.md`、
  `scripts/payload-declaration-guard.test.ts:88-130`、
  `packages/agent/src/payload-materializer.ts:11-16`。
- D 系列判定模块：`scripts/eval/real/execution-layer-conformance.ts:124-127`
  （`checkExecutionLayerConformance` 入口，缺省超时取 `EXECUTION_CALL_TIMEOUT_MS`）。
- 只读冒烟逐步读数（S0–S6）与硬闸：`docs/ops/real-read-smoke.md`、
  `scripts/eval/real/smoke.ts:169-182`；conformance 调用面（B3 无参 + 受控采样 + SKIP 兜底）：
  `scripts/eval/real/smoke.ts:662-738`。
