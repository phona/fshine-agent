import { mkdirSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { REPO_ROOT, assertInsideRoot, writeEnvelopeSidecar, type ResultEnvelope, type SidecarResult } from '../lib/paths.mjs';
import { runFixedCase, type FixedCaseDefinition } from './fixed';
import { runSimCase, type SimCaseDefinition } from './sim';
import { runExplorationCase, type ExplorationCatalogEntry } from './exploration';

export type CaseDefinition = FixedCaseDefinition | SimCaseDefinition | ExplorationCatalogEntry;

export interface RunCaseRequest {
  readonly caseDef: CaseDefinition;
  readonly trial: number;
  readonly sidecarDir: string;
  readonly signal?: AbortSignal;
}

function blockedResult(request: RunCaseRequest): SidecarResult {
  const { caseDef, trial, sidecarDir } = request;
  mkdirSync(sidecarDir, { recursive: true });
  const reason = caseDef.blocked?.reason ?? '';
  writeFileSync(path.join(sidecarDir, 'blocked.json'), `${JSON.stringify({ caseId: caseDef.caseId, trial, reason }, null, 2)}\n`, 'utf8');
  const envelope: ResultEnvelope = {
    schemaVersion: 1,
    caseId: caseDef.caseId,
    trial,
    kind: caseDef.kind,
    oracleId: caseDef.oracleId,
    fixtureId: caseDef.fixtureId,
    status: 'blocked',
    verdict: 'BLOCKED',
    oracleVerdict: 'BLOCKED',
    reply: reason,
    guards: {
      oracleBound: true,
      fixtureBound: true,
      evidenceComplete: true,
      protocolValid: true,
      notBlocked: false,
    },
    evidence: { root: '', envelope: '', manifestSha256: '', files: [] },
    error: { code: 'CASE_BLOCKED', message: reason },
  };
  return writeEnvelopeSidecar(sidecarDir, envelope);
}

export async function runCase(request: RunCaseRequest): Promise<SidecarResult> {
  const { caseDef, trial, sidecarDir } = request;
  assertInsideRoot(REPO_ROOT, sidecarDir, 'Promptfoo sidecar');
  if (!Number.isSafeInteger(trial) || trial < 1) throw new Error(`trial 必须是正整数：${String(trial)}`);
  if (caseDef.blocked !== null && caseDef.blocked !== undefined) return blockedResult(request);
  if (caseDef.kind === 'fixed') return runFixedCase({ ...request, caseDef });
  if (caseDef.kind === 'sim') return runSimCase({ ...request, caseDef });
  if (caseDef.kind === 'exploration') return runExplorationCase({ ...request, caseDef });
  throw new Error('未知 case kind');
}

async function readStdin(): Promise<string> {
  const chunks: Buffer[] = [];
  for await (const chunk of process.stdin) chunks.push(Buffer.from(chunk));
  return Buffer.concat(chunks).toString('utf8');
}

async function main(): Promise<void> {
  const controller = new AbortController();
  const onTerminate = () => controller.abort();
  process.once('SIGTERM', onTerminate);
  process.once('SIGINT', onTerminate);
  try {
    const raw = await readStdin();
    const request = JSON.parse(raw) as RunCaseRequest;
    const result = await runCase({
      ...request,
      signal: AbortSignal.any([controller.signal, ...(request.signal ? [request.signal] : [])]),
    });
    process.stdout.write(`${JSON.stringify({ envelope: result.envelope.evidence.envelope, sha256: result.sha256 })}\n`);
  } catch (error) {
    process.stderr.write(`${error instanceof Error ? error.stack ?? error.message : String(error)}\n`);
    process.exitCode = 2;
  } finally {
    process.off('SIGTERM', onTerminate);
    process.off('SIGINT', onTerminate);
  }
}

if (process.argv[1] !== undefined && path.resolve(process.argv[1]) === path.resolve(fileURLToPath(import.meta.url))) {
  await main();
}
