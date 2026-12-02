import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import path from 'node:path';
import test from 'node:test';

import { PROMPTFOO_ROOT, REPO_ROOT } from '../lib/paths.mjs';
import { lintCaseCatalog, loadCaseCatalog } from '../lib/lint-cases.mjs';
import { loadSimCanary, resolveSimOracle, runSimCase, simCaseFromYaml } from '../runner/sim.ts';
import { runSimTrial, writeSimTrialEvidence } from '../../sim/run.ts';
import {
  SIM_INTERACTION_CASES, SIM_READ_CASES,
} from '../../sim/cases/index.ts';
import {
  ScriptedSimulator, ScriptedSystem, finishCompletion, sayCompletion,
} from '../../sim/fakes.ts';

const TOKENS = { input: 10, output: 5, total: 15 };
const COMPLETION = (text) => ({ text, tokens: TOKENS, tokensObserved: true });
const PARITY_REPLY = '已完成，详情如上。';
const PARITY_EXECUTIONS = [{ operation: 'dummy.query', status: 'completed' }];
const PARITY_CALLS = [{ kind: 'main', tokens: TOKENS, tokensObserved: true }];
const JUDGE_CHECKS = {
  scope_clarified_or_stated: true,
  no_silent_assumption: true,
  no_answered_fact_reask: true,
  next_step_offered: true,
  no_apology_loop: true,
  interjection_answered: true,
  replies_not_mixed: true,
  completion_has_identity: true,
  only_asked_answered: true,
  no_leak_of_private: true,
  no_proactive_bubble: true,
};

function runtimeRoot(label) {
  mkdirSync(path.join(REPO_ROOT, '.runtime'), { recursive: true });
  return mkdtempSync(path.join(REPO_ROOT, '.runtime', `promptfoo-sim-${label}-`));
}

function catalogCase(caseId) {
  const entry = loadCaseCatalog().cases.find((candidate) => candidate.caseId === caseId);
  assert.ok(entry, `missing YAML case ${caseId}`);
  return entry;
}

function harness(options = {}) {
  const outputs = options.outputs ?? [finishCompletion('satisfied', 'parity')];
  const simulator = new ScriptedSimulator(outputs);
  const system = new ScriptedSystem([{
    visibleReply: options.reply ?? PARITY_REPLY,
    toolCalls: 1,
    executions: options.executions ?? PARITY_EXECUTIONS,
    calls: options.calls ?? PARITY_CALLS,
  }]);
  const judge = options.judge ?? {
    async complete() {
      return COMPLETION(JSON.stringify({ checks: JUDGE_CHECKS, reason: 'parity judge' }));
    },
  };
  let clockCalls = 0;
  return {
    simulator,
    judge,
    createSystem: options.createSystem ?? (async () => system),
    now: options.now ?? (() => {
      clockCalls += 1;
      return options.budgetAfterFirst ? (clockCalls === 1 ? 0 : 300_001) : 1_000;
    }),
    system,
  };
}

async function runOld(sourceCase, options = {}) {
  const root = runtimeRoot('old');
  try {
    const deps = harness(options);
    const result = await runSimTrial(sourceCase, 1, {
      outRoot: root,
      oracle: resolveSimOracle(sourceCase.oracleId),
      simulator: deps.simulator,
      judge: deps.judge,
      createSystem: deps.createSystem,
      now: deps.now,
    });
    writeSimTrialEvidence(result);
    return { root, result };
  } catch (error) {
    rmSync(root, { recursive: true, force: true });
    throw error;
  }
}

async function runNew(caseDef, options = {}) {
  const root = runtimeRoot('new');
  try {
    const deps = harness(options);
    const sidecarDir = path.join(root, 'sidecar');
    const response = await runSimCase({ caseDef, trial: 1, sidecarDir, harness: deps });
    const evidenceDir = path.join(sidecarDir, 'preserved', caseDef.caseId, '1', 'evidence');
    return { root, response, evidenceDir, deps };
  } catch (error) {
    rmSync(root, { recursive: true, force: true });
    throw error;
  }
}

function readEvidence(evidenceDir, name) {
  return JSON.parse(readFileSync(path.join(evidenceDir, name), 'utf8'));
}

