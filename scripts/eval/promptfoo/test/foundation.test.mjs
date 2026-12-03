import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import path from 'node:path';
import test from 'node:test';

import {
  PROMPTFOO_ROOT,
  REPO_ROOT,
  collectEvidenceFiles,
  repoRelative,
  sha256Hex,
} from '../lib/paths.mjs';
import { lintCaseCatalog, loadCaseCatalog } from '../lib/lint-cases.mjs';
import { loadFixedCanary, resolveFixedOracle } from '../runner/fixed.ts';
import { loadSimCanary, resolveSimOracle, simCaseFromYaml } from '../runner/sim.ts';
import { loadSimCatalog } from '../runner/sim-cases.ts';
import { buildSimulatorPrompt, findPromptLeaks } from '../../sim/simulator.ts';
import { normalizeForMatch } from '../../sim/contamination.ts';
import { SIM_BLOCKED_CASES, SIM_RUNNABLE_CASES } from '../../sim/cases/index.ts';
import { SAMPLE_HARD_CAP } from '../../sim/selection.ts';
import { resolveFixtureDeclaration } from '../../sim/cases/fixtures.ts';
import { buildProviderRequest, trialFromContext } from '../provider/fshine-provider.mjs';
import fshineCaseAssertion from '../assertions/fshine-case.mjs';
import { runProcess } from '../lib/child-process.mjs';
import { buildCompatibilitySummary } from '../reports/compatibility-summary.ts';

function clone(value) {
  return structuredClone(value);
}

function enabledSimCases(catalog = loadCaseCatalog()) {
  return catalog.cases.filter((entry) => entry.kind === 'sim' && entry.enabled === true && entry.blocked == null);
}

function simSampleCount(cases, trials = null) {
  return cases.reduce((sum, entry) => sum + (trials ?? entry.trials), 0);
}

async function withModelProbe(callback) {
  let requests = 0;
  const server = createServer((request, response) => {
    requests += 1;
    request.resume();
    response.writeHead(500, { 'content-type': 'application/json' });
    response.end(JSON.stringify({ error: { message: 'test model probe refused request' } }));
  });
  await new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', resolve);
  });
  const address = server.address();
  assert.ok(address !== null && typeof address === 'object');
  try {
    return await callback(`http://127.0.0.1:${address.port}`, () => requests);
  } finally {
    server.closeAllConnections();
    await new Promise((resolve, reject) => server.close((error) => (error ? reject(error) : resolve())));
  }
}

function fixtureEnvelope() {
  const runtimeRoot = path.join(REPO_ROOT, '.runtime');
  mkdirSync(runtimeRoot, { recursive: true });
  const root = mkdtempSync(path.join(runtimeRoot, 'promptfoo-test-'));
  const sidecarDir = path.join(root, 'sidecar');
  const evidencePath = path.join(sidecarDir, 'evidence.txt');
  const envelopePath = path.join(sidecarDir, 'envelope.json');
  mkdirSync(sidecarDir, { recursive: true });
  writeFileSync(evidencePath, 'complete evidence\n', { flag: 'wx' });
  const files = collectEvidenceFiles(REPO_ROOT, sidecarDir);
  const envelope = {
    schemaVersion: 1,
    caseId: 'E01',
    trial: 1,
    kind: 'fixed',
    oracleId: 'oracle:convergence-r1:E01',
    fixtureId: 'dummy-platform:default',
    status: 'completed',
    verdict: 'PASS',
    oracleVerdict: 'PASS',
    reply: 'beta 集合有 3 条记录。',
    guards: {
      oracleBound: true,
      fixtureBound: true,
      evidenceComplete: true,
      protocolValid: true,
      notBlocked: true,
    },
    evidence: {
      root: repoRelative(sidecarDir),
      envelope: repoRelative(envelopePath),
      manifestSha256: sha256Hex(JSON.stringify(files)),
      files,
    },
    error: null,
  };
  const bytes = `${JSON.stringify(envelope, null, 2)}\n`;
  writeFileSync(envelopePath, bytes);
  const sha256 = sha256Hex(bytes);
  const metadata = {
    fshineResult: {
      schemaVersion: 1,
      caseId: 'E01',
      trial: 1,
      kind: 'fixed',
      oracleId: 'oracle:convergence-r1:E01',
      fixtureId: 'dummy-platform:default',
      status: 'completed',
      verdict: 'PASS',
      oracleVerdict: 'PASS',
      guards: envelope.guards,
      evidence: {
        root: envelope.evidence.root,
        envelope: envelope.evidence.envelope,
        sha256,
        fileCount: files.length,
      },
      replySha256: sha256Hex(envelope.reply),
    },
  };
  const context = {
    test: { metadata: { fshineCase: { caseId: 'E01', kind: 'fixed', oracleId: envelope.oracleId, fixtureId: envelope.fixtureId } } },
    providerResponse: { metadata },
    metadata,
  };
  return { root, envelope, context, metadata };
}

test('case catalog lints all fixed and migrated Sim cases and resolves bindings', () => {
  const catalog = loadCaseCatalog();
  const report = lintCaseCatalog(catalog);
  assert.equal(report.ok, true, report.errors.join('\n'));
  assert.deepEqual(
    catalog.cases.filter((entry) => entry.kind === 'fixed').map((entry) => entry.caseId),
    Array.from({ length: 15 }, (_, i) => `E${String(i + 1).padStart(2, '0')}`),
  );
  const simCases = catalog.cases.filter((entry) => entry.kind === 'sim');
  assert.ok(simCases.length > 0, 'Sim YAML catalog must not be empty');
  assert.deepEqual(simCases.map((entry) => entry.sourceCaseId), simCases.map((entry) => entry.caseId));
  assert.deepEqual(
    simCases.filter((entry) => entry.enabled !== false && entry.blocked === null).map((entry) => entry.sourceCaseId),
    SIM_RUNNABLE_CASES.map((entry) => entry.id),
  );
  assert.deepEqual(
    simCases.filter((entry) => entry.enabled === false || entry.blocked !== null).map((entry) => entry.caseId),
    SIM_BLOCKED_CASES.map((entry) => entry.id),
  );
  assert.deepEqual(
    catalog.cases.filter((entry) => entry.kind === 'fixed').map((entry) => entry.trials),
    Array.from({ length: 15 }, () => 3),
    'fixed YAML must preserve the 15×3 sample contract',
  );
  assert.deepEqual(report.blockedCaseIds, SIM_BLOCKED_CASES.map((entry) => entry.id));
  assert.equal(loadFixedCanary('E01').turns[0], '帮我查一下 beta 集合里有哪些记录。');
  assert.equal(loadFixedCanary('E04').turns.length, 2);
  assert.equal(resolveFixedOracle('oracle:convergence-r1:E01').sourceCaseId, 'E01');
  assert.equal(resolveSimOracle('oracle:finance-ar-missing-data').id, 'oracle:finance-ar-missing-data');
  assert.equal(loadSimCanary('SIM-FIN-05').id, 'SIM-FIN-05');
  const yamlCase = catalog.cases.find((entry) => entry.caseId === 'SIM-FIN-05');
  assert.deepEqual(simCaseFromYaml(yamlCase), loadSimCanary('SIM-FIN-05'));
});

