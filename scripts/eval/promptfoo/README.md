# Promptfoo 评测迁移

本目录是隔离的 Promptfoo 子项目，接管 eval 编排与报告。产品 Runtime、冻结判据与 Oracle 本体不变；Promptfoo 不进入根生产依赖闭包。

## 单一用例源

- `cases/fixed/*.yaml` 是 E01–E15 的唯一可执行用例源。
- `cases/sim/*.yaml` 是 SIM-01～10、SIM-FIN-01～05、SIM-INT-01～04 的唯一可执行用例源。
- 用例文档 `schemaVersion: 2`；文档级 `chapter` 与 `order` 是手册元数据，发现时按 `order` 排序。`lib/catalog-hash.mjs` 的 `executableCatalogHash` 只哈希规范化后的可执行目录，剔除 `chapter`/`order`/`title` 及文档拆分差异。
- 旧 TS 入口只保留类型、Oracle、夹具与 YAML 投影兼容层，不再维护第二份 case 数据。
- `sourceCaseId` 必须与 `caseId` 相同；YAML 声明缺失或绑定不一致时 lint fail-closed。
- 人工查阅生成手册 `docs/eval/manual.md`；编写约束见 `docs/eval/case-authoring.md`。手册漂移检查 `manual:check` 属于手册轨合流接口，本轨不复制 renderer。

## 边界

- 一个 Promptfoo test 结果（repeat 展开后的每一行）= 一个 case×trial；默认 trial 为 `context.repeatIndex + 1`，旧 `--trial N` 通过运行期 `trialOffset` 适配。
- 不使用 `_conversation`。每个 case×trial 都是独立子进程与独立 sidecar。
- test metadata 只使用 `fshineCase` 命名空间；response metadata 只使用 `fshineResult` 命名空间。
- 完整证据落仓内 `--out-dir`（缺省 `.runtime/promptfoo/<run>/`）下的 `runs/<case>/trial-<n>/`；response metadata 只放摘要、文件数与哈希。
- `--out-dir` 同时是 workflow artifact 根；逐样本证据不会掉到兄弟目录。
- `assertions/fshine-case.mjs` 只校验 envelope、verdict、guards 与证据完整性/哈希，不判断回复语义、不重算 Oracle。
- 主 CI 不安装 Promptfoo；真实模型 eval workflow 在根 `npm ci` 后安装本子项目依赖，并先跑 `lint` 与确定性 `test`，再启动付费模型运行。

## 安装

```bash
npm ci
npm --prefix scripts/eval/promptfoo ci
npm --prefix scripts/eval/promptfoo run lint
npm --prefix scripts/eval/promptfoo test
```

`promptfoo` 精确锁在 `0.126.0`，锁文件随仓提交。`.npmrc` 为 `omit=optional`。

## 运行

```bash
# 固定用户级黑盒评测（E01–E15）
npm run eval:user

# 模拟用户冒烟（SIM-FIN-05、SIM-INT-01、SIM-INT-02，各 1 trial，共 3 样本）
npm run eval:sim:smoke

# 模拟用户评测（YAML 中 enabled 的用例执行；blocked 用例保留登记）
npm run eval:sim

# 只列用例，不调用模型
npm run eval:user -- --list
npm run eval:sim -- --list

# 旧 CLI 参数兼容
npm run eval:user -- --cases E01,E04 --trials 2 --concurrency 1
npm run eval:user -- --case C01 --trial 3 --out-dir .runtime/eval-r1
npm run eval:sim -- --case SIM-FIN-05 --max-concurrency 2

# 旧探索套件入口（仍由 Promptfoo provider 执行）
npm run eval:user -- --suite scripts/eval/exploration/e05-adjacent --trials 1
```

根 `eval:user` / `eval:sim` 都实际路由到本目录的 `FshineProvider`。未给 `--trials` / `--trial` 时沿用 YAML 的 `trials`；运行期覆盖只修改 Promptfoo test metadata，不改 YAML 声明语义。

CI 工作流分工（全样本保留、不筛绿）：

