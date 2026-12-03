import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, readdirSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { parse as parseYaml } from 'yaml';

export const PROMPTFOO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
export const REPO_ROOT = path.resolve(PROMPTFOO_ROOT, '../../..');

function compareText(left, right) {
  return left < right ? -1 : left > right ? 1 : 0;
}

function readDocumentOrder(file) {
  let document;
  try {
    document = parseYaml(readFileSync(file, 'utf8'));
  } catch (error) {
    throw new Error(`无法解析用例文档 ${file}：${error instanceof Error ? error.message : String(error)}`);
  }
  if (document === null || typeof document !== 'object' || Array.isArray(document)) {
    throw new Error(`用例文档必须是对象：${file}`);
  }
  if (!Number.isSafeInteger(document.order) || document.order < 0) {
    throw new Error(`用例文档 order 必须是非负安全整数：${file}`);
  }
  return document.order;
}

/** Discover legacy single files and chapter files, then order documents by their manual order. */
export function discoverCaseFiles(root = PROMPTFOO_ROOT) {
  const casesRoot = path.join(root, 'cases');
  const candidates = [];
  for (const suite of ['fixed', 'sim']) {
    const singleFile = path.join(casesRoot, `${suite}.yaml`);
    if (fileExists(singleFile)) candidates.push(singleFile);

    const directory = path.join(casesRoot, suite);
    try {
      if (!statSync(directory).isDirectory()) continue;
    } catch {
      continue;
    }
    for (const entry of readdirSync(directory, { withFileTypes: true }).sort((a, b) => compareText(a.name, b.name))) {
      if (entry.isFile() && entry.name.endsWith('.yaml')) candidates.push(path.join(directory, entry.name));
    }
  }
  return [...new Set(candidates)]
    .map((file) => ({ file, order: readDocumentOrder(file) }))
    .sort((left, right) => left.order - right.order || compareText(left.file, right.file))
    .map(({ file }) => file);
}

export function loadCaseDocuments(root = PROMPTFOO_ROOT) {
  return discoverCaseFiles(root).map((file) => {
    let document;
    try {
      document = parseYaml(readFileSync(file, 'utf8'));
    } catch (error) {
      throw new Error(`无法解析用例文档 ${file}：${error instanceof Error ? error.message : String(error)}`);
    }
    return {
      file: path.relative(root, file).split(path.sep).join('/'),
      document,
    };
  });
}

export const CASE_FILES = Object.freeze(discoverCaseFiles());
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
