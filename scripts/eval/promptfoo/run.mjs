#!/usr/bin/env node
import { mkdirSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import FshineProvider from './provider/fshine-provider.mjs';
import fshineCaseAssertion from './assertions/fshine-case.mjs';
import { lintCaseCatalog, loadCaseCatalog } from './lib/lint-cases.mjs';
import { REPO_ROOT } from './lib/paths.mjs';
import { buildCompatibilitySummary } from './reports/compatibility-summary.ts';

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
  const args = {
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
  for (let index = 0; index < argv.length; index += 1) {
    const flag = argv[index];
    const value = () => {
      const next = argv[++index];
      if (next === undefined || next.startsWith('--')) throw new Error(`${flag} 需要一个值`);
      return next;
    };
    if (flag === '--suite') args.suite = value();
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
  if (!['fixed', 'sim', 'all'].includes(args.suite)) throw new Error('--suite 必须是 fixed|sim|all');
  return args;
}

export function usage() {
  return [
    '用法：npm run eval -- [--suite fixed|sim|all] [--case E01,E04|--cases E01,E04] [--trials N] [--trial N] [--out-dir <dir>|--out <dir>] [--concurrency 1–16|--max-concurrency 1–16] [--list]',
    'YAML 是唯一用例目录；未给 --trials/--trial 时沿用 YAML trials，每个 case 由 Promptfoo options.repeat 展开为 case×trial。',
  ].join('\n');
}

export function selectCases(catalog, args) {
  const requested = args.caseIds.length === 0 || args.caseIds.includes('ALL') ? null : new Set(args.caseIds);
  return catalog.cases.filter((entry) => args.suite === 'all' || entry.kind === args.suite)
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

/** Preserve the old fixed-run artifact contract without re-judging any result. */
async function writeFixedCompatibilityArtifacts(outDir, runId, summary) {
  const { loadFrozenRun } = await import('./runner/fixed.ts');
  const frozen = loadFrozenRun();
  const criteriaDir = path.join(outDir, 'criteria');
  mkdirSync(criteriaDir, { recursive: true });
  writeFileSync(path.join(criteriaDir, 'criteria.json'), frozen.criteriaText, 'utf8');
  writeFileSync(path.join(criteriaDir, 'cases.json'), frozen.casesText, 'utf8');
  writeFileSync(path.join(outDir, 'manifest.json'), `${JSON.stringify({
    runId,
    runMode: 'run',
    criteriaSha256: frozen.criteriaSha256,
    casesSha256: frozen.casesSha256,
  }, null, 2)}\n`, 'utf8');
  writeFileSync(path.join(outDir, 'summary.json'), `${JSON.stringify({
    criteriaSha256: frozen.criteriaSha256,
    casesSha256: frozen.casesSha256,
    counts: { PASS: summary.passed, FAIL: summary.failed, INCONCLUSIVE: summary.inconclusive },
  }, null, 2)}\n`, 'utf8');
}

async function main() {
  const args = parseArgs(process.argv.slice(2));
  if (args.help) {
    console.log(usage());
    return;
  }
  if (args.judgeSelftest) {
    const { runJudgeSelftest } = await import('../convergence-r1/selftest.ts');
    process.exitCode = runJudgeSelftest(args.outDir ?? path.join(REPO_ROOT, '.runtime', 'eval-r1'));
    return;
  }
  if (args.judgeExisting !== null) {
    const { judgeExisting } = await import('../convergence-r1/runner.ts');
    process.exitCode = judgeExisting(path.resolve(REPO_ROOT, args.judgeExisting));
    return;
  }

  const catalog = loadCaseCatalog();
  const lint = lintCaseCatalog(catalog);
  if (!lint.ok) throw new Error(`用例 lint 失败：\n${lint.errors.join('\n')}`);
  const selected = selectCases(catalog, args);
  if (selected.length === 0) throw new Error('没有匹配的用例');
  if (args.list) {
    console.log(JSON.stringify({ cases: selected, blockedCaseIds: lint.blockedCaseIds }, null, 2));
    return;
  }

  const stamp = new Date().toISOString().replace(/[:.]/g, '-');
  const runId = `run-${stamp}-${Math.random().toString(16).slice(2, 8)}`;
  const outDir = path.resolve(REPO_ROOT, args.outDir ?? path.join('.runtime', 'promptfoo', runId));
  mkdirSync(outDir, { recursive: true });
  process.env.FSHINE_PROMPTFOO_RUN_ID = runId;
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

  const summary = buildCompatibilitySummary(evaluation);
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
  writeFileSync(path.join(outDir, 'compatibility-summary.json'), `${JSON.stringify(summary, null, 2)}\n`, 'utf8');
  if (selected.every((entry) => entry.kind === 'fixed')) {
    await writeFixedCompatibilityArtifacts(outDir, runId, summary);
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
