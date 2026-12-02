#!/usr/bin/env node
import { mkdirSync, writeFileSync } from 'node:fs';
import path from 'node:path';

import FshineProvider from './provider/fshine-provider.mjs';
import fshineCaseAssertion from './assertions/fshine-case.mjs';
import { lintCaseCatalog, loadCaseCatalog } from './lib/lint-cases.mjs';
import { REPO_ROOT } from './lib/paths.mjs';
import { buildCompatibilitySummary } from './reports/compatibility-summary.ts';

function parseArgs(argv) {
  const args = { suite: 'all', caseIds: null, outDir: null, list: false, maxConcurrency: 1, help: false };
  for (let index = 0; index < argv.length; index += 1) {
    const flag = argv[index];
    if (flag === '--suite') args.suite = argv[++index];
    else if (flag === '--case') args.caseIds = argv[++index];
    else if (flag === '--out-dir') args.outDir = argv[++index];
    else if (flag === '--max-concurrency') args.maxConcurrency = Number(argv[++index]);
    else if (flag === '--list') args.list = true;
    else if (flag === '--help' || flag === '-h') args.help = true;
    else throw new Error(`未知参数：${flag}`);
  }
  if (!['fixed', 'sim', 'all'].includes(args.suite)) throw new Error('--suite 必须是 fixed|sim|all');
  if (!Number.isInteger(args.maxConcurrency) || args.maxConcurrency < 1 || args.maxConcurrency > 16) {
    throw new Error('--max-concurrency 必须是 1–16 的整数');
  }
  return args;
}

function usage() {
  return [
    '用法：npm run eval -- [--suite fixed|sim|all] [--case E01,E04] [--out-dir <dir>] [--max-concurrency 1–16] [--list]',
    'YAML 是唯一用例目录；每个 case 由 Promptfoo options.repeat 展开为 case×trial，trial=context.repeatIndex+1。',
  ].join('\n');
}

async function main() {
  const args = parseArgs(process.argv.slice(2));
  if (args.help) {
    console.log(usage());
    return;
  }
  const catalog = loadCaseCatalog();
  const lint = lintCaseCatalog(catalog);
  if (!lint.ok) throw new Error(`用例 lint 失败：\n${lint.errors.join('\n')}`);
  const selected = catalog.cases.filter((entry) => args.suite === 'all' || entry.kind === args.suite)
    .filter((entry) => args.caseIds === null || args.caseIds.split(',').map((value) => value.trim()).includes(entry.caseId));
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
  const tests = selected.map((caseDef) => ({
    description: `${caseDef.caseId} × ${caseDef.trials} trial(s)`,
    vars: { caseId: caseDef.caseId },
    metadata: { fshineCase: caseDef },
    options: { repeat: caseDef.trials },
    assert: [{ type: 'javascript', value: fshineCaseAssertion }],
  }));
  const evaluation = await evaluate({
    providers: [new FshineProvider()],
    prompts: [{ raw: '{{caseId}}', label: 'fshine-case' }],
    tests,
  }, {
    cache: false,
    maxConcurrency: args.maxConcurrency,
    repeat: 1,
    showProgressBar: false,
  });

  const summary = buildCompatibilitySummary(evaluation);
  writeFileSync(path.join(outDir, 'promptfoo-results.json'), `${JSON.stringify(evaluation, null, 2)}\n`, 'utf8');
  writeFileSync(path.join(outDir, 'compatibility-summary.json'), `${JSON.stringify(summary, null, 2)}\n`, 'utf8');
  console.log(`[promptfoo] total=${summary.total} pass=${summary.passed} fail=${summary.failed} inconclusive=${summary.inconclusive} blocked=${summary.blocked} assertionFailures=${summary.assertionFailures} errors=${summary.errors}`);
  console.log(`[promptfoo] report=${path.relative(REPO_ROOT, outDir)}/compatibility-summary.json`);
  if (summary.total === 0 || summary.inconclusive > 0 || summary.errors > 0) process.exitCode = 2;
  else if (summary.failed > 0 || summary.blocked > 0 || summary.assertionFailures > 0) process.exitCode = 1;
}

if (process.argv[1] !== undefined && path.resolve(process.argv[1]) === path.resolve(new URL(import.meta.url).pathname)) {
  try {
    await main();
  } catch (error) {
    console.error(error instanceof Error ? error.stack ?? error.message : String(error));
    process.exitCode = 2;
  }
}
