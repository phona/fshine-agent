/**
 * 主 CI 的轻量手册目录守卫：只用根依赖 yaml，不导入/安装 Promptfoo。
 * 检查章节 YAML、caseId 身份与必需绑定、Sim 真值卫生；可执行目录漂移由 freeze 的哈希拦截。
 */
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { parse as parseYaml } from 'yaml';
import { describe, expect, it } from 'vitest';
import { executableCatalogHash } from './promptfoo/lib/catalog-hash.mjs';
import { simCaseFromYaml, type SimCaseDefinition } from './promptfoo/runner/sim-cases';
import { SIM_CASE_ORACLES } from './sim/cases/oracle-registry';
import { simTruthHygieneErrors } from './sim/cases/truth-hygiene';
import { resolveOracle } from './sim/oracle';

export const REPO_ROOT = path.resolve(__dirname, '../..');
export const CASES_ROOT = path.join(REPO_ROOT, 'scripts/eval/promptfoo/cases');
const REQUIRED = ['caseId', 'kind', 'title', 'sourceCaseId', 'fixtureId', 'oracleId', 'trials', 'blocked'] as const;

export interface CatalogDocument {
  file: string;
  document: {
    schemaVersion: 2;
    suite: 'fixed' | 'sim';
    chapter: string;
    order: number;
    cases: Array<Record<string, unknown>>;
  };
}

export function discoverChapterFiles(root = CASES_ROOT): string[] {
  const files: string[] = [];
  for (const suite of ['fixed', 'sim']) {
    const monolithic = path.join(root, `${suite}.yaml`);
    if (existsSync(monolithic)) files.push(monolithic);
    const directory = path.join(root, suite);
    if (!existsSync(directory)) continue;
    for (const entry of readdirSync(directory, { withFileTypes: true })) {
      if (entry.isFile() && entry.name.endsWith('.yaml')) files.push(path.join(directory, entry.name));
    }
  }
  return files.sort();
}

export function loadChapterDocuments(root = CASES_ROOT): CatalogDocument[] {
  return discoverChapterFiles(root).map((file) => {
    const document = parseYaml(readFileSync(file, 'utf8')) as CatalogDocument['document'];
    return { file: path.relative(root, file).split(path.sep).join('/'), document };
  });
}

export function validateCatalogDocuments(documents: readonly CatalogDocument[]): string[] {
  const errors: string[] = [];
  const ids = new Set<string>();
  const orders = new Map<number, string>();
  const suites = new Set<string>();
  for (const { file, document } of documents) {
    if (document === null || typeof document !== 'object' || Array.isArray(document)) {
      errors.push(`${file}: 文档必须是对象`);
      continue;
    }
    if (document.schemaVersion !== 2) errors.push(`${file}: schemaVersion 必须是 2`);
    if (!['fixed', 'sim'].includes(document.suite)) errors.push(`${file}: suite 非法`);
    suites.add(document.suite);
    if (typeof document.chapter !== 'string' || document.chapter.trim() === '') errors.push(`${file}: chapter 为空`);
    if (!Number.isSafeInteger(document.order) || document.order < 0) errors.push(`${file}: order 非法`);
    else if (orders.has(document.order)) errors.push(`${file}: order 与 ${orders.get(document.order)} 重复`);
    else orders.set(document.order, file);
    if (!Array.isArray(document.cases) || document.cases.length === 0) {
      errors.push(`${file}: cases 必须是非空数组`);
      continue;
    }
    for (const [index, caseDef] of document.cases.entries()) {
      const label = `${file}:cases[${index}]`;
      if (caseDef === null || typeof caseDef !== 'object' || Array.isArray(caseDef)) {
        errors.push(`${label}: 用例必须是对象`);
        continue;
      }
      for (const key of REQUIRED) if (!Object.hasOwn(caseDef, key)) errors.push(`${label}: 缺必需绑定 ${key}`);
      const id = caseDef.caseId;
      if (typeof id !== 'string' || !/^[A-Za-z0-9][A-Za-z0-9._-]*$/.test(id)) errors.push(`${label}: caseId 非法`);
      else if (ids.has(id)) errors.push(`${label}: caseId 重复 ${id}`);
      else ids.add(id);
      if (caseDef.kind !== document.suite) errors.push(`${label}: kind 与 suite 不一致`);
      for (const key of ['sourceCaseId', 'fixtureId', 'oracleId'] as const) {
        if (typeof caseDef[key] !== 'string' || (caseDef[key] as string).trim() === '') errors.push(`${label}: ${key} 为空`);
      }
      if (!Number.isSafeInteger(caseDef.trials) || Number(caseDef.trials) < 1) errors.push(`${label}: trials 非法`);
    }
  }
  for (const suite of ['fixed', 'sim']) if (!suites.has(suite)) errors.push(`缺少 ${suite} 文档`);
  return errors;
}

export function validateSimTruthHygiene(documents: readonly CatalogDocument[]): string[] {
  const errors: string[] = [];
  for (const { file, document } of documents) {
    if (document.suite !== 'sim') continue;
    for (const [index, caseDef] of document.cases.entries()) {
      const label = `${file}:cases[${index}]${typeof caseDef.caseId === 'string' ? `:${caseDef.caseId}` : ''}`;
      try {
        if (typeof caseDef.oracleId !== 'string') throw new Error('oracleId 必须是非空文本');
        const projected = simCaseFromYaml(caseDef as unknown as SimCaseDefinition);
        const oracle = resolveOracle(caseDef.oracleId, SIM_CASE_ORACLES);
        for (const error of simTruthHygieneErrors(projected, oracle)) errors.push(`${label}: ${error}`);
      } catch (error) {
        errors.push(`${label}: ${error instanceof Error ? error.message : String(error)}`);
      }
    }
  }
  return errors;
}

