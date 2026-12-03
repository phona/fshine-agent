import { readFileSync } from 'node:fs';
import path from 'node:path';

import Ajv2020 from 'ajv/dist/2020.js';

import { PROMPTFOO_ROOT, REPO_ROOT, isInsideRoot, readJson, sha256Hex } from '../lib/paths.mjs';

const resultSchema = readJson(path.join(PROMPTFOO_ROOT, 'schema', 'result.schema.json'));
const ajv = new Ajv2020({ allErrors: true, strict: false });
const validateResult = ajv.compile(resultSchema);
const GUARD_KEYS = ['oracleBound', 'fixtureBound', 'evidenceComplete', 'protocolValid', 'notBlocked'];
const SUMMARY_KEYS = [
  'schemaVersion', 'caseId', 'trial', 'kind', 'oracleId', 'fixtureId', 'status', 'verdict',
  'oracleVerdict', 'guards', 'evidence', 'replySha256', 'error',
];

function failure(reasons) {
  return { pass: false, score: 0, reason: reasons.join('; ') };
}

/**
 * Promptfoo assertion for the migration contract only. It validates envelope,
 * verdict/guards and sidecar evidence integrity; business criteria stay in the
 * existing convergence-r1/SimCase oracles.
 */
export default async function fshineCaseAssertion(output, context = {}) {
  const reasons = [];
  try {
    const testCase = context.test?.metadata?.fshineCase;
    const metadata = context.providerResponse?.metadata ?? context.metadata;
    const summary = metadata?.fshineResult;
    if (testCase === undefined || testCase === null) return failure(['test metadata 缺少 fshineCase']);
    if (summary === undefined || summary === null) return failure(['response metadata 缺少 fshineResult']);
    for (const key of Object.keys(summary)) {
      if (!SUMMARY_KEYS.includes(key)) reasons.push(`fshineResult 含非摘要字段：${key}`);
    }
    if (summary.evidence === null || summary.evidence === undefined) return failure(['fshineResult.evidence 缺失']);
    if (typeof summary.evidence.envelope !== 'string' || typeof summary.evidence.sha256 !== 'string') {
      return failure(['fshineResult.evidence.envelope/sha256 缺失']);
    }

    const envelopePath = path.resolve(REPO_ROOT, summary.evidence.envelope);
    if (!isInsideRoot(REPO_ROOT, envelopePath)) return failure(['sidecar 路径越出仓根']);
    const envelopeBytes = readFileSync(envelopePath);
    if (sha256Hex(envelopeBytes) !== summary.evidence.sha256) reasons.push('sidecar sha256 与 response metadata 不一致');
    const envelope = JSON.parse(envelopeBytes.toString('utf8'));
    if (!validateResult(envelope)) {
      return failure([`result schema 校验失败：${(validateResult.errors ?? []).map((error) => `${error.instancePath || '/'} ${error.message}`).join('; ')}`]);
    }

    for (const key of ['caseId', 'kind', 'oracleId', 'fixtureId']) {
      if (testCase[key] !== envelope[key]) reasons.push(`fshineCase.${key} 与 envelope 不一致`);
    }
    for (const key of ['schemaVersion', 'caseId', 'trial', 'kind', 'oracleId', 'fixtureId', 'status', 'verdict', 'oracleVerdict']) {
      if (summary[key] !== envelope[key]) reasons.push(`fshineResult.${key} 与 envelope 不一致`);
    }
    if (output !== envelope.reply) reasons.push('provider output 与 envelope.reply 不一致');
    if (summary.replySha256 !== sha256Hex(envelope.reply)) reasons.push('replySha256 与 envelope.reply 不一致');
    if (summary.evidence.fileCount !== envelope.evidence.files.length) reasons.push('evidence.fileCount 与 envelope 不一致');
    if (summary.evidence.root !== envelope.evidence.root) reasons.push('evidence.root 与 envelope 不一致');

    const manifestBytes = JSON.stringify(envelope.evidence.files);
    if (sha256Hex(manifestBytes) !== envelope.evidence.manifestSha256) reasons.push('evidence.manifestSha256 不一致');
    for (const file of envelope.evidence.files) {
      const absolute = path.resolve(REPO_ROOT, file.path);
      if (!isInsideRoot(REPO_ROOT, absolute)) {
        reasons.push(`证据路径越出仓根：${file.path}`);
        continue;
      }
      let bytes;
      try {
        bytes = readFileSync(absolute);
      } catch {
        reasons.push(`证据文件缺失：${file.path}`);
        continue;
      }
      if (bytes.length !== file.bytes) reasons.push(`证据字节数不一致：${file.path}`);
      if (sha256Hex(bytes) !== file.sha256) reasons.push(`证据 sha256 不一致：${file.path}`);
    }

    for (const key of GUARD_KEYS) {
      if (summary.guards?.[key] !== true || envelope.guards[key] !== true) reasons.push(`guard 未通过：${key}`);
    }
    if (envelope.verdict !== 'PASS') reasons.push(`verdict=${envelope.verdict}`);
    if (envelope.oracleVerdict !== 'PASS') reasons.push(`oracleVerdict=${envelope.oracleVerdict}`);
    if (envelope.status !== 'completed') reasons.push(`status=${envelope.status}`);
    if (envelope.error !== null) reasons.push(`envelope.error=${envelope.error.code}`);
    if (reasons.length > 0) return failure(reasons);
    return { pass: true, score: 1, reason: 'envelope/verdict/guards/evidence 全部通过' };
  } catch (error) {
    return failure([`断言异常：${error instanceof Error ? error.message : String(error)}`]);
  }
}

export { fshineCaseAssertion };