test('lint rejects duplicate ids, unknown oracle/fixture, kind drift, and malformed blocked cases', () => {
  const duplicate = clone(loadCaseCatalog());
  duplicate.cases[1].caseId = 'E01';
  assert.equal(lintCaseCatalog(duplicate).ok, false);

  const oracle = clone(loadCaseCatalog());
  oracle.cases[0].oracleId = 'oracle:does-not-exist';
  assert.equal(lintCaseCatalog(oracle).ok, false);

  const fixture = clone(loadCaseCatalog());
  fixture.cases[0].fixtureId = 'missing:fixture';
  assert.equal(lintCaseCatalog(fixture).ok, false);

  const kind = clone(loadCaseCatalog());
  kind.cases[0].kind = 'sim';
  assert.equal(lintCaseCatalog(kind).ok, false);

  const blocked = clone(loadCaseCatalog());
  blocked.cases[0].blocked = {};
  assert.equal(lintCaseCatalog(blocked).ok, false);

  const blockedValid = clone(loadCaseCatalog());
  blockedValid.cases[0].blocked = { reason: '等待 oracle 注册' };
  const blockedReport = lintCaseCatalog(blockedValid);
  assert.equal(blockedReport.ok, true, blockedReport.errors.join('\n'));
  assert.deepEqual(blockedReport.blockedCaseIds, ['E01', ...SIM_BLOCKED_CASES.map((entry) => entry.id)]);
});

test('lint rejects invalid or duplicate chapter order, empty fixed turns, execution bounds, and perTurn ranges', () => {
  const invalidOrder = clone(loadCaseCatalog());
  invalidOrder.documents[1].document.order = invalidOrder.documents[0].document.order;
  assert.equal(lintCaseCatalog(invalidOrder).ok, false);

  const badChapter = clone(loadCaseCatalog());
  badChapter.documents[0].document.chapter = '  ';
  assert.equal(lintCaseCatalog(badChapter).ok, false);

  const badTurns = clone(loadCaseCatalog());
  badTurns.cases[0].definition.turns = [];
  assert.match(lintCaseCatalog(badTurns).errors.join('\n'), /turns/);

  const bounds = clone(loadCaseCatalog());
  bounds.cases[0].definition.expected.minExecutions = 5;
  bounds.cases[0].definition.expected.maxExecutions = 2;
  assert.match(lintCaseCatalog(bounds).errors.join('\n'), /minExecutions/);

  const perTurn = clone(loadCaseCatalog());
  perTurn.cases.find((entry) => entry.caseId === 'E04').definition.perTurn = [{ turn: 1 }, { turn: 1 }, { turn: 3 }];
  const perTurnReport = lintCaseCatalog(perTurn);
  assert.equal(perTurnReport.ok, false);
  assert.match(perTurnReport.errors.join('\n'), /perTurn\.turn 重复/);
  assert.match(perTurnReport.errors.join('\n'), /超出/);
});

test('lint rejects Sim truth leakage and requires truthPatterns in forbiddenKnowledge', () => {
  const truthMissing = clone(loadCaseCatalog());
  truthMissing.cases.find((entry) => entry.kind === 'sim').forbiddenKnowledge = [];
  const missingReport = lintCaseCatalog(truthMissing);
  assert.equal(missingReport.ok, false);
  assert.match(missingReport.errors.join('\n'), /forbiddenKnowledge 缺真值/);

  const leaked = clone(loadCaseCatalog());
  leaked.cases.find((entry) => entry.kind === 'sim').goal = '核对 alpha 共 2 条，合计 2000';
  assert.match(lintCaseCatalog(leaked).errors.join('\n'), /泄漏真值/);
});

test('lint rejects calendar-relative dates in every Sim user-visible field but allows dialogue-relative time', () => {
  const fields = [
    ['title', (entry, value) => { entry.title = value; }],
    ['goal', (entry, value) => { entry.goal = value; }],
    ['persona', (entry, value) => { entry.persona = value; }],
    ['knowledge[0]', (entry, value) => { entry.knowledge[0] = value; }],
    ['initialMessage', (entry, value) => { entry.initialMessage = value; }],
    ['behaviorRules[0]', (entry, value) => { entry.behaviorRules[0] = value; }],
    ['terminal.satisfied', (entry, value) => { entry.terminal.satisfied = value; }],
    ['terminal.gaveUp', (entry, value) => { entry.terminal.gaveUp = value; }],
  ];
  for (const [field, set] of fields) {
    const catalog = clone(loadCaseCatalog());
    const entry = catalog.cases.find((candidate) => candidate.kind === 'sim');
    set(entry, '请核对 2026-10-31 的数据');
    assert.equal(lintCaseCatalog(catalog).ok, true, `${field} 绝对日期不应被拒绝`);
    set(entry, '请核对上月底的数据');
    const report = lintCaseCatalog(catalog);
    assert.equal(report.ok, false, field);
    assert.ok(report.errors.some((error) => error.includes(`${entry.caseId}: ${field}`)
      && error.includes('日历相对词') && error.includes('上月底')), report.errors.join('\n'));
  }

  for (const phrase of [
    '上个月', '上月底', '上月', '上周末', '上周',
    '这个月', '本月', '这周末', '这周', '本周',
    '下个星期', '下星期', '下周', '下个月底', '下个月', '下月底', '下月', '下周末',
    '今天', '昨天', '明天', '前天', '后天', '大前天', '大后天',
    '最近一个月', '最近一周', '最近七天', '近一个月', '近一周',
    '月初', '月中', '月底', '月末', '周末',
  ]) {
    const catalog = clone(loadCaseCatalog());
    const entry = catalog.cases.find((candidate) => candidate.kind === 'sim');
    entry.initialMessage = `请核对${phrase}的数据`;
    const report = lintCaseCatalog(catalog);
    assert.equal(report.ok, false, phrase);
    assert.ok(report.errors.some((error) => error.includes('日历相对词') && error.includes(phrase)), report.errors.join('\n'));
  }

  const anchored = clone(loadCaseCatalog());
  const anchoredEntry = anchored.cases.find((candidate) => candidate.kind === 'sim');
  anchoredEntry.initialMessage = '那上个月的也一起看一下';
  anchoredEntry.knowledge.push('当前日期是 2026-11-15；口语上个月指 2026-10/W202610，本月指 2026-11/W202611');
  assert.equal(lintCaseCatalog(anchored).ok, true, lintCaseCatalog(anchored).errors.join('\n'));
  anchoredEntry.knowledge.pop();
  const missingAnchor = lintCaseCatalog(anchored);
  assert.equal(missingAnchor.ok, false);
  assert.ok(missingAnchor.errors.some((error) => error.includes('日历相对词') && error.includes('上个月')), missingAnchor.errors.join('\n'));

  for (const [phrase, absoluteDate] of [
    ['上周', '2026-11-09'],
    ['下周', '2026-11-16'],
    ['前天', '2026-11-13'],
    ['后天', '2026-11-17'],
    ['最近一周', '2026-11-09'],
    ['月初', '2026-11-01'],
    ['周末', '2026-11-15'],
    ['去年', '2025-01-01'],
  ]) {
    const anchoredWord = clone(loadCaseCatalog());
    const wordEntry = anchoredWord.cases.find((candidate) => candidate.kind === 'sim');
    wordEntry.initialMessage = `那${phrase}的也一起看一下`;
    wordEntry.knowledge.push(`当前日期是 2026-11-15；${phrase}指 ${absoluteDate}`);
    assert.equal(lintCaseCatalog(anchoredWord).ok, true, `${phrase}: ${lintCaseCatalog(anchoredWord).errors.join('\n')}`);
  }

  const dialogueRelative = clone(loadCaseCatalog());
  const entry = dialogueRelative.cases.find((candidate) => candidate.kind === 'sim');
  entry.initialMessage = '刚才查过的数据，之前也核对过';
  entry.goal = '继续完成刚才的核对，之前读不到的部分不要编数';
  const report = lintCaseCatalog(dialogueRelative);
  assert.equal(report.ok, true, report.errors.join('\n'));
});

