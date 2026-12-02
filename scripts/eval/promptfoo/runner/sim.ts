import { mkdirSync, writeFileSync } from 'node:fs';
import path from 'node:path';

import { fileExists, writeEnvelopeSidecar, type ResultEnvelope, type SidecarResult } from '../lib/paths.mjs';
import { SIM_CASE_ORACLES, SIM_READ_CASES } from '../../sim/cases';
import { resolveFixtureDeclaration, type SimFixtureDeclaration } from '../../sim/cases/fixtures';
import { resolveOracle, type SimOracle } from '../../sim/oracle';
import { validateSimCase, type SimActionKind, type SimCase } from '../../sim/case';
import type { AskRuntimeSystem } from '../../sim/ask-adapter';
import type { SimTrialResult } from '../../sim/run';

export interface SimCaseDefinition {
  readonly caseId: string;
  readonly kind: 'sim';
  readonly sourceCaseId: string;
  readonly fixtureId: string;
  readonly oracleId: string;
  readonly blocked?: { readonly reason: string } | null;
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

export interface SimRunRequest {
  readonly caseDef: SimCaseDefinition;
  readonly trial: number;
  readonly sidecarDir: string;
  readonly signal?: AbortSignal;
}

export function resolveSimOracle(oracleId: string): SimOracle {
  return resolveOracle(oracleId, SIM_CASE_ORACLES);
}

export function loadSimCanary(sourceCaseId: string): SimCase {
  const caseDef = SIM_READ_CASES.find((entry) => entry.id === sourceCaseId);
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

/** Run one YAML-defined SimCase through the existing simulator/oracle harness. */
export async function runSimCase(request: SimRunRequest): Promise<SidecarResult> {
  const { caseDef, trial, sidecarDir, signal } = request;
  signal?.throwIfAborted();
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
    const baseUrl = (process.env.LLM_API_BASE_URL ?? '').replace(/\/+$/, '');
    const apiKey = process.env.LLM_API_KEY ?? '';
    if (baseUrl === '' || apiKey === '') {
      throw new Error('缺少 LLM_API_BASE_URL / LLM_API_KEY（用仓根 .env 提供）');
    }

    // Heavy product wiring stays behind the dispatch boundary so lint and unit
    // tests can load the canary/oracle registries without model credentials.
    const [{ runSimTrial, writeSimTrialEvidence }, { createAskRuntimeSystem }, { createChatModel }] = await Promise.all([
      import('../../sim/run'),
      import('../../sim/ask-adapter'),
      import('../../sim/real-model'),
    ]);
    const simulator = createChatModel({
      baseUrl,
      apiKey,
      model: process.env.LLM_MODEL ?? 'step-3.7-flash',
      label: 'simulator',
      timeoutMs: 120_000,
    });
    let system: AskRuntimeSystem | undefined;
    try {
      result = await runSimTrial(projected, trial, {
        outRoot: legacyOut,
        oracle,
        simulator,
        createSystem: async (paths) => {
          system = await createAskRuntimeSystem({
            runtimeDir: paths.root,
            sessionId: `promptfoo-${caseDef.caseId}-${trial}-${paths.root.split(path.sep).slice(-2).join('-')}`,
            env: process.env,
          });
          return system;
        },
      });
      writeSimTrialEvidence(result);
    } finally {
      system?.close();
    }
    signal?.throwIfAborted();
  } catch (error) {
    runtimeError = error instanceof Error ? error : new Error(String(error));
    writeFileSync(path.join(sidecarDir, 'runner.error.log'), runtimeError.stack ?? runtimeError.message, 'utf8');
  }

  const evidenceDir = result === undefined
    ? undefined
    : path.join(legacyOut, result.caseId, String(result.trial), 'evidence');
  const required = ['trial.json', 'messages.jsonl', 'replies.jsonl', 'accounting.json', 'injection.json', 'oracle.json', 'skills.json', 'manifest.json'];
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
  // Keep the complete oracle detail in the sidecar's oracle.json; metadata only
  // carries the envelope hash and summary produced by the provider.
  if (result !== undefined) {
    writeFileSync(path.join(sidecarDir, 'oracle-summary.json'), `${JSON.stringify({
      oracleId: result.oracle?.id ?? null,
      terminal: result.terminal,
      pass: result.pass,
      checks: result.oracle?.verdict.detail['checks'] ?? null,
    }, null, 2)}\n`, 'utf8');
  }
  return writeEnvelopeSidecar(sidecarDir, envelope);
}
