# Promptfoo 评测迁移基线

本目录是独立的 Promptfoo 子项目，只建立迁移接缝与三个 canary：`E01`、`E04`、`SIM-FIN-05`。它不迁移其它套件，不改产品 Runtime，也不改仓根 `package.json`。

## 边界

- YAML（`cases/fixed.yaml`、`cases/sim.yaml`）是用例目录与执行参数的唯一来源；`sourceCaseId` 只绑定现有 canary，供 lint 漂移检查。
- fixed canary 仍由现有 `scripts/eval/convergence-r1/runner.ts` 执行；Sim canary 仍由现有 `scripts/eval/sim/run.ts`、模拟用户与 Oracle 执行。本轨不重写业务判据。
- 一个被评估的 Promptfoo test 结果（repeat 展开后的每一行）= 一个 case×trial；provider 固定使用 `context.repeatIndex + 1` 作为 trial。
- 不使用 `_conversation`。每个 case×trial 都是独立子进程与独立 sidecar。
- test metadata 只使用 `fshineCase` 命名空间；response metadata 只使用 `fshineResult` 命名空间。
- 完整证据落仓内 `.runtime/promptfoo/<run>/<case>/trial-<n>/`；response metadata 只放摘要、文件数与哈希。
- `assertions/fshine-case.mjs` 只校验 envelope、verdict、guards 与证据完整性/哈希，不判断回复语义、不重算 Oracle。

## 安装

```bash
cd scripts/eval/promptfoo
npm ci
npm run lint
npm test
```

`promptfoo` 精确锁在 `0.126.0`，锁文件随仓提交。`.npmrc` 为 `omit=optional`。当前 Linux 环境实测 `import('promptfoo')` 成功，未缺 binding，因此没有显式加入 `@libsql/linux-x64-gnu`；只有其它 Linux 环境确实出现 binding 缺失时，才按 `@libsql/client` 的版本显式添加该包。

真正跑模型前，还需要在仓根安装既有产品依赖（不会改根 `package.json`）：

```bash
npm ci
```

模型凭据由仓根 `.env` 提供；provider 启动子进程时使用 `--env-file-if-exists` 读取它。

## 运行

```bash
# 只列用例，不调用模型
npm run eval -- --list

# 三个 canary
npm run eval --

# 只跑 fixed
npm run eval -- --suite fixed

# 只跑一个 Sim canary（YAML 中为 3 trials）
npm run eval -- --suite sim --case SIM-FIN-05
```

输出：

- `promptfoo-results.json`：Promptfoo 原始结果（全样本保留）。
- `compatibility-summary.json`：逐 case×trial 摘要，不筛绿。
- `.runtime/promptfoo/<run>/.../envelope.json`：结果 envelope 与证据清单。
- 同目录下 `legacy/`：现有 runner 产出的完整审计、回复、transcript、judgment/oracle 等证据。

退出码：`0` 全 PASS；`1` 有 FAIL/BLOCKED；`2` infra、INCONCLUSIVE 或 lint/配置失败。

## Oracle 与 fixture 绑定

- fixed：`runner/fixed.ts` 的 `FIXED_ORACLES` 将 `oracle:convergence-r1:E01/E04` 绑定到现有 convergence canary 与冻结 judge。
- sim：`runner/sim.ts` 直接使用现有 `SIM_CASE_ORACLES` / `resolveOracle`；`SIM-FIN-05` 绑定 `oracle:finance-ar-missing-data`。
- fixture：两者都使用现有 `SIM_FIXTURES` / `resolveFixtureDeclaration`，未知 id 直接拒绝，不回落缺省。
- lint 检查：schema（所有对象 `additionalProperties:false`）、caseId 跨文件唯一、oracleId/fixtureId 存在、kind 与 suite 判别、blocked reason，以及 Sim YAML 与现有 canary 的漂移。

## 尚不包含

本冻结点只提供迁移骨架与 canary 加载，不包含其它 E/SIM/wecom-sim 套件迁移、真实模型跑批结论、CI 接入或产品 Runtime 改动。