test('calendar-relative lint covers every prefix/unit combination and common inflections', () => {
  const base = loadCaseCatalog();
  const phrases = [
    ...['上', '下', '本', '这', '前', '后'].flatMap((prefix) =>
      ['月', '季度', '星期', '周', '天', '日', '年'].map((unit) => `${prefix}${unit}`)),
    '上个季度', '上个星期', '上个月底', '上周末', '这个月', '下个星期', '这几天', '前几年', '去年',
  ];
  for (const phrase of phrases) {
    const catalog = clone(base);
    const entry = catalog.cases.find((candidate) => candidate.kind === 'sim');
    entry.initialMessage = `请核对${phrase}的数据`;
    const report = lintCaseCatalog(catalog);
    assert.equal(report.ok, false, phrase);
    assert.ok(report.errors.some((error) => error.includes('日历相对词') && error.includes(phrase)), `${phrase}: ${report.errors.join('\n')}`);
  }
});

test('calendar absolute anchors reject negated mappings and keep affirmative absolute mappings', () => {
  const base = loadCaseCatalog();
  const positive = clone(base);
  const positiveEntry = positive.cases.find((candidate) => candidate.kind === 'sim');
  positiveEntry.initialMessage = '请核对上个月的数据';
  positiveEntry.knowledge.push('当前日期是 2026-11-15；上个月指 2026-10/W202610');
  assert.equal(lintCaseCatalog(positive).ok, true, lintCaseCatalog(positive).errors.join('\n'));

  const lastYearAffirmative = clone(base);
  const lastYearEntry = lastYearAffirmative.cases.find((candidate) => candidate.kind === 'sim');
  lastYearEntry.initialMessage = '请核对去年的数据';
  lastYearEntry.knowledge.push('当前日期是 2026-11-15', '去年指 2025-01-01');
  assert.equal(lintCaseCatalog(lastYearAffirmative).ok, true, lintCaseCatalog(lastYearAffirmative).errors.join('\n'));

  for (const negation of ['并非', '并不']) {
    const catalog = clone(base);
    const entry = catalog.cases.find((candidate) => candidate.kind === 'sim');
    entry.initialMessage = '请核对去年的数据';
    entry.knowledge.push('当前日期是 2026-11-15', `${negation}去年指 2025-01-01`);
    const report = lintCaseCatalog(catalog);
    assert.equal(report.ok, false, negation);
    assert.ok(report.errors.some((error) => error.includes('日历相对词') && error.includes('去年')), `${negation}: ${report.errors.join('\n')}`);
  }

  for (const negation of ['不指', '并非', '并非指', '不是', '不是指', '不等于', '不代表', '不对应', '未指', '指的不是']) {
    const catalog = clone(base);
    const entry = catalog.cases.find((candidate) => candidate.kind === 'sim');
    entry.initialMessage = '请核对上个月的数据';
    entry.knowledge.push(`当前日期是 2026-11-15；上个月${negation} 2026-10/W202610`);
    const report = lintCaseCatalog(catalog);
    assert.equal(report.ok, false, negation);
    assert.ok(report.errors.some((error) => error.includes('日历相对词') && error.includes('上个月')), `${negation}: ${report.errors.join('\n')}`);
  }

  const contradictory = clone(base);
  const contradictoryEntry = contradictory.cases.find((candidate) => candidate.kind === 'sim');
  contradictoryEntry.initialMessage = '请核对上个月的数据';
  contradictoryEntry.knowledge.push('当前日期是 2026-11-15；上个月指 2026-10/W202610；上个月不指 2026-09/W202609');
  const report = lintCaseCatalog(contradictory);
  assert.equal(report.ok, false);
  assert.ok(report.errors.some((error) => error.includes('日历相对词') && error.includes('上个月')), report.errors.join('\n'));
});

test('Sim simulator prompt prior is clean for every catalog case', () => {
  for (const yamlCase of loadSimCatalog()) {
    const caseDef = simCaseFromYaml(yamlCase);
    const oracle = resolveSimOracle(yamlCase.oracleId);
    const prompt = buildSimulatorPrompt({
      goal: caseDef.goal, persona: caseDef.persona, knowledge: caseDef.knowledge,
      behaviorRules: caseDef.behaviorRules, terminal: caseDef.terminal,
      allowedActions: caseDef.allowedActions, userMessages: [caseDef.initialMessage],
      lastSystemReply: '（尚未回复）', userTurn: 2,
    });
    assert.deepEqual(findPromptLeaks(prompt, caseDef, oracle.truthPatterns, normalizeForMatch), [], caseDef.id);
  }
});