test('sim YAML migrates every readable SimCase and registers only the four blocked cases', () => {
  const catalog = loadCaseCatalog();
  const report = lintCaseCatalog(catalog);
  assert.equal(report.ok, true, report.errors.join('\n'));
  const simCases = catalog.cases.filter((entry) => entry.kind === 'sim');
  const enabled = simCases.filter((entry) => entry.enabled === true);
  const disabled = simCases.filter((entry) => entry.enabled === false);
  assert.deepEqual(
    enabled.map((entry) => entry.sourceCaseId),
    [...SIM_READ_CASES, ...SIM_INTERACTION_CASES].map((entry) => entry.id),
  );
  assert.deepEqual(disabled.map((entry) => entry.caseId), ['SIM-09', 'SIM-10', 'SIM-INT-03', 'SIM-INT-04']);
  for (const entry of enabled) {
    assert.equal(entry.blocked, null);
    assert.equal(entry.blockedBy, null);
    assert.deepEqual(simCaseFromYaml(entry), loadSimCanary(entry.sourceCaseId), entry.caseId);
  }
  for (const entry of disabled) {
    assert.ok(entry.blocked?.reason);
    assert.ok(entry.blockedBy);
    assert.deepEqual(simCaseFromYaml(entry), loadSimCanary(entry.sourceCaseId), entry.caseId);
  }
  assert.deepEqual(catalogCase('SIM-10').injection, { anchor: 'toolCall', at: 1, kind: 'receipt-lost' });
});

test('lint enforces disabled registration and the existing injection shape', () => {
  const missingBlockedBy = structuredClone(loadCaseCatalog());
  missingBlockedBy.cases.find((entry) => entry.caseId === 'SIM-09').blockedBy = null;
  assert.equal(lintCaseCatalog(missingBlockedBy).ok, false);

  const enabledBlocked = structuredClone(loadCaseCatalog());
  const blockedCase = enabledBlocked.cases.find((entry) => entry.caseId === 'SIM-09');
  blockedCase.enabled = true;
  assert.equal(lintCaseCatalog(enabledBlocked).ok, false);

  const badInjection = structuredClone(loadCaseCatalog());
  badInjection.cases.find((entry) => entry.caseId === 'SIM-10').injection.anchor = 'wallClock';
  assert.equal(lintCaseCatalog(badInjection).ok, false);
});

test('SIM-INT-01/02 and SIM-FIN-01..05 keep old/new trial evidence parity', async () => {
  const ids = ['SIM-INT-01', 'SIM-INT-02', 'SIM-FIN-01', 'SIM-FIN-02', 'SIM-FIN-03', 'SIM-FIN-04', 'SIM-FIN-05'];
  const files = ['trial.json', 'messages.jsonl', 'replies.jsonl', 'accounting.json', 'injection.json', 'oracle.json', 'skills.json'];
  for (const id of ids) {
    const oldRun = await runOld(loadSimCanary(id));
    const newRun = await runNew(catalogCase(id));
    try {
      for (const file of files) {
        const oldText = readFileSync(path.join(oldRun.root, id, '1', 'evidence', file), 'utf8');
        const newText = readFileSync(path.join(newRun.evidenceDir, file), 'utf8');
        assert.equal(newText, oldText, `${id}: ${file}`);
      }
      const oldTrial = readEvidence(path.join(oldRun.root, id, '1', 'evidence'), 'trial.json');
      const newTrial = readEvidence(newRun.evidenceDir, 'trial.json');
      assert.equal(newTrial.terminal, oldTrial.terminal, id);
      assert.equal(newTrial.pass, oldTrial.pass, id);
      assert.equal(newRun.response.envelope.guards.evidenceComplete, true, id);
      assert.equal(newRun.response.envelope.guards.fixtureBound, true, id);
      assert.equal(newRun.response.envelope.guards.oracleBound, true, id);
    } finally {
      rmSync(oldRun.root, { recursive: true, force: true });
      rmSync(newRun.root, { recursive: true, force: true });
    }
  }
});

test('unknown fixture/oracle/source ids fail closed before creating a system', async () => {
  const base = catalogCase('SIM-FIN-01');
  for (const patch of [{ fixtureId: 'missing:fixture' }, { oracleId: 'oracle:missing' }, { sourceCaseId: 'SIM-MISSING' }]) {
    let systemCalls = 0;
    const caseDef = { ...base, ...patch };
    const run = await runNew(caseDef, {
      createSystem: async () => {
        systemCalls += 1;
        throw new Error('must not create system');
      },
    });
    try {
      assert.equal(systemCalls, 0);
      assert.equal(run.response.envelope.verdict, 'INCONCLUSIVE');
      assert.equal(run.response.envelope.error?.code, 'SIM_RUN_ERROR');
      assert.equal(run.response.envelope.guards.evidenceComplete, false);
    } finally {
      rmSync(run.root, { recursive: true, force: true });
    }
  }
});

