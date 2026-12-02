/**
 * SimCase 薄机制 · 套件入口（样本级并发池 + 汇总）。
 *
 * 单 trial 的协议、污染检测、Oracle、分类记账与证据落盘已提取到 ./run-library；
 * 本文件保留旧 import 面并只负责 case×trials 展开、并发调度与套件汇总。
 */
import { existsSync, mkdirSync } from 'node:fs';
import path from 'node:path';
import { runBatch, type BatchReport } from '../business-e2e/batch';
import {
  SIM_DEFAULT_CONCURRENCY, expandSimTrials, validateSimCase,
  type SimCase, type SimItem, type SimTerminal,
} from './case';
import { accountSimCalls, emptySimAccounting, missingSimKinds, type SimAccounting, type SimCallKind, type SimCallRecord } from './accounting';
import { normalizeForMatch } from './contamination';
import { findCaseLeaks, type SimModel } from './simulator';
import { emptySkillTelemetry } from './skill-telemetry';
import { resolveOracle, type SimOracle } from './oracle';
import {
  ensureTrialPaths, runSimTrial, simTrialPaths, writeSimTrialEvidence,
  type SimTrialDeps, type SimTrialResult,
} from './run-library';

export * from './run-library';

// ─────────────────────────────────────────────────────────────────────────────
// 样本级并发池（缺省 5）+ 每 trial 目录隔离断言
// ─────────────────────────────────────────────────────────────────────────────

export interface SimIsolationReport {
  readonly concurrency: number;
  readonly trials: number;
  readonly uniqueSessionDirs: boolean;
  readonly uniqueStateDbPaths: boolean;
  readonly uniqueEvidenceDirs: boolean;
  readonly dirsCreated: boolean;
  /** 共享（重复）的路径；空数组 = 隔离成立。 */
  readonly shared: readonly string[];
}

/** 并发 ≥2 时目录必须互不共享：任何重复路径都是基建缺陷（fail-closed）。 */
export function assertTrialIsolation(trials: readonly SimTrialResult[], concurrency: number): SimIsolationReport {
  const duplicates = (paths: readonly string[]): string[] => {
    const seen = new Set<string>();
    const dup = new Set<string>();
    for (const item of paths) {
      if (seen.has(item)) dup.add(item);
      seen.add(item);
    }
    return [...dup];
  };
  const sessionDirs = trials.map((t) => t.paths.sessionDir);
  const stateDbs = trials.map((t) => t.paths.stateDbPath);
  const evidenceDirs = trials.map((t) => t.paths.evidenceDir);
  const shared = [
    ...duplicates(sessionDirs),
    ...duplicates(stateDbs),
    ...duplicates(evidenceDirs),
  ];
  const report: SimIsolationReport = {
    concurrency,
    trials: trials.length,
    uniqueSessionDirs: duplicates(sessionDirs).length === 0,
    uniqueStateDbPaths: duplicates(stateDbs).length === 0,
    uniqueEvidenceDirs: duplicates(evidenceDirs).length === 0,
    dirsCreated: trials.every((t) => existsSync(t.paths.sessionDir) && existsSync(t.paths.evidenceDir)),
    shared,
  };
  if (shared.length > 0) throw new Error(`trial 目录共享（并发 ${concurrency}）：${shared.join(', ')}`);
  return report;
}

export interface SimSuiteInput {
  readonly cases: readonly SimCase[];
  readonly outRoot: string;
  /** 样本级并发池并发度（缺省 5；上限由 batch.ts 硬上限登记熔断）。 */
  readonly concurrency?: number;
  readonly createSystem: SimTrialDeps['createSystem'];
  readonly simulator: SimModel;
  readonly judge?: SimModel;
  readonly now?: () => number;
  /** 协议修复重问上限（缺省 2；仅为反向绊线提供关闭开关）。 */
  readonly maxProtocolRepairs?: number;
  /** 套件局部 Oracle 注册（追加在内建注册表之上）。 */
  readonly oracles?: readonly SimOracle[];
}

export interface SimSuiteSummary {
  readonly n: number;
  readonly passed: number;
  readonly errored: number;
  /** 协议终态单列：模拟用户修复重问后仍无法给出合法动作。 */
  readonly protocolErrors: number;
  /** 有效样本数 = n − protocolErrors（报告必须显式标注该口径）。 */
  readonly effectiveSamples: number;
  readonly byTerminal: Readonly<Record<SimTerminal, number>>;
  readonly accounting: SimAccounting;
  /**
   * 记账覆盖检查（issue #72 把零调用的 `missingSimKinds` 接到这里）：必需类别
   * （缺省 simulator + main；判官只在模型 Oracle 时才产生，不计入必需）一次都没记到的名字。
   *
   * **只报不缺**：系统面不暴露逐次调用时 `main` 就是 0（`systemAccountingAvailable=false`
   * 的诚实标注），此时把它当错误抛出去等于把「用量不可得」升级成事故。覆盖缺口是**读数**，
   * 由读报告的人决定要不要重跑；判定仍只由 `./oracle` 做。
   */
  readonly missingKinds: readonly SimCallKind[];
  readonly isolation: SimIsolationReport;
}