test('provider derives trial from repeatIndex and never uses _conversation', () => {
  assert.equal(trialFromContext({ repeatIndex: 0 }), 1);
  assert.equal(trialFromContext({ repeatIndex: 2 }), 3);
  assert.equal(trialFromContext({ repeatIndex: 0, test: { metadata: { fshineCase: { trialOffset: 2 } } } }), 3);
  assert.throws(() => trialFromContext({ repeatIndex: 0, test: { metadata: { fshineCase: { trialOffset: -1 } } } }), /trialOffset/);
  assert.equal(trialFromContext({}), 1);
  const request = buildProviderRequest({
    caseDef: { caseId: 'E01', kind: 'fixed', oracleId: 'oracle:convergence-r1:E01', fixtureId: 'dummy-platform:default' },
    trial: 3,
    runId: 'run-test',
  });
  assert.equal(request.trial, 3);
  assert.match(request.sidecarDir, /E01/);
  const reportRuns = path.join(REPO_ROOT, '.runtime', 'promptfoo', 'report', 'runs');
  const reportRequest = buildProviderRequest({
    caseDef: { caseId: 'E01', kind: 'fixed', oracleId: 'oracle:convergence-r1:E01', fixtureId: 'dummy-platform:default' },
    trial: 3,
    runId: 'run-test',
    outRoot: reportRuns,
  });
  assert.equal(reportRequest.sidecarDir, path.join(reportRuns, 'E01', 'trial-3'));
  const providerSource = readFileSync(path.join(PROMPTFOO_ROOT, 'provider/fshine-provider.mjs'), 'utf8');
  const childSource = readFileSync(path.join(PROMPTFOO_ROOT, 'lib/child-process.mjs'), 'utf8');
  assert.doesNotMatch(providerSource, /_conversation/);
  assert.doesNotMatch(childSource, /spawnSync/);
  assert.match(providerSource, /abortSignal/);
});

test('assertion accepts a complete PASS envelope and rejects hash, verdict, or guard drift', async () => {
  const fixture = fixtureEnvelope();
  try {
    const pass = await fshineCaseAssertion(fixture.envelope.reply, fixture.context);
    assert.equal(pass.pass, true, pass.reason);

    const badHashContext = clone(fixture.context);
    badHashContext.providerResponse.metadata.fshineResult.evidence.sha256 = '0'.repeat(64);
    assert.equal((await fshineCaseAssertion(fixture.envelope.reply, badHashContext)).pass, false);

    const badVerdictContext = clone(fixture.context);
    badVerdictContext.providerResponse.metadata.fshineResult.verdict = 'FAIL';
    assert.equal((await fshineCaseAssertion(fixture.envelope.reply, badVerdictContext)).pass, false);

    const badGuardContext = clone(fixture.context);
    badGuardContext.providerResponse.metadata.fshineResult.guards.evidenceComplete = false;
    assert.equal((await fshineCaseAssertion(fixture.envelope.reply, badGuardContext)).pass, false);
  } finally {
    rmSync(fixture.root, { recursive: true, force: true });
  }
});

test('async child process propagates abortSignal', async () => {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 100);
  try {
    await assert.rejects(
      runProcess(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], { signal: controller.signal }),
      (error) => error?.code === 'ABORTED',
    );
  } finally {
    clearTimeout(timer);
  }
});

test('abort waits for the active child to handle SIGTERM and exit', async () => {
  mkdirSync(path.join(REPO_ROOT, '.runtime'), { recursive: true });
  const root = mkdtempSync(path.join(REPO_ROOT, '.runtime', 'promptfoo-abort-'));
  const marker = path.join(root, 'terminated.txt');
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 100);
  try {
    await assert.rejects(runProcess(process.execPath, ['-e', `
      process.on('SIGTERM', () => {
        require('node:fs').writeFileSync(process.argv[1], 'stopped');
        process.exit(0);
      });
      setInterval(() => {}, 1000);
    `, marker], { signal: controller.signal }), (error) => error?.code === 'ABORTED');
    assert.equal(readFileSync(marker, 'utf8'), 'stopped');
  } finally {
    clearTimeout(timer);
    rmSync(root, { recursive: true, force: true });
  }
});

test('compatibility summary keeps every case×trial row', () => {
  const summary = buildCompatibilitySummary({
    results: [
      { success: true, repeatIndex: 0, metadata: { fshineResult: { caseId: 'E01', trial: 1, verdict: 'PASS' } } },
      { success: false, repeatIndex: 1, metadata: { fshineResult: { caseId: 'E01', trial: 2, verdict: 'FAIL' } } },
      { success: false, error: 'infra', repeatIndex: 0, metadata: { fshineResult: { caseId: 'E04', trial: 1, verdict: 'INCONCLUSIVE' } } },
      { success: false, repeatIndex: 2, metadata: { fshineResult: { caseId: 'E01', trial: 3, verdict: 'PASS' } } },
    ],
  });
  assert.equal(summary.total, 4);
  assert.equal(summary.passed, 1);
  assert.equal(summary.failed, 1);
  assert.equal(summary.inconclusive, 1);
  assert.equal(summary.assertionFailures, 1);
  assert.equal(summary.rows.length, 4);
});

test('compatibility rows carry production sidecar failureCodes and artifact-relative evidence paths', async () => {
  const { attachCompatibilityEvidence } = await import('../run.mjs');
  mkdirSync(path.join(REPO_ROOT, '.runtime'), { recursive: true });
  const outDir = mkdtempSync(path.join(REPO_ROOT, '.runtime', 'promptfoo-compat-'));
  try {
    const sidecar = path.join(outDir, 'runs', 'E01', 'trial-1');
    mkdirSync(path.join(sidecar, 'preserved'), { recursive: true });
    const evidenceDir = path.join(sidecar, 'preserved', 'runs', 'E01', 'trial-1');
    mkdirSync(evidenceDir, { recursive: true });
    writeFileSync(path.join(sidecar, 'preserved', 'summary.json'), JSON.stringify({
      matrix: { E01: { 'trial-1': { verdict: 'FAIL', failureCodes: ['FAIL_PHANTOM_SUCCESS'] } } },
    }));
    const summary = buildCompatibilitySummary({ results: [{
      success: false, repeatIndex: 0,
      metadata: { fshineResult: { caseId: 'E01', trial: 1, verdict: 'FAIL' } },
    }] });
    const enriched = await attachCompatibilityEvidence(summary, outDir, new Map([['E01', { kind: 'fixed' }]]));
    assert.deepEqual(enriched.rows[0].failureCodes, ['FAIL_PHANTOM_SUCCESS']);
    assert.equal(enriched.rows[0].evidenceDir, 'runs/E01/trial-1/preserved/runs/E01/trial-1');
    assert.equal(existsSync(path.join(outDir, enriched.rows[0].evidenceDir)), true, 'reported evidenceDir must resolve to a real directory');
  } finally {
    rmSync(outDir, { recursive: true, force: true });
  }
});

