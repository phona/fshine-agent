#!/usr/bin/env node
import { existsSync, mkdirSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import FshineProvider from './provider/fshine-provider.mjs';
import fshineCaseAssertion from './assertions/fshine-case.mjs';
import { lintCaseCatalog, loadCaseCatalog } from './lib/lint-cases.mjs';
import { REPO_ROOT, caseTrialDir, isInsideRoot, readJson, repoRelative } from './lib/paths.mjs';
import { simCaseFromYaml } from './runner/sim-cases.ts';
import { assertSampleCap, SAMPLE_HARD_CAP } from '../sim/selection.ts';
import { buildCompatibilitySummary } from './reports/compatibility-summary.ts';
import { assertManualUpToDate, MANUAL_PATH, renderManual } from './reports/manual.ts';
import { renderRunReport } from './reports/run-report.ts';

function positiveInteger(value, label, max = Number.MAX_SAFE_INTEGER) {
  const parsed = Number(value);
  if (!Number.isSafeInteger(parsed) || parsed < 1 || parsed > max) {
    throw new Error(`${label} 必须是 1–${max} 的整数`);
  }
  return parsed;
}

function normalizeCaseToken(value) {
  const token = value.trim().toUpperCase();
  const match = /^([CE])(\d{1,2})$/.exec(token);
  return match === null ? token : `E${match[2].padStart(2, '0')}`;
}

export function parseArgs(argv) {
  const command = argv[0] !== undefined && !argv[0].startsWith('-') ? argv[0] : null;
  const rest = command === null ? argv : argv.slice(1);
  const args = {
    command,
    commandArgs: [],
    suite: 'all',
    caseIds: [],
    outDir: null,
    list: false,
    maxConcurrency: 1,
    trials: null,
    trial: null,
    judgeExisting: null,
    judgeSelftest: false,
    help: false,
  };
  for (let index = 0; index < rest.length; index += 1) {
    const flag = rest[index];
    const value = () => {
      const next = rest[++index];
      if (next === undefined || next.startsWith('--')) throw new Error(`${flag} 需要一个值`);
      return next;
    };
    if (!flag.startsWith('-')) args.commandArgs.push(flag);
    else if (flag === '--suite') args.suite = value();
    else if (flag === '--case' || flag === '--cases') args.caseIds.push(...value().split(',').map(normalizeCaseToken));
    else if (flag === '--out-dir' || flag === '--out') args.outDir = value();
    else if (flag === '--max-concurrency' || flag === '--concurrency') args.maxConcurrency = positiveInteger(value(), flag, 16);
    else if (flag === '--trials') args.trials = positiveInteger(value(), flag, 100);
    else if (flag === '--trial') args.trial = positiveInteger(value(), flag);
    else if (flag === '--judge-existing') args.judgeExisting = value();
    else if (flag === '--judge-selftest') args.judgeSelftest = true;
    else if (flag === '--with-llm-judge') continue;
    else if (flag === '--list') args.list = true;
    else if (flag === '--help' || flag === '-h') args.help = true;
    else throw new Error(`未知参数：${flag}`);
  }
  if (args.command !== null && !['manual', 'manual:check', 'report'].includes(args.command)) {
    throw new Error(`未知子命令：${args.command}`);
  }
  if (args.suite.trim() === '') throw new Error('--suite 不能为空');
  return args;
}

export function usage() {
  return [
    '子命令：manual（生成 docs/eval/manual.md）；manual:check（无漂移 exit 0，漂移 exit 1）；report <run-dir>（把 compatibility-summary.json 与当前 YAML 合并为 <run-dir>/report.md）。',
    '手册与报告渲染不加载 Promptfoo，也不调用模型或 oracle。',
    '用法：npm run eval -- [--suite fixed|sim|all|<exploration-dir>] [--case E01,E04|--cases E01,E04] [--trials N] [--trial N] [--out-dir <dir>|--out <dir>] [--concurrency 1–16|--max-concurrency 1–16] [--list]',
    'YAML 是 fixed/sim 的唯一用例目录；未给 --trials/--trial 时沿用 YAML trials，每个 case 由 Promptfoo options.repeat 展开为 case×trial。',
    '--suite <exploration-dir> 保留旧探索套件入口，仍由 Promptfoo provider 执行。',
  ].join('\n');
}

function isRunnableCase(entry) {
  return entry.blocked == null && (entry.kind !== 'sim' || entry.enabled !== false);
}

function assertExplicitCaseSelection(catalog, args) {
  const requested = [...new Set(args.caseIds.filter((caseId) => caseId !== 'ALL'))];
  if (requested.length === 0) return;
  const inSuite = (entry) => args.suite === 'all' || entry.kind === args.suite;
  const runnable = new Set(catalog.cases.filter(inSuite).filter(isRunnableCase).map((entry) => entry.caseId));
  const invalid = requested.filter((caseId) => !runnable.has(caseId));
  if (invalid.length === 0) return;
  const details = invalid.map((caseId) => {
    const entry = catalog.cases.find((candidate) => candidate.caseId === caseId);
    if (entry === undefined) return `${caseId}（未知 ID）`;
    if (!inSuite(entry)) return `${caseId}（不属于 --suite ${args.suite}）`;
    if (entry.enabled === false) return `${caseId}（disabled）`;
    return `${caseId}（blocked）`;
  });
  throw new Error(`显式用例选择失败：${details.join('、')}；请求的每个 ID 必须存在且可运行`);
}

export function selectCases(catalog, args) {
  assertExplicitCaseSelection(catalog, args);
  const requested = args.caseIds.length === 0 || args.caseIds.includes('ALL') ? null : new Set(args.caseIds);
  return catalog.cases
    .filter(isRunnableCase)
    .filter((entry) => args.suite === 'all' || entry.kind === args.suite)
    .filter((entry) => requested === null || requested.has(entry.caseId));
}

/** Build runtime Promptfoo tests; YAML files and their declared defaults stay untouched. */
export function buildTests(selected, args) {
  return selected.map((caseDef) => {
    const trials = args.trial === null ? (args.trials ?? caseDef.trials) : 1;
    const runtimeCase = {
      ...caseDef,
      trials,
      ...(args.trial === null ? {} : { trialOffset: args.trial - 1 }),
    };
    return {
      description: `${caseDef.caseId} × ${trials} trial(s)`,
      vars: { caseId: caseDef.caseId },
      metadata: { fshineCase: runtimeCase },
      options: { repeat: trials },
      assert: [{ type: 'javascript', value: fshineCaseAssertion }],
    };
  });
}

function isBuiltInSuite(suite) {
  return suite === 'fixed' || suite === 'sim' || suite === 'all';
}

async function loadExplorationSelection(args) {
  const { loadExplorationContext } = await import('./runner/exploration.ts');
  const suiteDir = path.resolve(REPO_ROOT, args.suite);
  const context = await loadExplorationContext(suiteDir);
  const explicitIds = args.caseIds.filter((caseId) => caseId !== 'ALL');
  const resolvedExplicitIds = explicitIds.length === 0
    ? []
    : (context.resolveCaseIds?.(explicitIds.join(',')) ?? explicitIds);
  const knownCaseIds = new Set(context.entries.map((entry) => entry.caseId));
  const unknownCaseIds = [...new Set(resolvedExplicitIds)].filter((caseId) => !knownCaseIds.has(caseId));
  if (unknownCaseIds.length > 0) {
    throw new Error(`探索套件存在未知用例 ID：${unknownCaseIds.join('、')}（可用：${[...knownCaseIds].join('、')}）`);
  }
  const requested = args.caseIds.length === 0 || args.caseIds.includes('ALL') ? null : new Set(resolvedExplicitIds);
  const selected = context.entries.filter((entry) => requested === null || requested.has(entry.caseId));
  return {
    selected,
    blockedCaseIds: [],
    defaultOutDir: context.defaultOutDir,
    frozen: context.frozen,
    suiteId: context.suiteId,
    criteriaVersion: context.criteriaVersion,
  };
}

export async function loadSelection(args) {
  if (!isBuiltInSuite(args.suite)) return loadExplorationSelection(args);
  const catalog = loadCaseCatalog();
  const lint = lintCaseCatalog(catalog);
  if (!lint.ok) throw new Error(`用例 lint 失败：\n${lint.errors.join('\n')}`);
  const selected = selectCases(catalog, args);
  if (!args.list) {
    const simCases = selected.filter((entry) => entry.kind === 'sim').map(simCaseFromYaml);
    if (simCases.length > 0) {
      try {
        assertSampleCap(simCases, SAMPLE_HARD_CAP, args.trial === null ? (args.trials ?? undefined) : 1);
      } catch (error) {
        if (args.suite === 'sim' && args.caseIds.length === 0 && args.trials === null && args.trial === null) {
          const message = error instanceof Error ? error.message : String(error);
          throw new Error(`${message}；可先运行 npm run eval:sim:smoke（SIM-FIN-05、SIM-INT-01、SIM-INT-02，各 1 trial，共 3 样本）`, { cause: error });
        }
        throw error;
      }
    }
  }
  return { selected, blockedCaseIds: lint.blockedCaseIds, defaultOutDir: null };
}

export function resolveRunOutDir(value) {
  const outDir = path.resolve(REPO_ROOT, value);
  if (!isInsideRoot(REPO_ROOT, outDir)) {
    throw new Error('--out-dir 必须位于仓内，避免报告与逐样本证据链接断链');
  }
  return outDir;
}

function directoryExists(directory) {
  try {
    return statSync(directory).isDirectory();
  } catch {
    return false;
  }
}

function artifactRelativeEvidenceDir(outDir, sidecarRoot, caseId, trial, kind) {
  const sidecar = caseTrialDir(sidecarRoot, caseId, trial);
  const candidates = kind === 'sim'
    ? [path.join(sidecar, 'preserved', caseId, String(trial), 'evidence'), sidecar]
    : kind === 'fixed' || kind === 'exploration'
      ? [path.join(sidecar, 'preserved', 'runs', caseId, `trial-${trial}`), sidecar]
      : [sidecar];
  const evidenceDir = candidates.find((candidate) => directoryExists(candidate));
  if (evidenceDir === undefined) return undefined;
  return isInsideRoot(outDir, evidenceDir)
    ? path.relative(outDir, evidenceDir).split(path.sep).join('/')
    : repoRelative(evidenceDir);
}

function preservedFailureCodes(sidecar, caseId, trial, required) {
  const summaryPath = path.join(sidecar, 'preserved', 'summary.json');
  if (!existsSync(summaryPath)) {
    if (required) throw new Error(`${caseId}/trial-${trial} 缺生产 sidecar failureCodes（${summaryPath}）`);
    return [];
  }
  const preserved = readJson(summaryPath);
  const codes = preserved?.matrix?.[caseId]?.[`trial-${trial}`]?.failureCodes;
  if (!Array.isArray(codes) || codes.some((code) => typeof code !== 'string')) {
    throw new Error(`${caseId}/trial-${trial} 生产 sidecar failureCodes 形状非法（${summaryPath}）`);
  }
  return codes;
}

/** Copy original judge codes and real evidence locations into report rows; never re-judge. */
export async function attachCompatibilityEvidence(summary, outDir, caseKinds, sidecarRoot = path.join(outDir, 'runs')) {
  const rows = summary.rows.map((row) => {
    const kind = caseKinds.get(row.caseId)?.kind ?? row.kind;
    const sidecar = caseTrialDir(sidecarRoot, row.caseId, row.trial);
    const evidenceDir = artifactRelativeEvidenceDir(outDir, sidecarRoot, row.caseId, row.trial, kind);
    const evidence = evidenceDir === undefined ? {} : { evidenceDir };
    if (kind === 'fixed' || kind === 'exploration') {
      const failureCodes = preservedFailureCodes(
        sidecar,
        row.caseId,
        row.trial,
        row.verdict === 'PASS' || row.verdict === 'FAIL',
      );
      return { ...row, kind, failureCodes, ...evidence };
    }
    return { ...row, ...(kind === undefined ? {} : { kind }), ...evidence };
  });
  return { ...summary, rows };
}

export function matrixFromRows(rows) {
  const matrix = {};
  for (const row of rows) {
    matrix[row.caseId] ??= {};
    matrix[row.caseId][`trial-${row.trial}`] = {
      verdict: row.verdict,
      failureCodes: row.failureCodes ?? [],
      ...(row.evidenceDir === undefined ? {} : { evidenceDir: row.evidenceDir }),
    };
  }
  return matrix;
}

function countsFromRows(rows) {
  const counts = { PASS: 0, FAIL: 0, INCONCLUSIVE: 0 };
  for (const row of rows) if (row.verdict in counts) counts[row.verdict] += 1;
  return counts;
}

function writePreservedRunArtifacts(outDir, runId, summary, frozen, extra = {}) {
  const criteriaDir = path.join(outDir, 'criteria');
  mkdirSync(criteriaDir, { recursive: true });
  writeFileSync(path.join(criteriaDir, 'criteria.json'), frozen.criteriaText, 'utf8');
  writeFileSync(path.join(criteriaDir, 'cases.json'), frozen.casesText, 'utf8');
  writeFileSync(path.join(outDir, 'manifest.json'), `${JSON.stringify({
    runId,
    runMode: 'run',
    criteriaSha256: frozen.criteriaSha256,
    casesSha256: frozen.casesSha256,
    ...extra,
  }, null, 2)}\n`, 'utf8');
  const trialsPlanned = [...new Set(summary.rows.map((row) => row.trial))].sort((left, right) => left - right);
  writeFileSync(path.join(outDir, 'summary.json'), `${JSON.stringify({
    runId,
    generatedAt: summary.generatedAt,
    criteriaSha256: frozen.criteriaSha256,
    casesSha256: frozen.casesSha256,
    matrix: matrixFromRows(summary.rows),
    counts: countsFromRows(summary.rows),
    trialsPlanned,
    samples: summary.rows.length,
    ...extra,
  }, null, 2)}\n`, 'utf8');
}

async function writeFixedCompatibilityArtifacts(outDir, runId, summary) {
  const { loadFrozenRun } = await import('./runner/fixed.ts');
  writePreservedRunArtifacts(outDir, runId, summary, loadFrozenRun());
}

async function main() {
  const args = parseArgs(process.argv.slice(2));
  if (args.help) {
    console.log(usage());
    return;
  }
  if (args.command === 'manual' || args.command === 'manual:check') {
    if (args.commandArgs.length > 0) throw new Error(`${args.command} 不接受位置参数`);
    const generated = renderManual(loadCaseCatalog());
    if (args.command === 'manual:check') {
      try {
        assertManualUpToDate(readFileSync(path.join(REPO_ROOT, MANUAL_PATH), 'utf8'), generated);
      } catch (error) {
        console.error(error instanceof Error ? error.message : String(error));
        process.exitCode = 1;
        return;
      }
      console.log(`[manual:check] ${MANUAL_PATH} 无漂移`);
    } else {
      mkdirSync(path.dirname(path.join(REPO_ROOT, MANUAL_PATH)), { recursive: true });
      writeFileSync(path.join(REPO_ROOT, MANUAL_PATH), generated, 'utf8');
      console.log(`[manual] ${MANUAL_PATH}`);
    }
    return;
  }
  if (args.command === 'report') {
    if (args.commandArgs.length !== 1) throw new Error('report 需要且只接受一个 <run-dir>');
    const outDir = resolveRunOutDir(args.commandArgs[0]);
    const summary = readJson(path.join(outDir, 'compatibility-summary.json'));
    const markdown = renderRunReport(summary, loadCaseCatalog(), path.relative(REPO_ROOT, outDir).split(path.sep).join('/'));
    const reportPath = path.join(outDir, 'report.md');
    writeFileSync(reportPath, markdown, 'utf8');
    console.log(`[report] ${path.relative(REPO_ROOT, reportPath)} (${summary.rows.length} rows)`);
    return;
  }
  if (args.judgeSelftest) {
    const { runJudgeSelftest } = await import('../convergence-r1/selftest.ts');
    process.exitCode = runJudgeSelftest(resolveRunOutDir(args.outDir ?? path.join('.runtime', 'eval-r1')));
    return;
  }
  if (args.judgeExisting !== null) {
    const { judgeExisting } = await import('../convergence-r1/runner.ts');
    process.exitCode = judgeExisting(path.resolve(REPO_ROOT, args.judgeExisting));
    return;
  }

  const requestedOutDir = args.outDir === null ? null : resolveRunOutDir(args.outDir);
  const selection = await loadSelection(args);
  const selected = selection.selected;
  if (selected.length === 0) throw new Error('没有匹配的用例');
  if (args.list) {
    console.log(JSON.stringify({ cases: selected, blockedCaseIds: selection.blockedCaseIds }, null, 2));
    return;
  }

  const stamp = new Date().toISOString().replace(/[:.]/g, '-');
  const runId = `run-${stamp}-${Math.random().toString(16).slice(2, 8)}`;
  const outDir = requestedOutDir ?? resolveRunOutDir(selection.defaultOutDir ?? path.join('.runtime', 'promptfoo', runId));
  mkdirSync(outDir, { recursive: true });
  process.env.FSHINE_PROMPTFOO_RUN_ID = runId;
  // Report and evidence stay in the same repo-local artifact so every relative link resolves.
  const sidecarRoot = path.join(outDir, 'runs');
  process.env.FSHINE_PROMPTFOO_SIDECAR_ROOT = sidecarRoot;
  process.env.PROMPTFOO_DISABLE_TELEMETRY ??= '1';
  process.env.PROMPTFOO_DISABLE_UPDATE ??= '1';

  const { evaluate } = await import('promptfoo');
  const evaluation = await evaluate({
    providers: [new FshineProvider()],
    prompts: [{ raw: '{{caseId}}', label: 'fshine-case' }],
    tests: buildTests(selected, args),
  }, {
    cache: false,
    maxConcurrency: args.maxConcurrency,
    repeat: 1,
    showProgressBar: false,
  });

  for (const result of evaluation.results ?? []) {
    const meta = result.metadata?.fshineResult
      ?? result.response?.metadata?.fshineResult
      ?? result.providerResponse?.metadata?.fshineResult;
    const caseId = String(meta?.caseId ?? result.testCase?.metadata?.fshineCase?.caseId ?? 'UNKNOWN');
    const trial = Number(meta?.trial ?? ((Number(result.repeatIndex) || 0) + 1));
    const verdict = String(meta?.verdict ?? 'INCONCLUSIVE');
    console.log(`[run] ${caseId} trial-${trial}: ${verdict}`);
    const message = meta?.error?.message ?? (typeof result.error === 'string' ? result.error : null);
    if (message !== null && message !== undefined) console.error(`[run] ${caseId} trial-${trial}: ${String(message)}`);
  }
  writeFileSync(path.join(outDir, 'promptfoo-results.json'), `${JSON.stringify(evaluation, null, 2)}\n`, 'utf8');
  const caseKinds = new Map(selected.map((entry) => [entry.caseId, { kind: entry.kind }]));
  const summary = await attachCompatibilityEvidence(buildCompatibilitySummary(evaluation), outDir, caseKinds, sidecarRoot);
  writeFileSync(path.join(outDir, 'compatibility-summary.json'), `${JSON.stringify(summary, null, 2)}\n`, 'utf8');
  if (selected.every((entry) => entry.kind === 'fixed')) {
    await writeFixedCompatibilityArtifacts(outDir, runId, summary);
  } else if (selected.every((entry) => entry.kind === 'exploration')) {
    writePreservedRunArtifacts(outDir, runId, summary, selection.frozen, {
      criteriaVersion: selection.criteriaVersion,
      suite: { id: selection.suiteId, casesCount: selected.length },
    });
  }
  console.log(`[promptfoo] total=${summary.total} pass=${summary.passed} fail=${summary.failed} inconclusive=${summary.inconclusive} blocked=${summary.blocked} assertionFailures=${summary.assertionFailures} errors=${summary.errors}`);
  console.log(`[promptfoo] report=${path.relative(REPO_ROOT, outDir)}/compatibility-summary.json`);
  if (summary.total === 0 || summary.inconclusive > 0 || summary.errors > 0) process.exitCode = 2;
  else if (summary.failed > 0 || summary.blocked > 0 || summary.assertionFailures > 0) process.exitCode = 1;
}

if (process.argv[1] !== undefined && path.resolve(process.argv[1]) === path.resolve(fileURLToPath(import.meta.url))) {
  try {
    await main();
  } catch (error) {
    console.error(error instanceof Error ? error.stack ?? error.message : String(error));
    process.exitCode = 2;
  }
}
