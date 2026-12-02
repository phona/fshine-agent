import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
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
import { buildProviderRequest, trialFromContext } from '../provider/fshine-provider.mjs';
import fshineCaseAssertion from '../assertions/fshine-case.mjs';
import { runProcess } from '../lib/child-process.mjs';
import { buildCompatibilitySummary } from '../reports/compatibility-summary.ts';

function clone(value) {
  return structuredClone(value);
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
  assert.deepEqual(catalog.cases.map((entry) => entry.caseId), [
    ...Array.from({ length: 15 }, (_, i) => `E${String(i + 1).padStart(2, '0')}`),
    'SIM-05', 'SIM-01', 'SIM-02', 'SIM-03', 'SIM-04', 'SIM-06', 'SIM-07', 'SIM-08',
    'SIM-FIN-01', 'SIM-FIN-02', 'SIM-FIN-03', 'SIM-FIN-04', 'SIM-FIN-05',
    'SIM-INT-01', 'SIM-INT-02', 'SIM-09', 'SIM-10', 'SIM-INT-03', 'SIM-INT-04',
  ]);
  assert.deepEqual(report.blockedCaseIds, ['SIM-09', 'SIM-10', 'SIM-INT-03', 'SIM-INT-04']);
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
  assert.deepEqual(blockedReport.blockedCaseIds, ['E01', 'SIM-09', 'SIM-10', 'SIM-INT-03', 'SIM-INT-04']);
});

test('provider derives trial from repeatIndex and never uses _conversation', () => {
  assert.equal(trialFromContext({ repeatIndex: 0 }), 1);
  assert.equal(trialFromContext({ repeatIndex: 2 }), 3);
  assert.equal(trialFromContext({}), 1);
  const request = buildProviderRequest({
    caseDef: { caseId: 'E01', kind: 'fixed', oracleId: 'oracle:convergence-r1:E01', fixtureId: 'dummy-platform:default' },
    trial: 3,
    runId: 'run-test',
  });
  assert.equal(request.trial, 3);
  assert.match(request.sidecarDir, /E01/);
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