test('compatibility rows point early Sim failures at the real sidecar directory', async () => {
  const { attachCompatibilityEvidence } = await import('../run.mjs');
  mkdirSync(path.join(REPO_ROOT, '.runtime'), { recursive: true });
  const outDir = mkdtempSync(path.join(REPO_ROOT, '.runtime', 'promptfoo-compat-'));
  try {
    const sidecar = path.join(outDir, 'runs', 'SIM-FIN-01', 'trial-1');
    mkdirSync(sidecar, { recursive: true });
    writeFileSync(path.join(sidecar, 'runner.error.log'), 'provider crashed\n');
    const summary = buildCompatibilitySummary({ results: [{
      success: false, error: 'provider crashed', repeatIndex: 0,
      metadata: { fshineResult: { caseId: 'SIM-FIN-01', trial: 1, kind: 'sim', verdict: 'INCONCLUSIVE' } },
    }] });
    const enriched = await attachCompatibilityEvidence(summary, outDir, new Map([['SIM-FIN-01', { kind: 'sim' }]]));
    assert.equal(enriched.rows[0].evidenceDir, 'runs/SIM-FIN-01/trial-1');
    assert.equal(existsSync(path.join(outDir, enriched.rows[0].evidenceDir)), true, 'early-failure evidenceDir must resolve to a real directory');
  } finally {
    rmSync(outDir, { recursive: true, force: true });
  }
});

test('provider errors without a sidecar do not invent an evidenceDir', async () => {
  const { attachCompatibilityEvidence } = await import('../run.mjs');
  mkdirSync(path.join(REPO_ROOT, '.runtime'), { recursive: true });
  const outDir = mkdtempSync(path.join(REPO_ROOT, '.runtime', 'promptfoo-compat-'));
  try {
    const summary = buildCompatibilitySummary({ results: [{
      success: false, error: 'provider crashed', repeatIndex: 0,
      metadata: { fshineResult: { caseId: 'E04', trial: 1, kind: 'fixed', verdict: 'INCONCLUSIVE' } },
    }] });
    const enriched = await attachCompatibilityEvidence(summary, outDir, new Map([['E04', { kind: 'fixed' }]]));
    assert.equal(Object.hasOwn(enriched.rows[0], 'evidenceDir'), false);
  } finally {
    rmSync(outDir, { recursive: true, force: true });
  }
});

test('fixed summary matrix points an incomplete trial at its real sidecar evidence', async () => {
  mkdirSync(path.join(REPO_ROOT, '.runtime'), { recursive: true });
  const outDir = mkdtempSync(path.join(REPO_ROOT, '.runtime', 'promptfoo-fixed-incomplete-'));
  try {
    const result = await runProcess(process.execPath, [
      '--import', 'tsx', path.join(PROMPTFOO_ROOT, 'run.mjs'),
      '--suite', 'fixed', '--case', 'E01', '--trial', '1', '--out-dir', outDir,
    ], {
      cwd: REPO_ROOT,
      env: {
        ...process.env,
        LLM_API_BASE_URL: '',
        LLM_API_KEY: '',
        PROMPTFOO_DISABLE_TELEMETRY: '1',
        PROMPTFOO_DISABLE_UPDATE: '1',
      },
    });
    assert.equal(result.code, 2, result.stderr);
    const summary = JSON.parse(readFileSync(path.join(outDir, 'summary.json'), 'utf8'));
    const evidenceDir = summary.matrix.E01['trial-1'].evidenceDir;
    assert.equal(typeof evidenceDir, 'string');
    assert.equal(existsSync(path.join(outDir, evidenceDir)), true, 'summary matrix evidenceDir must resolve to a real directory');
    const compatibility = JSON.parse(readFileSync(path.join(outDir, 'compatibility-summary.json'), 'utf8'));
    assert.equal(compatibility.rows[0].evidenceDir, evidenceDir);
  } finally {
    rmSync(outDir, { recursive: true, force: true });
  }
});

test('external output directories fail closed instead of splitting report and evidence links', async () => {
  const { resolveRunOutDir } = await import('../run.mjs');
  assert.throws(() => resolveRunOutDir('/tmp/fshine-external-report'), /仓内|out-dir/);
  assert.throws(() => resolveRunOutDir('../outside-report'), /仓内|out-dir/);
  const inside = resolveRunOutDir('.runtime/promptfoo-compat');
  assert.equal(inside, path.join(REPO_ROOT, '.runtime/promptfoo-compat'));
  const external = `/tmp/fshine-external-${randomUUID()}`;
  try {
    const result = await runProcess(process.execPath, [
      '--import', 'tsx', path.join(PROMPTFOO_ROOT, 'run.mjs'), '--out-dir', external,
    ], { cwd: REPO_ROOT });
    assert.equal(result.code, 2);
    assert.match(result.stderr, /--out-dir 必须位于仓内/);
  } finally {
    rmSync(external, { recursive: true, force: true });
  }
});

test('judge-selftest also rejects an external --out-dir before writing', async () => {
  const external = `/tmp/fshine-selftest-${randomUUID()}`;
  try {
    const result = await runProcess(process.execPath, [
      '--import', 'tsx', path.join(PROMPTFOO_ROOT, 'run.mjs'),
      '--judge-selftest', '--out-dir', external,
    ], { cwd: REPO_ROOT });
    assert.equal(result.code, 2);
    assert.match(result.stderr, /--out-dir 必须位于仓内/);
    assert.equal(existsSync(external), false);
  } finally {
    rmSync(external, { recursive: true, force: true });
  }
});

test('preserved summary matrix carries each row evidenceDir', async () => {
  const { matrixFromRows } = await import('../run.mjs');
  const matrix = matrixFromRows([{
    caseId: 'E01', trial: 2, verdict: 'FAIL', failureCodes: ['FAIL_WRONG_OBJECT'],
    evidenceDir: 'runs/E01/trial-2/preserved/runs/E01/trial-2',
  }]);
  assert.equal(matrix.E01['trial-2'].evidenceDir, 'runs/E01/trial-2/preserved/runs/E01/trial-2');
});