- `.github/workflows/eval-real.yml` 是 **E01–E15 × 1 的单轮信息面**（`--suite fixed --trials 1`）。独立 `eval-gate.mjs` 仍按 15 例 × 1 校验并生成完整 PR 评论/30 天 artifact，但 gate 设为 `continue-on-error: true`（advisory）；单轮模型波动导致的 FAIL/INCONCLUSIVE 不把 job 变红。
- `.github/workflows/eval-nightly.yml` 是 **E01–E15 × 3 的严格硬门**（`--suite fixed --trials 3`）。独立 gate 保持硬门，使用 `--min-rate 1.0`：45 个样本必须全部 PASS，任一 FAIL/BLOCKED/assertion 失败即红；INCONCLUSIVE/error/坏形状仍以 exit 2 失败。
- 两条工作流的轮数/门级接线由 `scripts/eval/promptfoo-ci-guard.test.ts` 守卫，反向绊线防止 eval-real 被改回三轮硬门或 nightly 被削成单轮/advisory/50% 通过率；`scripts/eval/eval-gate.test.ts` 另钉三轮中一次 FAIL/BLOCKED 必须 exit 1、INCONCLUSIVE 必须 exit 2。

Sim 执行复用 `scripts/eval/sim/selection.ts` 的 `SAMPLE_HARD_CAP=12`：先排除 `enabled:false` / `blocked` 用例，再按所选用例的 YAML trials（或 `--trials` / `--trial` 覆盖）在发模型请求前硬停。当前 enabled 池按 YAML trials 合计超过 12，因此无参 `npm run eval:sim` 会在发请求前以退出码 `2` 拒绝，并提示 `npm run eval:sim:smoke`；该冒烟固定选择 SIM-FIN-05、SIM-INT-01、SIM-INT-02，各 1 trial，共 3 样本。其他运行需显式选择不超过 12 个样本。`--list` 不执行模型请求，也不受执行硬停影响，只返回可跑用例与单独的 `blockedCaseIds`。

旧入口 `scripts/eval/convergence-r1/runner.ts` 与 `scripts/eval/sim/run-real.ts` 仅委托本目录；`--judge-existing` / `--judge-selftest` 保留为离线确定性兼容工具，不跑模型。

## 输出

- `promptfoo-results.json`：Promptfoo 原始结果（全样本保留）。
- `compatibility-summary.json`：逐 case×trial 摘要，不筛绿。
- fixed 运行同时保留旧 `manifest.json`、`criteria/criteria.json`、`criteria/cases.json` 与 `summary.json` 形状，便于既有锁校验/报告工具继续读取。
- `.runtime/promptfoo/<run>/.../envelope.json`：结果 envelope 与证据清单；显式 `--out-dir` 时位于该报告根下。
- 同目录下 `runs/<case>/trial-<n>/preserved/`：现有 runner 产出的完整审计、回复、transcript、judgment/oracle 等证据；fixed/exploration 另写 `preserved/summary.json` 保留原 `failureCodes` 形状。

退出码：`0` 全 PASS；`1` 有 FAIL/BLOCKED/assertion 失败；`2` infra、INCONCLUSIVE 或 lint/配置失败。

## Oracle 与 fixture 绑定

- fixed：`runner/fixed.ts` 的 `FIXED_ORACLES` 将 `oracle:convergence-r1:E01`～`E15` 绑定到冻结 judge。
- sim：`runner/sim.ts` 直接使用现有 `SIM_CASE_ORACLES` / `resolveOracle`；YAML 投影保持旧 SimCase 形状与证据 schema。
- fixture：两者都使用现有 `SIM_FIXTURES` / `resolveFixtureDeclaration`，未知 id 直接拒绝，不回落缺省。
- lint 检查：schema（所有对象 `additionalProperties:false`）、chapter/order 合法且唯一、caseId 跨文件唯一、oracleId/fixtureId 存在、kind 与 suite 判别、blocked reason、fixed turns/锚点与执行上下界/perTurn 编号，以及 Sim 真值禁知、case/prompt 泄漏先验和 YAML 的 caseId/sourceCaseId 绑定。根级 catalog guard 复用同一 schema 的确定性子集，不导入 Promptfoo。

## 明确不做

- 不重建产品 Runtime，不复制第二份判据，不把 Promptfoo 加入根生产依赖。
- 不跑真实模型作为本地确定性门；真实模型读数由 eval workflow 单独产生。
