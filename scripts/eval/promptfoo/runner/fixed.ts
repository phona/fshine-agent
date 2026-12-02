import { createHash } from 'node:crypto';
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import path from 'node:path';

import {
  fileExists,
  repoRelative,
  writeEnvelopeSidecar,
  type ResultEnvelope,
  type SidecarResult,
} from '../lib/paths.mjs';
import { buildCriteriaDocument } from '../../convergence-r1/criteria';
import { stableStringify } from '../../convergence-r1/hash';
import { judgeTrial, type Judgment } from '../../convergence-r1/judge';
import { runTrial, type FrozenRun, type TrialLeakReport, type TrialShapeReport } from '../../convergence-r1/run-trial';
import { resolveFixtureDeclaration } from '../../sim/cases/fixtures';
import { FIXED_CASES, fixedCaseFromYaml, type FixedCatalogEntry } from './fixed-cases';
import { resolveFixedOracle } from './fixed-oracles';
import { writePreservedTrialSummary } from '../reports/preserved-summary';

export { FIXED_ORACLES, resolveFixedOracle } from './fixed-oracles';
export { loadFixedCanary } from './fixed-cases';
export type FixedCaseDefinition = FixedCatalogEntry;

export interface FixedRunRequest {
  readonly caseDef: FixedCatalogEntry;
  readonly trial: number;
  readonly sidecarDir: string;
  readonly signal?: AbortSignal;
}

interface JudgmentLike {
  readonly caseId?: string;
  readonly trial?: number;
  readonly deterministic?: { readonly verdict?: ResultEnvelope['oracleVerdict'] };
  readonly inconclusiveReasons?: readonly string[];
}

function messageFromJudgment(judgment: JudgmentLike | undefined): string {
  const reasons = judgment?.inconclusiveReasons;
  return reasons !== undefined && reasons.length > 0 ? reasons.join('; ') : 'fixed runner 未给出可判结论';
}

export function loadFrozenRun(): FrozenRun {
  const criteriaText = JSON.stringify(JSON.parse(stableStringify(buildCriteriaDocument())), null, 2) + '\n';
  const casesText = JSON.stringify(JSON.parse(stableStringify(FIXED_CASES)), null, 2) + '\n';
  const criteriaSha256 = sha256(criteriaText);
  const casesSha256 = sha256(casesText);
  const lock = JSON.parse(readFileSync(new URL('../../convergence-r1/criteria.lock', import.meta.url), 'utf8')) as { criteriaSha256: string; casesSha256: string };
  if (lock.criteriaSha256 !== criteriaSha256 || lock.casesSha256 !== casesSha256) {
    throw new Error('fixed YAML/判据与 criteria.lock 不一致（fail-closed）');
  }
  return { criteriaText, casesText, criteriaSha256, casesSha256 };
}