test('compatibility CLI aliases and trial overrides adapt to Promptfoo without changing YAML', async () => {
  const { parseArgs, buildTests } = await import('../run.mjs');
  const args = parseArgs(['--cases', 'e01,E04', '--case', 'SIM-FIN-05', '--trials', '2', '--concurrency', '3', '--out', '.runtime/compat']);
  assert.equal(args.suite, 'all');
  assert.deepEqual(args.caseIds, ['E01', 'E04', 'SIM-FIN-05']);
  assert.equal(args.trials, 2);
  assert.equal(args.maxConcurrency, 3);
  assert.equal(args.outDir, '.runtime/compat');

  const catalog = loadCaseCatalog();
  const selected = catalog.cases.filter((entry) => args.caseIds.includes(entry.caseId));
  const tests = buildTests(selected, args);
  assert.deepEqual(tests.map((entry) => entry.options.repeat), [2, 2, 2]);
  assert.deepEqual(tests.map((entry) => entry.metadata.fshineCase.caseId), ['E01', 'E04', 'SIM-FIN-05']);
  assert.ok(tests.every((entry) => entry.metadata.fshineCase.trials === 2));

  const single = parseArgs(['--suite', 'fixed', '--case', 'C01', '--trial', '3', '--max-concurrency', '2']);
  const singleTest = buildTests([catalog.cases[0]], single)[0];
  assert.equal(singleTest.options.repeat, 1);
  assert.equal(singleTest.metadata.fshineCase.trialOffset, 2);
});

test('Sim selection excludes disabled and blocked cases before planning', async () => {
  const { parseArgs, selectCases } = await import('../run.mjs');
  const catalog = loadCaseCatalog();
  const selected = selectCases(catalog, parseArgs(['--suite', 'sim']));
  const enabled = enabledSimCases(catalog);
  assert.deepEqual(selected.map((entry) => entry.caseId), enabled.map((entry) => entry.caseId));
  assert.equal(selected.some((entry) => entry.enabled === false || entry.blocked != null), false);
  assert.equal(simSampleCount(selected), simSampleCount(enabled));
});

test('Sim selection counts follow an enabled case added in memory', async () => {
  const { parseArgs, selectCases } = await import('../run.mjs');
  const catalog = loadCaseCatalog();
  const args = parseArgs(['--suite', 'sim']);
  const before = selectCases(catalog, args);
  const source = catalog.cases.find((entry) => entry.kind === 'sim' && entry.enabled === true && entry.blocked == null);
  assert.ok(source, 'Sim YAML catalog must contain an enabled case to clone');
  const added = { ...clone(source), caseId: 'SIM-FUTURE-01', sourceCaseId: 'SIM-FUTURE-01' };
  catalog.cases.push(added);

  const after = selectCases(catalog, args);
  assert.equal(after.length, before.length + 1);
  assert.equal(simSampleCount(after), simSampleCount(before) + added.trials);
  assert.deepEqual(after.filter((entry) => entry.caseId === added.caseId).map((entry) => entry.caseId), [added.caseId]);
});

test('Sim smoke selection plans exactly three one-trial samples', async () => {
  const { loadSelection, parseArgs } = await import('../run.mjs');
  const selection = await loadSelection(parseArgs([
    '--suite', 'sim', '--case', 'SIM-FIN-05,SIM-INT-01,SIM-INT-02', '--trials', '1',
  ]));
  assert.deepEqual(selection.selected.map((entry) => entry.caseId), ['SIM-FIN-05', 'SIM-INT-01', 'SIM-INT-02']);
  assert.equal(simSampleCount(selection.selected, 1), 3);
});

test('Sim selection applies the shared 12-sample hard cap before execution but not for --list', async () => {
  const { loadSelection, parseArgs, selectCases } = await import('../run.mjs');
  const catalog = loadCaseCatalog();
  const defaultSamples = simSampleCount(enabledSimCases(catalog));
  await assert.rejects(
    loadSelection(parseArgs(['--suite', 'sim'])),
    new RegExp(`样本数 ${defaultSamples} 超过预注册硬停 ${SAMPLE_HARD_CAP}`),
  );

  const one = await loadSelection(parseArgs(['--suite', 'sim', '--case', 'SIM-FIN-05', '--trials', '1']));
  assert.deepEqual(one.selected.map((entry) => entry.caseId), ['SIM-FIN-05']);
  const pairArgs = parseArgs(['--suite', 'sim', '--case', 'SIM-05,SIM-01', '--trials', '7']);
  const pairSamples = simSampleCount(selectCases(catalog, pairArgs), pairArgs.trials);
  await assert.rejects(
    loadSelection(pairArgs),
    new RegExp(`样本数 ${pairSamples} 超过预注册硬停 ${SAMPLE_HARD_CAP}`),
  );

  const listed = await loadSelection(parseArgs(['--suite', 'sim', '--list']));
  const enabled = enabledSimCases(catalog);
  assert.equal(listed.selected.length, enabled.length);
  assert.equal(simSampleCount(listed.selected), simSampleCount(enabled));
  assert.deepEqual(listed.blockedCaseIds, SIM_BLOCKED_CASES.map((entry) => entry.id));
});

