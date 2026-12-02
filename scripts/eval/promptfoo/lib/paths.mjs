import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, readdirSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

export const PROMPTFOO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
export const REPO_ROOT = path.resolve(PROMPTFOO_ROOT, '../../..');
export const CASE_FILES = Object.freeze([
  path.join(PROMPTFOO_ROOT, 'cases', 'fixed.yaml'),
  path.join(PROMPTFOO_ROOT, 'cases', 'sim.yaml'),
]);
export const DEFAULT_OUTPUT_ROOT = path.join(REPO_ROOT, '.runtime', 'promptfoo');

export function sha256Hex(value) {
  return createHash('sha256').update(value).digest('hex');
}

export function isInsideRoot(root, target) {
  const relative = path.relative(path.resolve(root), path.resolve(target));
  return relative === '' || (!relative.startsWith('..') && !path.isAbsolute(relative));
}

export function assertInsideRoot(root, target, label = 'path') {
  if (!isInsideRoot(root, target)) throw new Error(`${label} 必须位于 ${path.relative(REPO_ROOT, root) || root} 之内`);
  return target;
}

export function repoRelative(absolutePath) {
  const relative = path.relative(REPO_ROOT, path.resolve(absolutePath));
  if (relative === '' || relative.startsWith('..') || path.isAbsolute(relative)) {
    throw new Error(`证据路径必须位于仓内：${absolutePath}`);
  }
  return relative.split(path.sep).join('/');
}

export function safeSegment(value, label) {
  if (typeof value !== 'string' || !/^[A-Za-z0-9][A-Za-z0-9._-]*$/.test(value)) {
    throw new Error(`${label} 含非法字符：${String(value)}`);
  }
  return value;
}

export function caseTrialDir(outRoot, caseId, trial) {
  if (!Number.isSafeInteger(trial) || trial < 1) throw new Error(`trial 必须是正整数：${String(trial)}`);
  return path.join(outRoot, safeSegment(caseId, 'caseId'), `trial-${trial}`);
}

function canonicalJson(value) {
  return JSON.stringify(value);
}

export function collectEvidenceFiles(root, directory) {
  assertInsideRoot(root, directory, '证据目录');
  if (!existsSync(directory)) return [];
  const files = [];
  const visit = (current) => {
    for (const entry of readdirSync(current, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name))) {
      const absolute = path.join(current, entry.name);
      if (entry.isDirectory()) {
        visit(absolute);
        continue;
      }
      if (!entry.isFile() || entry.name === 'envelope.json') continue;
      const bytes = readFileSync(absolute);
      files.push({ path: repoRelative(absolute), sha256: sha256Hex(bytes), bytes: bytes.length });
    }
  };
  visit(directory);
  return files;
}

export function writeEnvelopeSidecar(sidecarDir, envelope) {
  assertInsideRoot(REPO_ROOT, sidecarDir, 'sidecar 目录');
  mkdirSync(sidecarDir, { recursive: true });
  const files = collectEvidenceFiles(REPO_ROOT, sidecarDir);
  const envelopePath = path.join(sidecarDir, 'envelope.json');
  const finalized = {
    ...envelope,
    evidence: {
      ...envelope.evidence,
      root: repoRelative(sidecarDir),
      envelope: repoRelative(envelopePath),
      manifestSha256: sha256Hex(canonicalJson(files)),
      files,
    },
  };
  const bytes = `${JSON.stringify(finalized, null, 2)}\n`;
  writeFileSync(envelopePath, bytes, 'utf8');
  return { envelope: finalized, envelopePath, sha256: sha256Hex(bytes), fileCount: files.length };
}

export function readJson(filePath) {
  return JSON.parse(readFileSync(filePath, 'utf8'));
}

export function fileExists(filePath) {
  try {
    return statSync(filePath).isFile();
  } catch {
    return false;
  }
}
