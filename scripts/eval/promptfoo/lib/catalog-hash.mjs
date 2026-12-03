import { sha256Hex } from './paths.mjs';

function compareText(left, right) {
  return left < right ? -1 : left > right ? 1 : 0;
}

function normalize(value) {
  if (Array.isArray(value)) return value.map(normalize);
  if (value !== null && typeof value === 'object') {
    const output = Object.create(null);
    for (const key of Object.keys(value).sort(compareText)) output[key] = normalize(value[key]);
    return output;
  }
  return value;
}

function stableStringify(value) {
  return JSON.stringify(normalize(value));
}

function executableCase(caseDef) {
  if (caseDef === null || typeof caseDef !== 'object' || Array.isArray(caseDef)) {
    throw new Error('用例目录条目必须是对象');
  }
  if (typeof caseDef.caseId !== 'string' || caseDef.caseId.trim() === '') {
    throw new Error('用例目录条目缺少非空 caseId');
  }
  const { title: _title, ...executable } = caseDef;
  if (executable.kind === 'fixed' && executable.definition !== null && typeof executable.definition === 'object' && !Array.isArray(executable.definition)) {
    const { title: _definitionTitle, ...definition } = executable.definition;
    executable.definition = definition;
  }
  return executable;
}

/**
 * Canonical executable projection: document partitioning and manual chapter/order/title
 * metadata do not affect the bytes; executable case order is normalized by caseId.
 */
export function canonicalExecutableCatalog(catalog) {
  if (catalog === null || typeof catalog !== 'object' || !Array.isArray(catalog.documents)) {
    throw new Error('用例目录必须包含 documents 数组');
  }
  if (catalog.documents.length === 0) throw new Error('用例目录不能为空');

  const cases = [];
  const suites = new Set();
  const seenCaseIds = new Set();
  let schemaVersion;
  for (const entry of catalog.documents) {
    if (entry === null || typeof entry !== 'object' || Array.isArray(entry)) {
      throw new Error('用例目录 documents 条目必须是对象');
    }
    const { document } = entry;
    if (document === null || typeof document !== 'object' || Array.isArray(document)) {
      throw new Error('用例文档必须是对象');
    }
    if (document.schemaVersion !== 2) {
      throw new Error(`用例文档 schemaVersion 必须是 2：${String(document.schemaVersion)}`);
    }
    if (schemaVersion === undefined) schemaVersion = document.schemaVersion;
    if (document.schemaVersion !== schemaVersion) throw new Error('用例目录包含混合 schemaVersion');
    if (document.suite !== 'fixed' && document.suite !== 'sim') {
      throw new Error(`用例文档 suite 必须是 fixed 或 sim：${String(document.suite)}`);
    }
    suites.add(document.suite);
    if (!Array.isArray(document.cases)) throw new Error('用例文档必须包含 cases 数组');

    for (const caseDef of document.cases) {
      const executable = executableCase(caseDef);
      if (seenCaseIds.has(executable.caseId)) throw new Error(`用例 caseId 重复：${executable.caseId}`);
      seenCaseIds.add(executable.caseId);
      cases.push(executable);
    }
  }
  if (cases.length === 0) throw new Error('用例目录不能为空');
  cases.sort((left, right) => compareText(left.caseId, right.caseId));
  return stableStringify({ schemaVersion, suites: [...suites].sort(compareText), cases });
}

export function executableCatalogHash(catalog) {
  return sha256Hex(canonicalExecutableCatalog(catalog));
}