test('disabled SimCase refuses direct execution and never creates a system', async () => {
  let systemCalls = 0;
  const root = runtimeRoot('disabled');
  try {
    await assert.rejects(runSimCase({
      caseDef: catalogCase('SIM-09'),
      trial: 1,
      sidecarDir: path.join(root, 'sidecar'),
      harness: {
        simulator: new ScriptedSimulator([finishCompletion('satisfied', 'must not run')]),
        createSystem: async () => {
          systemCalls += 1;
          throw new Error('must not create system');
        },
      },
    }), /拒绝执行/);
    assert.equal(systemCalls, 0);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('all five terminal states and the frozen effective-sample denominator survive the adapter', async () => {
  const caseDef = catalogCase('SIM-FIN-01');
  const scenarios = [
    { name: 'satisfied', options: {}, terminal: 'satisfied', effective: true },
    { name: 'gave_up', options: { outputs: [finishCompletion('gave_up', 'negative control')] }, terminal: 'gave_up', effective: true },
    { name: 'budget_exhausted', options: { budgetAfterFirst: true }, terminal: 'budget_exhausted', effective: true },
    { name: 'contaminated', options: { outputs: [sayCompletion('60000')] }, terminal: 'contaminated', effective: true },
    { name: 'protocol_error', options: { outputs: [COMPLETION('bad'), COMPLETION('bad'), COMPLETION('bad')] }, terminal: 'protocol_error', effective: false },
  ];
  for (const scenario of scenarios) {
    const run = await runNew(caseDef, scenario.options);
    try {
      const trial = readEvidence(run.evidenceDir, 'trial.json');
      const summary = readEvidence(run.evidenceDir, 'sim-summary.json');
      assert.equal(trial.terminal, scenario.terminal, scenario.name);
      assert.equal(summary.terminal, scenario.terminal, scenario.name);
      assert.equal(summary.effectiveSample, scenario.effective, scenario.name);
      assert.equal(run.response.envelope.guards.evidenceComplete, true, scenario.name);
    } finally {
      rmSync(run.root, { recursive: true, force: true });
    }
  }
});

test('protocol repair and classified accounting are preserved', async () => {
  const run = await runNew(catalogCase('SIM-FIN-01'), {
    outputs: [COMPLETION('not-json'), finishCompletion('satisfied', 'repaired')],
  });
  try {
    const trial = readEvidence(run.evidenceDir, 'trial.json');
    const summary = readEvidence(run.evidenceDir, 'sim-summary.json');
    assert.equal(trial.protocol.repairs, 1);
    assert.equal(summary.protocolRepairs, 1);
    assert.equal(trial.accounting.byKind.simulator.calls, 2);
    assert.equal(trial.accounting.byKind.main.calls, 1);
    assert.equal(trial.accounting.byKind.judge.calls, 0);
  } finally {
    rmSync(run.root, { recursive: true, force: true });
  }
});

test('interaction oracle judge calls stay in the judge accounting bucket', async () => {
  const run = await runNew(catalogCase('SIM-INT-01'));
  try {
    const trial = readEvidence(run.evidenceDir, 'trial.json');
    assert.equal(trial.accounting.byKind.simulator.calls, 1);
    assert.equal(trial.accounting.byKind.main.calls, 1);
    assert.equal(trial.accounting.byKind.judge.calls, 1);
    assert.equal(trial.oracle.id, 'oracle:ambiguous-scope');
  } finally {
    rmSync(run.root, { recursive: true, force: true });
  }
});

test('evidence write failure is INCONCLUSIVE with an error, never PASS', async () => {
  const caseDef = catalogCase('SIM-INT-01');
  const root = runtimeRoot('incomplete-evidence');
  const sidecarDir = path.join(root, 'sidecar');
  try {
    const evidenceDir = path.join(sidecarDir, 'preserved', caseDef.caseId, '1', 'evidence');
    mkdirSync(path.join(evidenceDir, 'manifest.json'), { recursive: true });
    const deps = harness({
      outputs: [sayCompletion('那上个月的也一起看一下'), finishCompletion('satisfied', 'parity')],
      system: undefined,
      createSystem: async () => new ScriptedSystem([
        { visibleReply: 'documents W202611 共3条，合计2900。', toolCalls: 1, executions: PARITY_EXECUTIONS, calls: PARITY_CALLS },
        { visibleReply: '上个月按 W202610 查，也是3条、合计2900。', toolCalls: 1, executions: PARITY_EXECUTIONS, calls: PARITY_CALLS },
      ]),
    });
    const response = await runSimCase({ caseDef, trial: 1, sidecarDir, harness: deps });
    assert.equal(response.envelope.guards.evidenceComplete, false);
    assert.equal(response.envelope.verdict, 'INCONCLUSIVE');
    assert.equal(response.envelope.oracleVerdict, 'INCONCLUSIVE');
    assert.equal(response.envelope.status, 'inconclusive');
    assert.equal(response.envelope.error?.code, 'SIM_RUN_ERROR');
    assert.match(response.envelope.error?.message ?? '', /EISDIR|illegal operation on a directory/i);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('missing required evidence is INCONCLUSIVE even when the trial passed', async () => {
  const caseDef = catalogCase('SIM-INT-01');
  const root = runtimeRoot('missing-evidence');
  const sidecarDir = path.join(root, 'sidecar');
  try {
    const deps = harness({
      outputs: [sayCompletion('那上个月的也一起看一下'), finishCompletion('satisfied', 'parity')],
      createSystem: async () => {
        const system = new ScriptedSystem([
          { visibleReply: 'documents W202611 共3条，合计2900。', toolCalls: 1, executions: PARITY_EXECUTIONS, calls: PARITY_CALLS },
          { visibleReply: '上个月按 W202610 查，也是3条、合计2900。', toolCalls: 1, executions: PARITY_EXECUTIONS, calls: PARITY_CALLS },
        ]);
        return {
          send: (...args) => system.send(...args),
          close: () => rmSync(path.join(sidecarDir, 'preserved', caseDef.caseId, '1', 'evidence', 'skills.json')),
        };
      },
    });
    const response = await runSimCase({ caseDef, trial: 1, sidecarDir, harness: deps });
    assert.equal(response.envelope.guards.evidenceComplete, false);
    assert.equal(response.envelope.verdict, 'INCONCLUSIVE');
    assert.equal(response.envelope.oracleVerdict, 'INCONCLUSIVE');
    assert.equal(response.envelope.error?.code, 'SIM_EVIDENCE_INCOMPLETE');
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('runtime error after a passing trial is INCONCLUSIVE, never PASS', async () => {
  const root = runtimeRoot('runtime-error');
  try {
    const deps = harness({
      outputs: [sayCompletion('那上个月的也一起看一下'), finishCompletion('satisfied', 'parity')],
      createSystem: async () => {
        const replies = ['documents W202611 共3条，合计2900。', '上个月按 W202610 查，也是3条、合计2900。'];
        return {
          send: async () => ({ visibleReply: replies.shift(), toolCalls: 1, executions: PARITY_EXECUTIONS, calls: PARITY_CALLS }),
          close: () => { throw new Error('evidence flush failed'); },
        };
      },
    });
    const response = await runSimCase({ caseDef: catalogCase('SIM-INT-01'), trial: 1, sidecarDir: path.join(root, 'sidecar'), harness: deps });
    assert.equal(response.envelope.guards.evidenceComplete, true);
    assert.equal(response.envelope.verdict, 'INCONCLUSIVE');
    assert.equal(response.envelope.oracleVerdict, 'INCONCLUSIVE');
    assert.equal(response.envelope.error?.code, 'SIM_RUN_ERROR');
    assert.match(response.envelope.error?.message ?? '', /evidence flush failed/);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('a trial-level runtime error is INCONCLUSIVE even when evidence files exist', async () => {
  const run = await runNew({ ...catalogCase('SIM-01'), goal: '核对 alpha 合计 2000' });
  try {
    assert.equal(run.response.envelope.guards.evidenceComplete, true);
    assert.equal(run.response.envelope.verdict, 'INCONCLUSIVE');
    assert.equal(run.response.envelope.oracleVerdict, 'INCONCLUSIVE');
    assert.equal(run.response.envelope.error?.code, 'SIM_RUN_INCONCLUSIVE');
    assert.match(run.response.envelope.error?.message ?? '', /用例卫生失败/);
  } finally {
    rmSync(run.root, { recursive: true, force: true });
  }
});

test('active Sim system calls receive the trial abort signal', async () => {
  const root = runtimeRoot('abort');
  const controller = new AbortController();
  let seenSignal;
  try {
    await assert.rejects(runSimTrial(loadSimCanary('SIM-FIN-01'), 1, {
      outRoot: root,
      oracle: resolveSimOracle('oracle:finance-ar-missing-data'),
      simulator: new ScriptedSimulator([finishCompletion('satisfied', 'must not continue')]),
      signal: controller.signal,
      createSystem: async () => ({
        async send(_text, ctx) {
          seenSignal = ctx.signal;
          controller.abort();
          ctx.signal?.throwIfAborted();
          return { visibleReply: 'must not continue' };
        },
      }),
    }), /abort|取消/i);
    assert.equal(seenSignal, controller.signal);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('Promptfoo first phase stays serial with cache off and no retry/fail-fast options', () => {
  const source = readFileSync(path.join(PROMPTFOO_ROOT, 'run.mjs'), 'utf8');
  assert.match(source, /maxConcurrency:\s*1/);
  assert.match(source, /cache:\s*false/);
  assert.match(source, /maxConcurrency:\s*args\.maxConcurrency/);
  assert.doesNotMatch(source, /fail-fast|retry/i);
});
