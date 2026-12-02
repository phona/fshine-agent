import { mkdirSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { isDeepStrictEqual } from 'node:util';

import { fileExists, writeEnvelopeSidecar, type ResultEnvelope, type SidecarResult } from '../lib/paths.mjs';
import {
  SIM_ALL_CASES, SIM_CASE_ORACLES, SIM_INTERACTION_BLOCKED_CASES, SIM_INTERACTION_CASES,
} from '../../sim/cases';
import { resolveFixtureDeclaration, type SimFixtureDeclaration } from '../../sim/cases/fixtures';
import { resolveOracle, type SimOracle } from '../../sim/oracle';
import {
  validateSimCase, type SimActionKind, type SimCase, type SimInjection, type SimTerminal,
} from '../../sim/case';
import {
  runSimTrial, writeSimTrialEvidence,
  type SimTrialDeps, type SimTrialResult, type SimSystemUnderTest,
} from '../../sim/run-library';
import type { SimModel } from '../../sim/simulator';

export interface SimCaseDefinition {
  readonly caseId: string;
  readonly kind: 'sim';
  readonly sourceCaseId: string;
  readonly fixtureId: string;
  readonly oracleId: string;
  readonly enabled: boolean;
  readonly blockedBy: string | null;
  readonly blocked?: { readonly reason: string } | null;
  readonly injection?: SimInjection;
  readonly goal: string;
  readonly persona: string;
  readonly knowledge: readonly string[];
  readonly initialMessage: string;
  readonly behaviorRules: readonly string[];
  readonly forbiddenKnowledge: readonly string[];
  readonly allowedActions: readonly SimActionKind[];
  readonly terminal: { readonly satisfied: string; readonly gaveUp: string };
  readonly limits: { readonly maxUserTurns: number; readonly maxWaitTurns: number; readonly maxWallMs: number };
  readonly trials: number;
}

/** Test-only harness injection; production always uses the real simulator + ask assembly. */
export interface SimHarnessOverride {
  readonly simulator: SimModel;
  readonly judge?: SimModel;
  readonly createSystem: SimTrialDeps['createSystem'];
  readonly now?: () => number;
  readonly maxProtocolRepairs?: number;
}

export interface SimRunRequest {
  readonly caseDef: SimCaseDefinition;
  readonly trial: number;
  readonly sidecarDir: string;
  readonly signal?: AbortSignal;
  readonly harness?: SimHarnessOverride;
}

const SOURCE_CASES: readonly SimCase[] = Object.freeze([
  ...SIM_ALL_CASES,
  ...SIM_INTERACTION_CASES,
  ...SIM_INTERACTION_BLOCKED_CASES.map((entry) => entry.case),
]);

export function resolveSimOracle(oracleId: string): SimOracle {
  return resolveOracle(oracleId, SIM_CASE_ORACLES);
}

export function loadSimCanary(sourceCaseId: string): SimCase {
  const caseDef = SOURCE_CASES.find((entry) => entry.id === sourceCaseId);
  if (caseDef === undefined) throw new Error(`未知 sim sourceCaseId：${sourceCaseId}`);
  return caseDef;
}

/** YAML is the execution source; this only projects it into the existing SimCase shape. */
export function simCaseFromYaml(caseDef: SimCaseDefinition): SimCase {
  const projected: SimCase = {
    id: caseDef.caseId,
    goal: caseDef.goal,
    persona: caseDef.persona,
    knowledge: caseDef.knowledge,
    initialMessage: caseDef.initialMessage,
    behaviorRules: caseDef.behaviorRules,
    forbiddenKnowledge: caseDef.forbiddenKnowledge,
    allowedActions: caseDef.allowedActions,
    terminal: caseDef.terminal,
    fixtureId: caseDef.fixtureId,
    oracleId: caseDef.oracleId,
    limits: { ...caseDef.limits, trials: caseDef.trials },
    ...(caseDef.injection === undefined ? {} : { injection: caseDef.injection }),
  };
  const validation = validateSimCase(projected);
  if (!validation.ok) throw new Error(`SimCase 无效：${validation.errors.join('; ')}`);
  return projected;
}

function verdictOf(result: SimTrialResult): ResultEnvelope['verdict'] {
  if (result.error !== undefined || result.terminal === null
    || result.terminal === 'contaminated' || result.terminal === 'protocol_error') {
    return 'INCONCLUSIVE';
  }
  return result.pass ? 'PASS' : 'FAIL';
}

function oracleVerdictOf(result: SimTrialResult): ResultEnvelope['oracleVerdict'] {
  if (result.oracle === null) return 'INCONCLUSIVE';
  return result.oracle.verdict.pass ? 'PASS' : 'FAIL';
}

function effectiveSampleOf(terminal: SimTerminal | null): boolean {
  // Frozen legacy denominator: effectiveSamples = n - protocol_error.
  return terminal !== 'protocol_error';
}

/** Run one YAML-defined SimCase through the existing simulator/oracle harness. */
export async function runSimCase(request: SimRunRequest): Promise<SidecarResult> {
  const { caseDef, trial, sidecarDir, signal, harness } = request;
  signal?.throwIfAborted();
  if (caseDef.enabled === false || (caseDef.blocked !== null && caseDef.blocked !== undefined)) {
    throw new Error(`SimCase ${caseDef.caseId} 已登记为不可跑（enabled:false/blocked），拒绝执行`);
  }
  mkdirSync(sidecarDir, { recursive: true });
  const legacyOut = path.join(sidecarDir, 'legacy');
  let oracle: SimOracle | undefined;
  let fixture: SimFixtureDeclaration | undefined;
  let sourceCase: SimCase | undefined;
  let result: SimTrialResult | undefined;
  let runtimeError: Error | null = null;

  try {
    oracle = resolveSimOracle(caseDef.oracleId);
    fixture = resolveFixtureDeclaration(caseDef.fixtureId);
    sourceCase = loadSimCanary(caseDef.sourceCaseId);
    const projected = simCaseFromYaml(caseDef);
    if (!isDeepStrictEqual(projected, sourceCase)) {
      throw new Error(`YAML SimCase 与 sourceCaseId 现有定义不一致：${caseDef.sourceCaseId}`);
    }

    let simulator: SimModel;
    let judge: SimModel | undefined;
    let createSystem: SimTrialDeps['createSystem'];
    if (harness !== undefined) {
      simulator = harness.simulator;
      judge = harness.judge;
      createSystem = harness.createSystem;
    } else {
      const baseUrl = (process.env.LLM_API_BASE_URL ?? '').replace(/\/+$/, '');
      const apiKey = process.env.LLM_API_KEY ?? '';
      if (baseUrl === '' || apiKey === '') {
        throw new Error('缺少 LLM_API_BASE_URL / LLM_API_KEY（用仓根 .env 提供）');
      }
      const [{ createAskRuntimeSystem }, { createChatModel }] = await Promise.all([
        import('../../sim/ask-adapter'),
        import('../../sim/real-model'),
      ]);
      const model = process.env.LLM_MODEL ?? 'step-3.7-flash';
      simulator = createChatModel({ baseUrl, apiKey, model, label: 'simulator', timeoutMs: 120_000 });
      judge = createChatModel({ baseUrl, apiKey, model, label: 'judge', timeoutMs: 120_000 });
      createSystem = async (paths) => createAskRuntimeSystem({
        runtimeDir: paths.root,
        sessionId: `promptfoo-${caseDef.caseId}-${trial}-${paths.root.split(path.sep).slice(-2).join('-')}`,
        env: process.env,
        fixtureId: caseDef.fixtureId,
      });
    }

    let system: (SimSystemUnderTest & { close?: () => void }) | undefined;
    try {
      result = await runSimTrial(projected, trial, {
        outRoot: legacyOut,
        oracle,
        simulator,
        ...(judge === undefined ? {} : { judge }),
        createSystem: async (paths, source) => {
          system = await createSystem(paths, source);
          return system;
        },
        ...(harness?.now === undefined ? {} : { now: harness.now }),
        ...(harness?.maxProtocolRepairs === undefined ? {} : { maxProtocolRepairs: harness.maxProtocolRepairs }),
      });
      writeSimTrialEvidence(result);
    } finally {
      system?.close?.();
    }
    signal?.throwIfAborted();
  } catch (error) {
    runtimeError = error instanceof Error ? error : new Error(String(error));
    writeFileSync(path.join(sidecarDir, 'runner.error.log'), runtimeError.stack ?? runtimeError.message, 'utf8');
  }

  const evidenceDir = result === undefined
    ? undefined
    : path.join(legacyOut, result.caseId, String(result.trial), 'evidence');
  const summary = result === undefined ? undefined : {
    caseId: result.caseId,
    trial: result.trial,
    terminal: result.terminal,
    pass: result.pass,
    effectiveSample: effectiveSampleOf(result.terminal),
    protocolRepairs: result.protocol?.repairs ?? 0,
    contamination: result.contamination,
    exhaustedBy: result.exhaustedBy,
  };
  if (summary !== undefined) {
    writeFileSync(path.join(evidenceDir!, 'sim-summary.json'), `${JSON.stringify(summary, null, 2)}\n`, 'utf8');
  }
  const required = [
    'trial.json', 'messages.jsonl', 'replies.jsonl', 'accounting.json', 'injection.json',
    'oracle.json', 'skills.json', 'sim-summary.json', 'manifest.json',
  ];
  const evidenceComplete = evidenceDir !== undefined && required.every((name) => fileExists(path.join(evidenceDir, name)));
  const verdict = result === undefined ? 'INCONCLUSIVE' : verdictOf(result);
  const oracleVerdict = result === undefined ? 'INCONCLUSIVE' : oracleVerdictOf(result);
  const protocolValid = result !== undefined
    && result.terminal !== null
    && result.terminal !== 'contaminated'
    && result.terminal !== 'protocol_error'
    && result.contamination === null;
  const error: ResultEnvelope['error'] = verdict === 'INCONCLUSIVE'
    ? {
        code: runtimeError === null ? 'SIM_RUN_INCONCLUSIVE' : 'SIM_RUN_ERROR',
        message: runtimeError?.message ?? result?.error ?? `SimCase 未产出可判结论（terminal=${String(result?.terminal)}）`,
      }
    : null;

  const envelope: ResultEnvelope = {
    schemaVersion: 1,
    caseId: caseDef.caseId,
    trial,
    kind: 'sim',
    oracleId: caseDef.oracleId,
    fixtureId: caseDef.fixtureId,
    status: verdict === 'INCONCLUSIVE' ? 'inconclusive' : 'completed',
    verdict,
    oracleVerdict,
    reply: result?.replies.at(-1) ?? '',
    guards: {
      oracleBound: oracle?.id === caseDef.oracleId && sourceCase?.oracleId === caseDef.oracleId,
      fixtureBound: fixture?.id === caseDef.fixtureId && sourceCase?.fixtureId === caseDef.fixtureId,
      evidenceComplete,
      protocolValid,
      notBlocked: true,
    },
    evidence: { root: '', envelope: '', manifestSha256: '', files: [] },
    error,
  };
  if (result !== undefined && summary !== undefined) {
    // Keep the complete oracle detail in the sidecar's oracle.json; metadata only
    // carries the envelope hash and summary produced by the provider.
    writeFileSync(path.join(sidecarDir, 'oracle-summary.json'), `${JSON.stringify({
      oracleId: result.oracle?.id ?? null,
      terminal: result.terminal,
      pass: result.pass,
      effectiveSample: summary.effectiveSample,
      checks: result.oracle?.verdict.detail['checks'] ?? null,
    }, null, 2)}\n`, 'utf8');
  }
  return writeEnvelopeSidecar(sidecarDir, envelope);
}
