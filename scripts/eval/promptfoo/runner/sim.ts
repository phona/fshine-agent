import { mkdirSync, writeFileSync } from 'node:fs';
import path from 'node:path';

import { fileExists, writeEnvelopeSidecar, type ResultEnvelope, type SidecarResult } from '../lib/paths.mjs';
import { SIM_CASE_ORACLES } from '../../sim/cases';
import {
  loadSimCanary, simCaseFromYaml,
  type SimCaseDefinition,
} from './sim-cases';
import { resolveFixtureDeclaration, type SimFixtureDeclaration } from '../../sim/cases/fixtures';
import { resolveOracle, type SimOracle } from '../../sim/oracle';
import {
  type SimCase,
  type SimTerminal,
} from '../../sim/case';
import {
  runSimTrial, writeSimTrialEvidence,
  type SimTrialDeps, type SimTrialResult, type SimSystemUnderTest,
} from '../../sim/run-library';
import type { SimModel } from '../../sim/simulator';

export { loadSimCanary, simCaseFromYaml } from './sim-cases';
export type { SimCaseDefinition, BlockedInteractionCase } from './sim-cases';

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

export function resolveSimOracle(oracleId: string): SimOracle {
  return resolveOracle(oracleId, SIM_CASE_ORACLES);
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
  // Frozen pre-registration denominator: effectiveSamples = n - protocol_error.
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
  const evidenceOut = path.join(sidecarDir, 'preserved');
  let oracle: SimOracle | undefined;
  let fixture: SimFixtureDeclaration | undefined;
  let sourceCase: SimCase | undefined;
  let result: SimTrialResult | undefined;
  let runtimeError: Error | null = null;

  try {
    oracle = resolveSimOracle(caseDef.oracleId);
    fixture = resolveFixtureDeclaration(caseDef.fixtureId);
    sourceCase = loadSimCanary(caseDef.sourceCaseId);
    if (sourceCase.id !== caseDef.caseId) {
      throw new Error(`YAML SimCase sourceCaseId 与 caseId 不一致：${caseDef.sourceCaseId}`);
    }
    const projected = simCaseFromYaml(caseDef);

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
        outRoot: evidenceOut,
        oracle,
        simulator,
        signal,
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
    : path.join(evidenceOut, result.caseId, String(result.trial), 'evidence');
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
    try {
      writeFileSync(path.join(evidenceDir!, 'sim-summary.json'), `${JSON.stringify(summary, null, 2)}\n`, 'utf8');
    } catch (error) {
      runtimeError = error instanceof Error ? error : new Error(String(error));
    }
  }
  if (result !== undefined && summary !== undefined) {
    // Keep the complete oracle detail in the sidecar's oracle.json; metadata only
    // carries the envelope hash and summary produced by the provider.
    try {
      writeFileSync(path.join(sidecarDir, 'oracle-summary.json'), `${JSON.stringify({
        oracleId: result.oracle?.id ?? null,
        terminal: result.terminal,
        pass: result.pass,
        effectiveSample: summary.effectiveSample,
        checks: result.oracle?.verdict.detail['checks'] ?? null,
      }, null, 2)}\n`, 'utf8');
    } catch (error) {
      runtimeError = error instanceof Error ? error : new Error(String(error));
    }
  }
  const required = [
    'trial.json', 'messages.jsonl', 'replies.jsonl', 'accounting.json', 'injection.json',
    'oracle.json', 'skills.json', 'sim-summary.json', 'manifest.json',
  ];
  const evidenceComplete = evidenceDir !== undefined && required.every((name) => fileExists(path.join(evidenceDir, name)));
  const rawVerdict = result === undefined ? 'INCONCLUSIVE' : verdictOf(result);
  const verdict: ResultEnvelope['verdict'] = runtimeError !== null || !evidenceComplete ? 'INCONCLUSIVE' : rawVerdict;
  const rawOracleVerdict = result === undefined ? 'INCONCLUSIVE' : oracleVerdictOf(result);
  const oracleVerdict: ResultEnvelope['oracleVerdict'] = runtimeError !== null || !evidenceComplete ? 'INCONCLUSIVE' : rawOracleVerdict;
  const protocolValid = result !== undefined
    && result.terminal !== null
    && result.terminal !== 'contaminated'
    && result.terminal !== 'protocol_error'
    && result.contamination === null;
  const error: ResultEnvelope['error'] = verdict === 'INCONCLUSIVE'
    ? {
        code: runtimeError !== null
          ? 'SIM_RUN_ERROR'
          : !evidenceComplete ? 'SIM_EVIDENCE_INCOMPLETE' : 'SIM_RUN_INCONCLUSIVE',
        message: runtimeError?.message
          ?? (!evidenceComplete ? 'SimCase 证据不完整，不得计成功' : result?.error ?? `SimCase 未产出可判结论（terminal=${String(result?.terminal)}）`),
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
  return writeEnvelopeSidecar(sidecarDir, envelope);
}
