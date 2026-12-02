import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import path from 'node:path';

import { ChildProcessError, runProcess, type ProcessResult } from '../lib/child-process.mjs';
import {
  REPO_ROOT,
  fileExists,
  readJson,
  repoRelative,
  writeEnvelopeSidecar,
  type ResultEnvelope,
  type SidecarResult,
} from '../lib/paths.mjs';
import { E01 } from '../../convergence-r1/cases/E01';
import { E04 } from '../../convergence-r1/cases/E04';
import type { UserCase } from '../../convergence-r1/cases';
import { resolveFixtureDeclaration } from '../../sim/cases/fixtures';

export interface FixedOracleBinding {
  readonly id: string;
  readonly sourceCaseId: string;
  readonly judgePath: string;
}

export interface FixedCaseDefinition {
  readonly caseId: string;
  readonly kind: 'fixed';
  readonly sourceCaseId: string;
  readonly fixtureId: string;
  readonly oracleId: string;
  readonly blocked?: { readonly reason: string } | null;
}

export interface FixedRunRequest {
  readonly caseDef: FixedCaseDefinition;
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

interface ReplyLineLike {
  readonly turn?: number;
  readonly text?: string;
}

export const FIXED_ORACLES: readonly FixedOracleBinding[] = Object.freeze([
  { id: 'oracle:convergence-r1:E01', sourceCaseId: 'E01', judgePath: 'scripts/eval/convergence-r1/judge.ts' },
  { id: 'oracle:convergence-r1:E04', sourceCaseId: 'E04', judgePath: 'scripts/eval/convergence-r1/judge.ts' },
]);

const FIXED_CASES = new Map<string, UserCase>([['E01', E01], ['E04', E04]]);

export function resolveFixedOracle(oracleId: string): FixedOracleBinding {
  const binding = FIXED_ORACLES.find((entry) => entry.id === oracleId);
  if (binding === undefined) throw new Error(`未知 fixed oracleId：${oracleId}`);
  return binding;
}

export function loadFixedCanary(sourceCaseId: string): UserCase {
  const caseDef = FIXED_CASES.get(sourceCaseId);
  if (caseDef === undefined) throw new Error(`未知 fixed sourceCaseId：${sourceCaseId}`);
  return caseDef;
}

function readJsonl(filePath: string): ReplyLineLike[] {
  const text = requireRead(filePath);
  return text.split('\n').filter((line) => line.trim() !== '').map((line) => JSON.parse(line) as ReplyLineLike);
}

function requireRead(filePath: string): string {
  try {
    return readFileSync(filePath, 'utf8');
  } catch (error) {
    throw new Error(`读取 ${repoRelative(filePath)} 失败：${error instanceof Error ? error.message : String(error)}`);
  }
}

function verdictFromExit(code: number | null | undefined): ResultEnvelope['verdict'] {
  if (code === 0) return 'PASS';
  if (code === 1) return 'FAIL';
  return 'INCONCLUSIVE';
}

function messageFromJudgment(judgment: JudgmentLike | undefined): string {
  const reasons = judgment?.deterministic?.verdict === 'INCONCLUSIVE'
    ? judgment.inconclusiveReasons
    : judgment?.deterministic?.verdict === 'FAIL' ? [] : judgment?.inconclusiveReasons;
  return reasons !== undefined && reasons.length > 0 ? reasons.join('; ') : 'fixed runner 未给出可判结论';
}

/** Run exactly one existing convergence-r1 canary through its frozen harness. */
export async function runFixedCase(request: FixedRunRequest): Promise<SidecarResult> {
  const { caseDef, trial, sidecarDir, signal } = request;
  const binding = resolveFixedOracle(caseDef.oracleId);
  const sourceCase = loadFixedCanary(caseDef.sourceCaseId);
  const fixture = resolveFixtureDeclaration(caseDef.fixtureId);
  mkdirSync(sidecarDir, { recursive: true });
  const legacyOut = path.join(sidecarDir, 'legacy');
  const tsxLoader = import.meta.resolve('tsx');
  const args = [
    '--import', tsxLoader,
    path.join(REPO_ROOT, 'scripts/eval/convergence-r1/runner.ts'),
    '--case', sourceCase.id,
    '--trial', String(trial),
    '--out-dir', legacyOut,
    '--concurrency', '1',
  ];

  let processResult: ProcessResult | undefined;
  let processError: ChildProcessError | null = null;
  try {
    processResult = await runProcess(process.execPath, args, {
      cwd: REPO_ROOT,
      env: process.env,
      signal,
    });
  } catch (error) {
    processError = error instanceof ChildProcessError
      ? error
      : new ChildProcessError('FIXED_PROCESS_ERROR', error instanceof Error ? error.message : String(error));
  }
  const stdout = processResult?.stdout ?? processError?.stdout ?? '';
  const stderr = processResult?.stderr ?? processError?.stderr ?? '';
  writeFileSync(path.join(sidecarDir, 'runner.stdout.log'), stdout, 'utf8');
  writeFileSync(path.join(sidecarDir, 'runner.stderr.log'), stderr, 'utf8');

  const trialDir = path.join(legacyOut, 'runs', sourceCase.id, `trial-${trial}`);
  const required = [
    'inputs.json', 'audit.jsonl', 'audit.index.json', 'executions.json', 'toolcalls.jsonl',
    'reply.jsonl', 'meta.json', 'transcript.main.json', 'judgment.json', 'leak.json', 'shape.json',
  ];
  const evidenceComplete = required.every((name) => fileExists(path.join(trialDir, name)))
    && processResult !== undefined;

  let judgment: JudgmentLike | undefined;
  try {
    judgment = readJson<JudgmentLike>(path.join(trialDir, 'judgment.json'));
  } catch {
    judgment = undefined;
  }
  let reply = '';
  try {
    const replies = readJsonl(path.join(trialDir, 'reply.jsonl'));
    reply = replies.at(-1)?.text ?? '';
  } catch {
    reply = '';
  }
  const rawOracleVerdict = judgment?.deterministic?.verdict;
  const oracleVerdict: ResultEnvelope['oracleVerdict'] = rawOracleVerdict === 'PASS'
    || rawOracleVerdict === 'FAIL' || rawOracleVerdict === 'INCONCLUSIVE'
    ? rawOracleVerdict
    : 'INCONCLUSIVE';
  const verdict = verdictFromExit(processResult?.code);
  const identityMatches = judgment?.caseId === caseDef.caseId && judgment?.trial === trial;
  const protocolValid = processError === null
    && [0, 1, 2].includes(processResult?.code ?? -1)
    && identityMatches
    && ['PASS', 'FAIL', 'INCONCLUSIVE'].includes(oracleVerdict);
  const error: ResultEnvelope['error'] = verdict === 'INCONCLUSIVE'
    ? {
        code: processError?.code ?? 'FIXED_RUN_INCONCLUSIVE',
        message: processError?.message ?? messageFromJudgment(judgment),
      }
    : null;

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
      protocolValid,
      notBlocked: true,
    },
    evidence: { root: '', envelope: '', manifestSha256: '', files: [] },
    error,
  };
  return writeEnvelopeSidecar(sidecarDir, envelope);
}