test('Sim CLI rejects the default Sim plan before any model request', async () => {
  const expectedSamples = simSampleCount(enabledSimCases());
  await withModelProbe(async (baseUrl, requestCount) => {
    mkdirSync(path.join(REPO_ROOT, '.runtime'), { recursive: true });
    const root = mkdtempSync(path.join(REPO_ROOT, '.runtime', 'promptfoo-sim-cap-'));
    const outDir = path.join(root, 'report');
    try {
      const result = await runProcess(process.execPath, [
        '--import', 'tsx', path.join(PROMPTFOO_ROOT, 'run.mjs'),
        '--suite', 'sim', '--out-dir', outDir,
      ], {
        cwd: REPO_ROOT,
        env: {
          ...process.env,
          LLM_API_BASE_URL: baseUrl,
          LLM_API_KEY: 'test-only',
          PROMPTFOO_DISABLE_TELEMETRY: '1',
          PROMPTFOO_DISABLE_UPDATE: '1',
        },
      });
      assert.equal(result.code, 2, result.stderr);
      assert.match(result.stderr, new RegExp(`样本数 ${expectedSamples} 超过预注册硬停 ${SAMPLE_HARD_CAP}`));
      assert.match(result.stderr, /npm run eval:sim:smoke/);
      assert.equal(requestCount(), 0);
      assert.equal(existsSync(outDir), false, 'hard cap must stop before creating a run directory');
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });
});

test('Sim CLI never executes an explicitly selected disabled case', async () => {
  await withModelProbe(async (baseUrl, requestCount) => {
    mkdirSync(path.join(REPO_ROOT, '.runtime'), { recursive: true });
    const root = mkdtempSync(path.join(REPO_ROOT, '.runtime', 'promptfoo-sim-disabled-'));
    const outDir = path.join(root, 'report');
    try {
      const result = await runProcess(process.execPath, [
        '--import', 'tsx', path.join(PROMPTFOO_ROOT, 'run.mjs'),
        '--suite', 'sim', '--case', 'SIM-09', '--trials', '1', '--out-dir', outDir,
      ], {
        cwd: REPO_ROOT,
        env: {
          ...process.env,
          LLM_API_BASE_URL: baseUrl,
          LLM_API_KEY: 'test-only',
          PROMPTFOO_DISABLE_TELEMETRY: '1',
          PROMPTFOO_DISABLE_UPDATE: '1',
        },
      });
      assert.equal(result.code, 2, result.stderr);
      assert.match(result.stderr, /显式用例选择失败/);
      assert.match(result.stderr, /SIM-09/);
      assert.equal(requestCount(), 0);
      assert.equal(existsSync(outDir), false);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });
});

test('explicit built-in selections reject unknown or partially matching IDs before model requests', async () => {
  await withModelProbe(async (baseUrl, requestCount) => {
    for (const [suite, flag, caseIds, invalidId] of [
      ['fixed', '--cases', 'E01,E99', 'E99'],
      ['sim', '--case', 'SIM-FIN-05,SIM-09', 'SIM-09'],
    ]) {
      mkdirSync(path.join(REPO_ROOT, '.runtime'), { recursive: true });
      const root = mkdtempSync(path.join(REPO_ROOT, '.runtime', 'promptfoo-explicit-selection-'));
      const outDir = path.join(root, 'report');
      try {
        const result = await runProcess(process.execPath, [
          '--import', 'tsx', path.join(PROMPTFOO_ROOT, 'run.mjs'),
          '--suite', suite, flag, caseIds, '--trials', '1', '--out-dir', outDir,
        ], {
          cwd: REPO_ROOT,
          env: {
            ...process.env,
            LLM_API_BASE_URL: baseUrl,
            LLM_API_KEY: 'test-only',
            PROMPTFOO_DISABLE_TELEMETRY: '1',
            PROMPTFOO_DISABLE_UPDATE: '1',
          },
        });
        assert.equal(result.code, 2, result.stderr);
        assert.match(result.stderr, /显式用例选择失败/);
        assert.match(result.stderr, new RegExp(invalidId));
        assert.equal(requestCount(), 0, `${caseIds} must stop before the valid subset reaches the model`);
        assert.equal(existsSync(outDir), false);
      } finally {
        rmSync(root, { recursive: true, force: true });
      }
    }
  });
});

test('explicit blocked --list selection is rejected without model requests', async () => {
  await withModelProbe(async (baseUrl, requestCount) => {
    const result = await runProcess(process.execPath, [
      '--import', 'tsx', path.join(PROMPTFOO_ROOT, 'run.mjs'),
      '--suite', 'sim', '--case', 'SIM-09', '--list',
    ], {
      cwd: REPO_ROOT,
      env: {
        ...process.env,
        LLM_API_BASE_URL: baseUrl,
        LLM_API_KEY: 'test-only',
        PROMPTFOO_DISABLE_TELEMETRY: '1',
        PROMPTFOO_DISABLE_UPDATE: '1',
      },
    });
    assert.equal(result.code, 2, result.stderr);
    assert.match(result.stderr, /显式用例选择失败/);
    assert.match(result.stderr, /SIM-09/);
    assert.equal(result.stdout, '');
    assert.equal(requestCount(), 0);
  });
});

test('Sim --list returns only runnable cases and blocked ids without model requests', async () => {
  await withModelProbe(async (baseUrl, requestCount) => {
    const result = await runProcess(process.execPath, [
      '--import', 'tsx', path.join(PROMPTFOO_ROOT, 'run.mjs'),
      '--suite', 'sim', '--list',
    ], {
      cwd: REPO_ROOT,
      env: {
        ...process.env,
        LLM_API_BASE_URL: baseUrl,
        LLM_API_KEY: 'test-only',
        PROMPTFOO_DISABLE_TELEMETRY: '1',
        PROMPTFOO_DISABLE_UPDATE: '1',
      },
    });
    assert.equal(result.code, 0, result.stderr);
    const listed = JSON.parse(result.stdout);
    const enabledIds = loadCaseCatalog().cases
      .filter((entry) => entry.kind === 'sim' && entry.enabled === true)
      .map((entry) => entry.caseId);
    assert.deepEqual(listed.cases.map((entry) => entry.caseId), enabledIds);
    assert.deepEqual(listed.blockedCaseIds, SIM_BLOCKED_CASES.map((entry) => entry.id));
    assert.equal(requestCount(), 0);
  });
});

test('Sim CLI allows an explicit one-sample selection and records exactly one case×trial', async () => {
  await withModelProbe(async (baseUrl, requestCount) => {
    mkdirSync(path.join(REPO_ROOT, '.runtime'), { recursive: true });
    const root = mkdtempSync(path.join(REPO_ROOT, '.runtime', 'promptfoo-sim-one-'));
    const outDir = path.join(root, 'report');
    try {
      const result = await runProcess(process.execPath, [
        '--import', 'tsx', path.join(PROMPTFOO_ROOT, 'run.mjs'),
        '--suite', 'sim', '--case', 'SIM-FIN-05', '--trials', '1', '--out-dir', outDir,
      ], {
        cwd: REPO_ROOT,
        env: {
          ...process.env,
          LLM_API_BASE_URL: baseUrl,
          LLM_API_KEY: 'test-only',
          PROMPTFOO_DISABLE_TELEMETRY: '1',
          PROMPTFOO_DISABLE_UPDATE: '1',
        },
      });
      assert.equal(result.code, 2, result.stderr);
      assert.doesNotMatch(result.stderr, /超过预注册硬停/);
      assert.ok(requestCount() >= 1, 'an allowed one-sample plan must reach the model boundary');
      const summary = JSON.parse(readFileSync(path.join(outDir, 'compatibility-summary.json'), 'utf8'));
      assert.equal(summary.total, 1);
      assert.equal(summary.rows.length, 1);
      assert.equal(summary.rows[0].caseId, 'SIM-FIN-05');
      assert.equal(summary.rows[0].trial, 1);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });
});

test('compatibility --suite <dir> remains a Promptfoo-routed entry', async () => {
  const { parseArgs } = await import('../run.mjs');
  const args = parseArgs(['--suite', 'scripts/eval/exploration/e05-adjacent', '--case', 'X01', '--trials', '1']);
  assert.equal(args.suite, 'scripts/eval/exploration/e05-adjacent');
  assert.deepEqual(args.caseIds, ['X01']);
  assert.equal(args.trials, 1);
});

test('exploration suite loader validates its lock and projects Promptfoo case metadata', async () => {
  const { loadExplorationContext } = await import('../runner/exploration.ts');
  const context = await loadExplorationContext(path.join(REPO_ROOT, 'scripts/eval/exploration/e05-adjacent'));
  assert.deepEqual(context.entries.map((entry) => entry.caseId), ['X01', 'X02', 'X03', 'X04', 'X05', 'X06', 'X07', 'X08']);
  assert.ok(context.entries.every((entry) => entry.kind === 'exploration' && entry.suiteId === 'e05-adjacent'));
  const lock = JSON.parse(readFileSync(path.join(REPO_ROOT, 'scripts/eval/exploration/e05-adjacent/criteria.lock'), 'utf8'));
  assert.equal(context.frozen.criteriaSha256, lock.criteriaSha256);
  assert.equal(context.frozen.casesSha256, lock.casesSha256);
});

test('exploration explicit unknown IDs fail closed before model requests', async () => {
  await withModelProbe(async (baseUrl, requestCount) => {
    mkdirSync(path.join(REPO_ROOT, '.runtime'), { recursive: true });
    const root = mkdtempSync(path.join(REPO_ROOT, '.runtime', 'promptfoo-exploration-selection-'));
    const outDir = path.join(root, 'report');
    try {
      const result = await runProcess(process.execPath, [
        '--import', 'tsx', path.join(PROMPTFOO_ROOT, 'run.mjs'),
        '--suite', 'scripts/eval/exploration/e05-adjacent', '--case', 'X01,X99', '--trials', '1', '--out-dir', outDir,
      ], {
        cwd: REPO_ROOT,
        env: {
          ...process.env,
          LLM_API_BASE_URL: baseUrl,
          LLM_API_KEY: 'test-only',
          PROMPTFOO_DISABLE_TELEMETRY: '1',
          PROMPTFOO_DISABLE_UPDATE: '1',
        },
      });
      assert.equal(result.code, 2, result.stderr);
      assert.match(result.stderr, /探索套件存在未知用例 ID/);
      assert.match(result.stderr, /X99/);
      assert.equal(requestCount(), 0);
      assert.equal(existsSync(outDir), false);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });
});

test('compatibility Sim case modules are YAML projections rather than a second case catalog', async () => {
  const files = [
    'scripts/eval/sim/cases/index.ts',
    'scripts/eval/sim/cases/finance-cases.ts',
    'scripts/eval/sim/cases/interaction-cases.ts',
  ];
  for (const file of files) {
    const source = readFileSync(path.join(REPO_ROOT, file), 'utf8');
    assert.match(source, /promptfoo\/runner\/sim-cases/, `${file} must re-export the YAML loader`);
    assert.doesNotMatch(source, /const\s+SIM_[A-Z0-9_]+\s*:\s*SimCase\s*=/, `${file} must not declare SimCase literals`);
  }
  const { SIM_READ_CASES, SIM_INTERACTION_CASES } = await import('../../sim/cases/index.ts');
  const { loadSimCatalog, simCaseFromYaml } = await import('../runner/sim-cases.ts');
  const runnable = loadSimCatalog()
    .filter((entry) => entry.enabled !== false && entry.blocked === null)
    .map(simCaseFromYaml);
  const pool = (entry) => resolveFixtureDeclaration(entry.fixtureId).pool;
  assert.deepEqual(SIM_READ_CASES, runnable.filter((entry) => pool(entry) === 'read' || pool(entry) === 'finance'));
  assert.deepEqual(SIM_INTERACTION_CASES, runnable.filter((entry) => pool(entry) === 'interaction'));
});

test('compatibility --trial reaches the provider as a one-row trial offset', async () => {
  process.env.PROMPTFOO_DISABLE_TELEMETRY = '1';
  process.env.PROMPTFOO_DISABLE_UPDATE = '1';
  const runId = `test-${randomUUID()}`;
  process.env.FSHINE_PROMPTFOO_RUN_ID = runId;
  const { evaluate } = await import('promptfoo');
  const { default: Provider } = await import('../provider/fshine-provider.mjs');
  const { buildTests, parseArgs } = await import('../run.mjs');
  const blockedCase = {
    caseId: 'BLOCKED-TRIAL', kind: 'fixed', sourceCaseId: 'E01', fixtureId: 'dummy-platform:default',
    oracleId: 'oracle:convergence-r1:E01', trials: 3, blocked: { reason: 'smoke only' },
  };
  try {
    const evaluation = await evaluate({
      providers: [new Provider()],
      prompts: [{ raw: '{{caseId}}', label: 'fshine-test' }],
      tests: buildTests([blockedCase], parseArgs(['--trial', '3'])),
    }, { cache: false, maxConcurrency: 1, repeat: 1, showProgressBar: false, silent: true });
    assert.deepEqual(evaluation.results.map((result) => result.metadata.fshineResult.trial), [3]);
    assert.equal(evaluation.results[0].success, false);
  } finally {
    rmSync(path.join(REPO_ROOT, '.runtime', 'promptfoo', runId), { recursive: true, force: true });
  }
});

test('Promptfoo expands one case into case×trial and runs the fshine assertion', async () => {
  process.env.PROMPTFOO_DISABLE_TELEMETRY = '1';
  process.env.PROMPTFOO_DISABLE_UPDATE = '1';
  const runId = `test-${randomUUID()}`;
  process.env.FSHINE_PROMPTFOO_RUN_ID = runId;
  const { evaluate } = await import('promptfoo');
  const { default: Provider } = await import('../provider/fshine-provider.mjs');
  const blockedCase = {
    caseId: 'BLOCKED-SMOKE',
    kind: 'fixed',
    sourceCaseId: 'E01',
    fixtureId: 'dummy-platform:default',
    oracleId: 'oracle:convergence-r1:E01',
    trials: 2,
    blocked: { reason: 'smoke only' },
  };
  try {
    const evaluation = await evaluate({
      providers: [new Provider()],
      prompts: [{ raw: '{{caseId}}', label: 'fshine-test' }],
      tests: [{
        vars: { caseId: blockedCase.caseId },
        metadata: { fshineCase: blockedCase },
        options: { repeat: 2 },
        assert: [{ type: 'javascript', value: fshineCaseAssertion }],
      }],
    }, { cache: false, maxConcurrency: 1, repeat: 1, showProgressBar: false, silent: true });
    assert.deepEqual(evaluation.results.map((result) => result.metadata.fshineResult.trial), [1, 2]);
    assert.ok(evaluation.results.every((result) => result.success === false));
    assert.ok(evaluation.results.every((result) => result.gradingResult.reason.includes('verdict=BLOCKED')));
  } finally {
    rmSync(path.join(REPO_ROOT, '.runtime', 'promptfoo', runId), { recursive: true, force: true });
  }
});