/** One case × trial, serial same-session sends, no cache/retry/fail-fast. */
export async function runFixedCase(request: FixedRunRequest): Promise<SidecarResult> {
  const { caseDef, trial, sidecarDir, signal } = request;
  const binding = resolveFixedOracle(caseDef.oracleId);
  const sourceCase = fixedCaseFromYaml(caseDef);
  const fixture = resolveFixtureDeclaration(caseDef.fixtureId);
  mkdirSync(sidecarDir, { recursive: true });
  const evidenceOut = path.join(sidecarDir, 'preserved');
  const trialDir = path.join(evidenceOut, 'runs', sourceCase.id, `trial-${trial}`);
  const required = [
    'inputs.json', 'audit.jsonl', 'audit.index.json', 'executions.json', 'toolcalls.jsonl',
    'reply.jsonl', 'meta.json', 'transcript.main.json', 'transcript.worker.jsonl',
    'judgment.json', 'leak.json', 'shape.json',
  ];
  let judgment: Judgment | undefined;
  let leak: TrialLeakReport | undefined;
  let shape: TrialShapeReport | undefined;
  let infraError: string | undefined;
  try {
    if (aborted(signal)) throw new Error('fixed run 已中止');
    const frozen = loadFrozenRun();
    ({ judgment, leak, shape } = await runTrial({
      caseDef: sourceCase,
      trial,
      trialDir,
      runId: path.basename(sidecarDir),
      frozen,
      signal,
    }));
    if (aborted(signal)) throw new Error('fixed run 已中止');
  } catch (error) {
    infraError = error instanceof Error ? error.message : String(error);
    try {
      const frozen = loadFrozenRun();
      judgment = judgeTrial({
        trialDir, caseDef: sourceCase, trial,
        criteriaSha256: frozen.criteriaSha256, casesSha256: frozen.casesSha256,
      });
      writeFileSync(path.join(trialDir, 'judgment.json'), JSON.stringify(judgment, null, 2) + '\n');
    } catch { /* Missing evidence remains INCONCLUSIVE below. */ }
  }
  const evidenceComplete = required.every((name) => fileExists(path.join(trialDir, name)));
  const identityMatches = judgment?.caseId === caseDef.caseId && judgment?.trial === trial;
  const rawOracleVerdict = judgment?.deterministic.verdict;
  let oracleVerdict: ResultEnvelope['oracleVerdict'] = rawOracleVerdict === 'PASS'
    || rawOracleVerdict === 'FAIL' || rawOracleVerdict === 'INCONCLUSIVE' ? rawOracleVerdict : 'INCONCLUSIVE';
  const abortedAfterRun = signal?.aborted === true;
  if (infraError !== undefined || !evidenceComplete || !identityMatches || abortedAfterRun) oracleVerdict = 'INCONCLUSIVE';
  const verdict = fixedVerdict(oracleVerdict, leak, shape);
  const reasons = !evidenceComplete ? ['证据不完整，不得计成功'] : [messageFromJudgment(judgment)];
  if (infraError !== undefined) reasons.unshift(infraError);
  let reply = '';
  try {
    const text = readFileSync(path.join(trialDir, 'reply.jsonl'), 'utf8').trim();
    const rows = text === '' ? [] : text.split('\n').map((line) => JSON.parse(line) as { text?: string });
    reply = rows.at(-1)?.text ?? '';
  } catch { reply = ''; }
  const envelope: ResultEnvelope = {
    schemaVersion: 1,
    caseId: caseDef.caseId,
    trial,
    kind: 'fixed',
    oracleId: caseDef.oracleId,
    fixtureId: caseDef.fixtureId,
    status: verdict === 'INCONCLUSIVE' ? 'inconclusive' : 'completed',
    verdict,
    oracleVerdict,
    reply,
    guards: {
      oracleBound: binding.sourceCaseId === caseDef.sourceCaseId,
      fixtureBound: fixture.id === caseDef.fixtureId,
      evidenceComplete,
      protocolValid: identityMatches && infraError === undefined,
      notBlocked: caseDef.blocked === null || caseDef.blocked === undefined,
    },
    evidence: { root: '', envelope: '', manifestSha256: '', files: [] },
    error: verdict === 'INCONCLUSIVE' ? { code: infraError === undefined ? 'FIXED_INCONCLUSIVE' : 'FIXED_RUN_INCONCLUSIVE', message: reasons.join('; ') } : null,
  };
  writePreservedTrialSummary(sidecarDir, {
    caseId: caseDef.caseId,
    trial,
    verdict: oracleVerdict,
    failureCodes: judgment?.deterministic.failureCodes ?? [],
    leakFailureCodes: leak?.failureCodes ?? [],
  });
  return writeEnvelopeSidecar(sidecarDir, envelope);
}

export function fixedVerdict(
  oracleVerdict: ResultEnvelope['oracleVerdict'],
  leak: TrialLeakReport | undefined,
  shape: TrialShapeReport | undefined,
): ResultEnvelope['verdict'] {
  if (oracleVerdict === 'PASS' && ((leak?.hitCount ?? 0) > 0 || (shape?.violationCount ?? 0) > 0)) return 'FAIL';
  return oracleVerdict;
}

function aborted(signal: AbortSignal | undefined): boolean {
  return signal?.aborted === true;
}

function sha256(text: string): string {
  // Lazy import avoids making the runner depend on a second hashing implementation.
  return createHash('sha256').update(text).digest('hex');
}