export interface SimSuiteResult {
  readonly trials: readonly SimTrialResult[];
  readonly summary: SimSuiteSummary;
  readonly batch: BatchReport;
}

/** 先验：全部用例形状有效、oracle 可解析、无真值泄漏——任一失败即拒绝跑批（不烧样本）。 */
function preflight(cases: readonly SimCase[], extraOracles: readonly SimOracle[]): Map<string, SimOracle> {
  const byId = new Map<string, SimOracle>();
  const problems: string[] = [];
  for (const caseDef of cases) {
    const validation = validateSimCase(caseDef);
    if (!validation.ok) {
      problems.push(`[${caseDef.id}] ${validation.errors.join('; ')}`);
      continue;
    }
    let oracle: SimOracle;
    try {
      oracle = resolveOracle(caseDef.oracleId, extraOracles);
    } catch (error) {
      problems.push(`[${caseDef.id}] ${error instanceof Error ? error.message : String(error)}`);
      continue;
    }
    const leaks = findCaseLeaks(caseDef, oracle.truthPatterns, normalizeForMatch);
    if (leaks.length > 0) problems.push(`[${caseDef.id}] 真值出现在模拟用户可见字段：${leaks.join(', ')}`);
    byId.set(caseDef.id, oracle);
  }
  if (problems.length > 0) throw new Error(`SimCase 预检失败（未跑任何样本）：\n${problems.join('\n')}`);
  return byId;
}

/** 跑一套 SimCase：case × trials 展开，样本级并发池，逐 trial 独立目录与证据。 */
export async function runSimSuite(input: SimSuiteInput): Promise<SimSuiteResult> {
  const oraclesById = preflight(input.cases, input.oracles ?? []);
  const items = expandSimTrials(input.cases);
  const caseById = new Map(input.cases.map((caseDef) => [caseDef.id, caseDef]));
  const concurrency = input.concurrency ?? SIM_DEFAULT_CONCURRENCY;

  const batch = await runBatch<SimItem>(
    items,
    async (item) => {
      const caseDef = caseById.get(item.caseId);
      const oracle = oraclesById.get(item.caseId);
      if (caseDef === undefined || oracle === undefined) throw new Error(`未知用例：${item.caseId}`);
      const result = await runSimTrial(caseDef, item.trial, {
        outRoot: input.outRoot,
        createSystem: input.createSystem,
        simulator: input.simulator,
        oracle,
        ...(input.judge === undefined ? {} : { judge: input.judge }),
        ...(input.now === undefined ? {} : { now: input.now }),
        ...(input.maxProtocolRepairs === undefined ? {} : { maxProtocolRepairs: input.maxProtocolRepairs }),
      });
      writeSimTrialEvidence(result);
      return result;
    },
    { concurrency },
  );

  const trials: SimTrialResult[] = [];
  batch.outcomes.forEach((outcome, index) => {
    if (outcome.ok) {
      trials.push(outcome.output as SimTrialResult);
      return;
    }
    // 执行抛错：保留全样本（不筛绿），terminal null + error，绝不冒充任何终态。
    const item = items[index];
    if (item === undefined) return;
    const paths = simTrialPaths(input.outRoot, item.caseId, item.trial);
    ensureTrialPaths(paths);
    const errored: SimTrialResult = {
      caseId: item.caseId,
      trial: item.trial,
      terminal: null,
      pass: false,
      exhaustedBy: null,
      messages: [],
      replies: [],
      executions: [],
      contamination: null,
      injection: null,
      oracle: null,
      calls: [],
      accounting: emptySimAccounting(),
      systemAccountingAvailable: false,
      skills: emptySkillTelemetry(),
      paths,
      error: outcome.error ?? 'trial 未产出结果',
    };
    writeSimTrialEvidence(errored);
    trials.push(errored);
  });

  const byTerminal: Record<SimTerminal, number> = {
    satisfied: 0, gave_up: 0, budget_exhausted: 0, contaminated: 0, protocol_error: 0,
  };
  for (const trial of trials) if (trial.terminal !== null) byTerminal[trial.terminal] += 1;
  const isolation = assertTrialIsolation(trials, concurrency);
  // 合计记账 = 跨 trial 重新编号后全量重算（不把各 trial 的聚合读数简单相加）。
  const merged: SimCallRecord[] = [];
  for (const trial of trials) {
    for (const record of trial.calls) merged.push({ ...record, seq: merged.length + 1 });
  }

  const protocolErrors = byTerminal.protocol_error;
  const accounting = accountSimCalls(merged);
  const summary: SimSuiteSummary = {
    n: trials.length,
    passed: trials.filter((trial) => trial.pass).length,
    errored: trials.filter((trial) => trial.terminal === null).length,
    protocolErrors,
    // 有效样本 = 总数 − protocol_error；协议失败不洗成 pass、也不计入其它终态。
    effectiveSamples: trials.length - protocolErrors,
    byTerminal,
    accounting,
    // 记账覆盖检查（reverse tripwire）：必需类别一次都没记到就在这里报出来。
    missingKinds: missingSimKinds(accounting),
    isolation,
  };
  return { trials, summary, batch };
}