export function checkFrozenCatalog(documents: readonly CatalogDocument[], root = REPO_ROOT): string[] {
  const lockPath = path.join(root, 'scripts/eval/convergence-r1/criteria.lock');
  const lock = JSON.parse(readFileSync(lockPath, 'utf8')) as { catalogSha256?: string };
  if (typeof lock.catalogSha256 !== 'string') return ['criteria.lock 缺 catalogSha256，请运行 freeze'];
  const actual = executableCatalogHash({ documents });
  return actual === lock.catalogSha256 ? [] : [`可执行目录漂移：expected=${lock.catalogSha256} actual=${actual}，请运行 freeze`];
}

describe('manual catalog guard (root dependencies only)', () => {
  it('章节 YAML 可解析、caseId 唯一、必需绑定存在、Sim 真值卫生且冻结哈希匹配', () => {
    const documents = loadChapterDocuments();
    expect(validateCatalogDocuments(documents)).toEqual([]);
    expect(validateSimTruthHygiene(documents)).toEqual([]);
    expect(checkFrozenCatalog(documents)).toEqual([]);
  });

  it('反向绊线：重复 id/order、缺绑定、空目录都能变红', () => {
    const base = loadChapterDocuments();
    const duplicateId = structuredClone(base);
    duplicateId[1]!.document.cases[0]!.caseId = duplicateId[0]!.document.cases[0]!.caseId;
    expect(validateCatalogDocuments(duplicateId).join('\n')).toContain('caseId 重复');
    const duplicateOrder = structuredClone(base);
    duplicateOrder[1]!.document.order = duplicateOrder[0]!.document.order;
    expect(validateCatalogDocuments(duplicateOrder).join('\n')).toContain('order');
    const missing = structuredClone(base);
    delete missing[0]!.document.cases[0]!.oracleId;
    expect(validateCatalogDocuments(missing).join('\n')).toContain('缺必需绑定 oracleId');
    const invalid = structuredClone(base);
    invalid[0]!.document.cases = [];
    expect(validateCatalogDocuments(invalid).join('\n')).toContain('非空数组');
  });

  it('反向绊线：Sim 真值缺失或写进用例字段必须变红', () => {
    const base = loadChapterDocuments();
    const documentIndex = base.findIndex(({ document }) => document.suite === 'sim');
    const document = base[documentIndex]!.document;
    const caseIndex = document.cases.findIndex((caseDef) => {
      try {
        return resolveOracle(String(caseDef.oracleId), SIM_CASE_ORACLES).truthPatterns.length > 0;
      } catch {
        return false;
      }
    });
    expect(caseIndex, 'Sim 目录必须有带真值模式的用例').toBeGreaterThanOrEqual(0);
    const target = document.cases[caseIndex]!;
    const pattern = resolveOracle(String(target.oracleId), SIM_CASE_ORACLES).truthPatterns[0]!;

    const truthMissing = structuredClone(base);
    truthMissing[documentIndex]!.document.cases[caseIndex]!.forbiddenKnowledge = [];
    expect(validateSimTruthHygiene(truthMissing).join('\n')).toContain('forbiddenKnowledge 缺真值');

    const leaked = structuredClone(base);
    leaked[documentIndex]!.document.cases[caseIndex]!.goal = `${String(target.goal)} ${pattern}`;
    expect(validateSimTruthHygiene(leaked).join('\n')).toContain('泄漏真值');
  });

  it('反向绊线：锁缺失或可执行目录漂移时 checkFrozenCatalog 变红', () => {
    const documents = loadChapterDocuments();
    const root = mkdtempSync(path.join(tmpdir(), 'catalog-freeze-'));
    try {
      mkdirSync(path.join(root, 'scripts/eval/convergence-r1'), { recursive: true });
      const lockPath = path.join(root, 'scripts/eval/convergence-r1/criteria.lock');
      writeFileSync(lockPath, '{}\n');
      expect(checkFrozenCatalog(documents, root).join('\n')).toContain('缺 catalogSha256');
      writeFileSync(lockPath, JSON.stringify({ catalogSha256: '0'.repeat(64) }));
      expect(checkFrozenCatalog(documents, root).join('\n')).toContain('可执行目录漂移');
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it('反向绊线：手册元数据不改变冻结哈希，可执行字段改变即漂移', () => {
    const documents = loadChapterDocuments();
    const before = executableCatalogHash({ documents });
    const metadataOnly = structuredClone(documents);
    for (const { document } of metadataOnly) {
      document.chapter = '改写章节';
      document.order = 999;
      for (const caseDef of document.cases) caseDef.title = '改写标题';
    }
    expect(executableCatalogHash({ documents: metadataOnly })).toBe(before);
    const drift = structuredClone(documents);
    drift[0]!.document.cases[0]!.trials = 99;
    expect(executableCatalogHash({ documents: drift })).not.toBe(before);
  });
});
