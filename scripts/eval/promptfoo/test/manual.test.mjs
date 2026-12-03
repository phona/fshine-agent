import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import test from 'node:test';

import { loadCaseCatalog } from '../lib/lint-cases.mjs';
import { PROMPTFOO_ROOT, REPO_ROOT } from '../lib/paths.mjs';
import { parseArgs } from '../run.mjs';
import { assertManualUpToDate, renderManual } from '../reports/manual.ts';
import { renderRunReport } from '../reports/run-report.ts';

function fixtureCatalog() {
  const fixed = {
    caseId: 'E01', kind: 'fixed', title: '查询', sourceCaseId: 'E01',
    fixtureId: 'dummy-platform:default', oracleId: 'oracle:E01', trials: 2, blocked: null,
    definition: {
      id: 'E01', title: '查询', turns: ['查 beta。', '列全。'], execPolicy: 'required',
      delegation: 'required', clarification: 'forbidden',
      expected: { minExecutions: 1, allowedCollections: ['beta'], checkpoints: [{ collection: 'beta', status: 'completed', count: 3 }] },
      hardAnchors: [{ kind: 'containsAll', values: ['beta'] }], weakNotes: ['列全为弱告警'],
    },
  };
  const sim = {
    caseId: 'SIM-X', kind: 'sim', title: '失败说明', sourceCaseId: 'SIM-X',
    fixtureId: 'dummy-platform:default', oracleId: 'oracle:honest', trials: 1,
    enabled: false, blocked: { reason: '等执行层修 faulty-one' }, blockedBy: 'owner',
    goal: '核对失败并追问', persona: '出纳', knowledge: ['有一批会失败'],
    initialMessage: '帮我核对两批。', behaviorRules: ['不接受含糊答复'], forbiddenKnowledge: ['2000'],
    allowedActions: ['say', 'wait', 'finish'],
    terminal: { satisfied: '原因说清', gaveUp: '一直说完成' },
    limits: { maxUserTurns: 4, maxWaitTurns: 1, maxWallMs: 60000 },
  };
  return {
    documents: [
      { file: 'cases/sim/20-sim.yaml', document: { schemaVersion: 2, suite: 'sim', chapter: '模拟章', order: 20, cases: [sim] } },
      { file: 'cases/fixed/10-fixed.yaml', document: { schemaVersion: 2, suite: 'fixed', chapter: '固定章', order: 10, cases: [fixed] } },
    ],
    cases: [sim, fixed],
  };
}

test('manual renders chapter/order, complete user script, gates, blocked reason and bindings without Promptfoo', () => {
  const markdown = renderManual(fixtureCatalog());
  assert.ok(markdown.indexOf('固定章') < markdown.indexOf('模拟章'));
  assert.match(markdown, /E01/);
  assert.match(markdown, /1\. 查 beta。\n2\. 列全。/);
  assert.match(markdown, /初始消息/);
  assert.match(markdown, /核对|通过标准/);
  assert.match(markdown, /allowedCollections[\s\S]*beta/);
  assert.match(markdown, /checkpoints/);
  assert.match(markdown, /oracle:E01/);
  assert.match(markdown, /dummy-platform:default/);
  assert.match(markdown, /等执行层修 faulty-one/);
  assert.match(markdown, /owner/);
  assert.match(markdown, /弱告警/);
  assert.doesNotMatch(markdown, /promptfoo-results/);
  assert.equal(renderManual(fixtureCatalog()), markdown);
});

test('manual check passes current artifact and fails on any generated-content drift', () => {
  const catalog = loadCaseCatalog();
  const generated = renderManual(catalog);
  const checkedIn = readFileSync(path.join(REPO_ROOT, 'docs/eval/manual.md'), 'utf8');
  assert.equal(checkedIn, generated);
  assert.doesNotThrow(() => assertManualUpToDate(generated, generated));
  assert.throws(() => assertManualUpToDate(`${generated}\n手改`, generated), /漂移|manual/i);
  assert.throws(() => assertManualUpToDate(generated.slice(0, -1), generated), /漂移|manual/i);
});

