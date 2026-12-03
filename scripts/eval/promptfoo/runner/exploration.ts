import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import path from 'node:path';

import type { UserCase } from '../../convergence-r1/cases';
import { buildCriteriaDocument, CRITERIA_VERSION } from '../../convergence-r1/criteria';
import { stableStringify } from '../../convergence-r1/hash';
import { judgeTrial, type Judgment } from '../../convergence-r1/judge';
import { runTrial, type TrialLeakReport, type TrialShapeReport } from '../../convergence-r1/run-trial';
import { loadSuite } from '../../exploration/suite-contract';
import { REPO_ROOT, fileExists, readJson, sha256Hex, writeEnvelopeSidecar, type ResultEnvelope, type SidecarResult } from '../lib/paths.mjs';
import { writePreservedTrialSummary } from '../reports/preserved-summary';
import { fixedVerdict } from './fixed';

export interface ExplorationCatalogEntry {
  readonly caseId: string;
  readonly kind: 'exploration';
  readonly title: string;
  readonly sourceCaseId: string;
  readonly fixtureId: string;
  readonly oracleId: string;
  readonly trials: number;
  readonly blocked: null;
  readonly definition: UserCase;
  readonly suiteDir: string;
  readonly suiteId: string;
}

export interface ExplorationRunRequest {
  readonly caseDef: ExplorationCatalogEntry;
  readonly trial: number;
  readonly sidecarDir: string;
  readonly signal?: AbortSignal;
}

export interface ExplorationContext {
  readonly entries: readonly ExplorationCatalogEntry[];
  readonly frozen: { readonly criteriaText: string; readonly casesText: string; readonly criteriaSha256: string; readonly casesSha256: string };
  readonly suiteId: string;
  readonly criteriaVersion: string;
  readonly defaultOutDir: string;
  readonly resolveCaseIds?: (raw: string) => string[];
}

function canonicalJson(value: unknown): string {
  return JSON.stringify(JSON.parse(stableStringify(value)), null, 2) + '\n';
}

/** Load the compatibility suite data surface while keeping execution inside Promptfoo. */
export async function loadExplorationContext(suiteDir: string): Promise<ExplorationContext> {
  const suite = await loadSuite(suiteDir);
  const criteriaText = canonicalJson((suite.criteriaDocument ?? buildCriteriaDocument)());
  const casesText = canonicalJson(suite.cases);
  const frozen = {
    criteriaText,
    casesText,
    criteriaSha256: sha256Hex(criteriaText),
    casesSha256: sha256Hex(casesText),
  };
  if (!existsSync(suite.lockPath)) {
    console.warn(`[freeze] criteria.lock 不存在（smoke/首轮前允许）：${path.relative(REPO_ROOT, suite.lockPath)}`);
  } else {
    const lock = readJson(suite.lockPath) as { criteriaSha256?: unknown; casesSha256?: unknown };
    if (lock.criteriaSha256 !== frozen.criteriaSha256 || lock.casesSha256 !== frozen.casesSha256) {
      throw new Error('探索套件判据/用例与 criteria.lock 不一致（fail-closed）');
    }
  }
  const entries = suite.cases.map((definition) => ({
    caseId: definition.id,
    kind: 'exploration' as const,
    title: definition.title,
    sourceCaseId: definition.id,
    fixtureId: 'dummy-platform:default',
    oracleId: 'oracle:convergence-r1:judge',
    trials: 1,
    blocked: null,
    definition,
    suiteDir,
    suiteId: suite.id,
  }));
  return {
    entries,
    frozen,
    suiteId: suite.id,
    criteriaVersion: suite.criteriaVersion ?? CRITERIA_VERSION,
    defaultOutDir: suite.defaultOutDir,
    ...(suite.resolveCaseIds === undefined ? {} : { resolveCaseIds: suite.resolveCaseIds }),
  };
}

function messageFromJudgment(judgment: Judgment | undefined): string {
  const reasons = judgment?.inconclusiveReasons;
  return reasons !== undefined && reasons.length > 0 ? reasons.join('; ') : 'exploration runner 未给出可判结论';
}

/** One exploration case×trial through the same frozen judge/evidence harness as fixed runs. */
export async function runExplorationCase(request: ExplorationRunRequest): Promise<SidecarResult> {
  const { caseDef, trial, sidecarDir, signal } = request;
  const context = await loadExplorationContext(caseDef.suiteDir);
  const sourceCase = context.entries.find((entry) => entry.caseId === caseDef.caseId)?.definition;
  if (sourceCase === undefined) throw new Error(`探索套件缺少 caseId：${caseDef.caseId}`);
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
    signal?.throwIfAborted();
    ({ judgment, leak, shape } = await runTrial({
      caseDef: sourceCase,
      trial,
      trialDir,
      runId: path.basename(sidecarDir),
      frozen: context.frozen,
      signal,
    }));
    signal?.throwIfAborted();
  } catch (error) {
    infraError = error instanceof Error ? error.message : String(error);
    try {
      judgment = judgeTrial({
        trialDir,
        caseDef: sourceCase,
        trial,
        criteriaSha256: context.frozen.criteriaSha256,
        casesSha256: context.frozen.casesSha256,
      });
      writeFileSync(path.join(trialDir, 'judgment.json'), JSON.stringify(judgment, null, 2) + '\n');
    } catch { /* Missing evidence remains INCONCLUSIVE below. */ }
  }
  const evidenceComplete = required.every((name) => fileExists(path.join(trialDir, name)));
  const identityMatches = judgment?.caseId === caseDef.caseId && judgment?.trial === trial;
  const rawOracleVerdict = judgment?.deterministic.verdict;
  let oracleVerdict: ResultEnvelope['oracleVerdict'] = rawOracleVerdict === 'PASS'
    || rawOracleVerdict === 'FAIL' || rawOracleVerdict === 'INCONCLUSIVE' ? rawOracleVerdict : 'INCONCLUSIVE';
  if (infraError !== undefined || !evidenceComplete || !identityMatches || signal?.aborted === true) oracleVerdict = 'INCONCLUSIVE';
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
    kind: 'exploration',
    oracleId: caseDef.oracleId,
    fixtureId: caseDef.fixtureId,
    status: verdict === 'INCONCLUSIVE' ? 'inconclusive' : 'completed',
    verdict,
    oracleVerdict,
    reply,
    guards: {
      oracleBound: true,
      fixtureBound: true,
      evidenceComplete,
      protocolValid: identityMatches && infraError === undefined,
      notBlocked: true,
    },
    evidence: { root: '', envelope: '', manifestSha256: '', files: [] },
    error: verdict === 'INCONCLUSIVE'
      ? { code: infraError === undefined ? 'EXPLORATION_INCONCLUSIVE' : 'EXPLORATION_RUN_INCONCLUSIVE', message: reasons.join('; ') }
      : null,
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
