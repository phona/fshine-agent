import { randomUUID } from 'node:crypto';
import path from 'node:path';

import { runProcess } from '../lib/child-process.mjs';
import { DEFAULT_OUTPUT_ROOT, PROMPTFOO_ROOT, REPO_ROOT, caseTrialDir, readJson, sha256Hex } from '../lib/paths.mjs';

export function trialFromContext(context = {}) {
  const repeatIndex = context.repeatIndex ?? 0;
  const trialOffset = context.test?.metadata?.fshineCase?.trialOffset ?? context.vars?.trialOffset ?? 0;
  if (!Number.isSafeInteger(repeatIndex) || repeatIndex < 0) {
    throw new Error(`Promptfoo repeatIndex 非法：${String(repeatIndex)}`);
  }
  if (!Number.isSafeInteger(trialOffset) || trialOffset < 0) {
    throw new Error(`Promptfoo trialOffset 非法：${String(trialOffset)}`);
  }
  return repeatIndex + trialOffset + 1;
}

export function buildProviderRequest({ caseDef, trial, runId, outRoot }) {
  if (typeof caseDef?.caseId !== 'string' || typeof caseDef?.kind !== 'string') {
    throw new Error('test metadata 缺少 fshineCase.caseId/kind');
  }
  const safeRunId = typeof runId === 'string' && runId.trim() !== '' ? runId : randomUUID();
  if (!/^[A-Za-z0-9][A-Za-z0-9._-]*$/.test(safeRunId)) throw new Error(`runId 含非法字符：${safeRunId}`);
  const sidecarRoot = outRoot ?? path.join(DEFAULT_OUTPUT_ROOT, safeRunId);
  const sidecarDir = caseTrialDir(path.resolve(REPO_ROOT, sidecarRoot), caseDef.caseId, trial);
  return { caseDef, trial, sidecarDir };
}

export function summarizeEnvelope(envelope, sha256) {
  return {
    schemaVersion: envelope.schemaVersion,
    caseId: envelope.caseId,
    trial: envelope.trial,
    kind: envelope.kind,
    oracleId: envelope.oracleId,
    fixtureId: envelope.fixtureId,
    status: envelope.status,
    verdict: envelope.verdict,
    oracleVerdict: envelope.oracleVerdict,
    guards: envelope.guards,
    evidence: {
      root: envelope.evidence.root,
      envelope: envelope.evidence.envelope,
      sha256,
      fileCount: envelope.evidence.files.length,
    },
    replySha256: sha256Hex(envelope.reply),
    error: envelope.error,
  };
}

function errorResponse(message, code = 'PROVIDER_ERROR') {
  return {
    error: message,
    metadata: {
      fshineResult: {
        schemaVersion: 1,
        status: 'inconclusive',
        verdict: 'INCONCLUSIVE',
        guards: {
          oracleBound: false,
          fixtureBound: false,
          evidenceComplete: false,
          protocolValid: false,
          notBlocked: false,
        },
        evidence: null,
        error: { code, message },
      },
    },
  };
}

export default class FshineProvider {
  id() {
    return 'fshine';
  }

  async callApi(_prompt, context = {}, options = {}) {
    let request;
    try {
      const caseDef = context.test?.metadata?.fshineCase;
      if (caseDef === undefined || caseDef === null) throw new Error('test metadata 缺少 fshineCase 命名空间');
      request = buildProviderRequest({
        caseDef,
        trial: trialFromContext(context),
        runId: process.env.FSHINE_PROMPTFOO_RUN_ID,
        outRoot: process.env.FSHINE_PROMPTFOO_SIDECAR_ROOT,
      });
    } catch (error) {
      return errorResponse(error instanceof Error ? error.message : String(error), 'INVALID_TEST_METADATA');
    }

    const args = [
      `--env-file-if-exists=${path.join(REPO_ROOT, '.env')}`,
      '--import', import.meta.resolve('tsx'),
      path.join(PROMPTFOO_ROOT, 'runner', 'run-case.ts'),
    ];
    let processResult;
    try {
      processResult = await runProcess(process.execPath, args, {
        cwd: REPO_ROOT,
        env: process.env,
        input: `${JSON.stringify(request)}\n`,
        signal: options.abortSignal,
      });
    } catch (error) {
      return errorResponse(error instanceof Error ? error.message : String(error), error?.code ?? 'CHILD_PROCESS_ERROR');
    }

    try {
      const lines = processResult.stdout.split('\n').map((line) => line.trim()).filter(Boolean);
      const completion = JSON.parse(lines.at(-1) ?? '');
      const envelope = readJson(path.resolve(REPO_ROOT, completion.envelope));
      return {
        output: envelope.reply,
        metadata: { fshineResult: summarizeEnvelope(envelope, completion.sha256) },
      };
    } catch (error) {
      const detail = processResult.stderr.trim().slice(-2000) || processResult.stdout.trim().slice(-2000);
      return errorResponse(`读取 fshine sidecar 失败：${error instanceof Error ? error.message : String(error)}${detail ? `; ${detail}` : ''}`, 'SIDECAR_ERROR');
    }
  }
}