test('run report preserves every case×trial and never recomputes verdict or failure codes', () => {
  const summary = {
    schemaVersion: 1, generatedAt: '2026-12-03T00:00:00Z', total: 4,
    passed: 99, failed: 99, inconclusive: 0, blocked: 0, assertionFailures: 0, errors: 0, byCase: {},
    rows: [
      { caseId: 'SIM-X', trial: 2, verdict: 'INCONCLUSIVE', success: false, error: 'timeout', failureCodes: [] },
      { caseId: 'E01', trial: 2, verdict: 'FAIL', success: false, error: null, failureCodes: ['WRONG_OBJECT'], evidenceDir: 'runs/E01/trial-2/evidence' },
      { caseId: 'E01', trial: 1, verdict: 'PASS', success: true, error: null, failureCodes: [], evidenceDir: 'runs/E01/trial-1/evidence' },
      { caseId: 'SIM-X', trial: 1, verdict: 'PASS', success: true, error: null, failureCodes: [] },
    ],
  };
  const before = structuredClone(summary);
  const markdown = renderRunReport(summary, fixtureCatalog(), '.runtime/promptfoo/demo');
  assert.equal((markdown.match(/\| E01 \|/g) ?? []).length, 2);
  assert.equal((markdown.match(/\| SIM-X \|/g) ?? []).length, 2);
  assert.ok(markdown.indexOf('| E01 | 1 | PASS') < markdown.indexOf('| E01 | 2 | FAIL'));
  assert.ok(markdown.indexOf('| SIM-X | 1 | PASS') < markdown.indexOf('| SIM-X | 2 | INCONCLUSIVE'));
  assert.match(markdown, /WRONG_OBJECT/);
  assert.match(markdown, /timeout/);
  assert.match(markdown, /\]\(\.\.\/\.\.\/\.\.\/runs\/E01\/trial-2\/evidence\)/);
  assert.match(markdown, /实际保留行数：4/);
  assert.match(markdown, /未重新判定/);
  assert.deepEqual(summary, before);
});

test('run report keeps unknown cases and reports missing evidence explicitly', () => {
  const summary = {
    schemaVersion: 1, generatedAt: 'now', total: 1, passed: 0, failed: 1,
    inconclusive: 0, blocked: 0, assertionFailures: 0, errors: 0, byCase: {},
    rows: [{ caseId: 'UNKNOWN', trial: 3, verdict: 'FAIL', success: false, error: null, failureCodes: ['X'] }],
  };
  const markdown = renderRunReport(summary, fixtureCatalog(), 'run');
  assert.match(markdown, /UNKNOWN/);
  assert.match(markdown, /X/);
  assert.match(markdown, /未提供证据目录/);
});

test('CLI parses manual subcommands without changing legacy flag parsing', () => {
  assert.equal(parseArgs(['manual']).command, 'manual');
  assert.equal(parseArgs(['manual:check']).command, 'manual:check');
  const report = parseArgs(['report', '.runtime/promptfoo/demo']);
  assert.equal(report.command, 'report');
  assert.deepEqual(report.commandArgs, ['.runtime/promptfoo/demo']);
  const flagArgs = parseArgs(['--list', '--case', 'E01,E04']);
  assert.equal(flagArgs.command, null);
  assert.equal(flagArgs.list, true);
  assert.deepEqual(flagArgs.caseIds, ['E01', 'E04']);
  assert.throws(() => parseArgs(['unknown']), /未知子命令/);
});

test('manual:check and report CLI run without loading Promptfoo or a model', () => {
  const cli = path.join(PROMPTFOO_ROOT, 'run.mjs');
  const check = spawnSync(process.execPath, ['--import', 'tsx', cli, 'manual:check'], {
    cwd: PROMPTFOO_ROOT, encoding: 'utf8', env: { ...process.env, TMPDIR: process.env.TMPDIR },
  });
  assert.equal(check.status, 0, check.stderr);
  assert.match(check.stdout, /无漂移/);

  mkdirSync(path.join(REPO_ROOT, '.runtime'), { recursive: true });
  const runDir = mkdtempSync(path.join(REPO_ROOT, '.runtime', 'manual-report-test-'));
  try {
    const summary = {
      schemaVersion: 1, generatedAt: 'now', total: 2, passed: 1, failed: 1,
      inconclusive: 0, blocked: 0, assertionFailures: 0, errors: 0, byCase: {},
      rows: [
        { caseId: 'E01', trial: 1, verdict: 'PASS', success: true, error: null, failureCodes: [] },
        { caseId: 'E01', trial: 2, verdict: 'FAIL', success: false, error: null, failureCodes: ['FIXTURE_MISMATCH'] },
      ],
    };
    writeFileSync(path.join(runDir, 'compatibility-summary.json'), `${JSON.stringify(summary)}\n`);
    const result = spawnSync(process.execPath, ['--import', 'tsx', cli, 'report', path.relative(REPO_ROOT, runDir)], {
      cwd: PROMPTFOO_ROOT, encoding: 'utf8', env: { ...process.env, TMPDIR: process.env.TMPDIR },
    });
    assert.equal(result.status, 0, result.stderr);
    const markdown = readFileSync(path.join(runDir, 'report.md'), 'utf8');
    assert.match(markdown, /\| E01 \| 1 \| PASS/);
    assert.match(markdown, /\| E01 \| 2 \| FAIL/);
    assert.match(markdown, /FIXTURE_MISMATCH/);
  } finally {
    rmSync(runDir, { recursive: true, force: true });
  }
});
