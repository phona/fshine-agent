import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';

import Ajv2020 from 'ajv/dist/2020.js';

import {
  CASE_FILES,
  PROMPTFOO_ROOT,
  discoverCaseFiles,
  loadCaseDocuments,
  readJson,
} from '../lib/paths.mjs';
import {
  canonicalExecutableCatalog,
  executableCatalogHash,
} from '../lib/catalog-hash.mjs';
import { lintCaseCatalog, loadCaseCatalog } from '../lib/lint-cases.mjs';

function clone(value) {
  return structuredClone(value);
}

function writeDocument(root, relativePath, document) {
  const absolutePath = path.join(root, relativePath);
  mkdirSync(path.dirname(absolutePath), { recursive: true });
  writeFileSync(absolutePath, `${JSON.stringify(document)}\n`, 'utf8');
  return absolutePath;
}

function fixtureCatalog() {
  const fixed = {
    schemaVersion: 2,
    suite: 'fixed',
    chapter: '固定评测',
    order: 10,
    cases: [
      { caseId: 'E02', kind: 'fixed', title: '第二例', sourceCaseId: 'E02', trials: 2, definition: { id: 'E02', title: '第二例', turns: ['第二问'] } },
      { caseId: 'E01', kind: 'fixed', title: '第一例', sourceCaseId: 'E01', trials: 3, definition: { id: 'E01', title: '第一例', turns: ['第一问'] } },
    ],
  };
  const sim = {
    schemaVersion: 2,
    suite: 'sim',
    chapter: '模拟评测',
    order: 20,
    cases: [
      { caseId: 'SIM-01', kind: 'sim', title: '模拟一', sourceCaseId: 'SIM-01', trials: 1, goal: '核对' },
    ],
  };
  return {
    documents: [
      { file: 'cases/sim.yaml', document: sim },
      { file: 'cases/fixed.yaml', document: fixed },
    ],
    cases: [...sim.cases, ...fixed.cases],
  };
}

test('case schema v2 requires document chapter/order and keeps additionalProperties closed', () => {
  const schema = readJson(path.join(PROMPTFOO_ROOT, 'schema', 'case.schema.json'));
  const validate = new Ajv2020({ allErrors: true, strict: false }).compile(schema);
  const catalog = loadCaseCatalog();
  const report = lintCaseCatalog(catalog);
  assert.equal(report.ok, true, report.errors.join('\n'));
  assert.ok(catalog.documents.every(({ document }) => document.schemaVersion === 2));
  assert.ok(catalog.documents.every(({ document }) => typeof document.chapter === 'string' && document.chapter.trim() !== ''));
  assert.ok(catalog.documents.every(({ document }) => Number.isSafeInteger(document.order)));

  const valid = clone(catalog.documents[0].document);
  assert.equal(validate(valid), true, JSON.stringify(validate.errors));

  const oldVersion = { ...clone(valid), schemaVersion: 1 };
  assert.equal(validate(oldVersion), false);

  const missingChapter = clone(valid);
  delete missingChapter.chapter;
  assert.equal(validate(missingChapter), false);

  const missingOrder = clone(valid);
  delete missingOrder.order;
  assert.equal(validate(missingOrder), false);

  const extra = { ...clone(valid), unexpected: true };
  assert.equal(validate(extra), false);
});

test('case discovery supports legacy files and per-suite directories in document order', () => {
  const root = mkdtempSync(path.join(os.tmpdir(), 'fshine-case-discovery-'));
  try {
    const documents = [
      ['cases/fixed.yaml', { schemaVersion: 2, suite: 'fixed', chapter: '旧固定', order: 40, cases: [] }],
      ['cases/sim.yaml', { schemaVersion: 2, suite: 'sim', chapter: '旧模拟', order: 20, cases: [] }],
      ['cases/fixed/10-first.yaml', { schemaVersion: 2, suite: 'fixed', chapter: '前章', order: 10, cases: [] }],
      ['cases/sim/30-last.yaml', { schemaVersion: 2, suite: 'sim', chapter: '后章', order: 30, cases: [] }],
      ['cases/fixed/nested/00-ignored.yaml', { schemaVersion: 2, suite: 'fixed', chapter: '嵌套', order: 0, cases: [] }],
      ['cases/fixed/00-ignored.yml', { schemaVersion: 2, suite: 'fixed', chapter: '扩展名', order: 0, cases: [] }],
    ];
    for (const [relativePath, document] of documents) writeDocument(root, relativePath, document);

    const discovered = discoverCaseFiles(root).map((file) => path.relative(root, file).split(path.sep).join('/'));
    assert.deepEqual(discovered, [
      'cases/fixed/10-first.yaml',
      'cases/sim.yaml',
      'cases/sim/30-last.yaml',
      'cases/fixed.yaml',
    ]);
    assert.deepEqual(
      loadCaseDocuments(root).map(({ file }) => file),
      discovered,
    );
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('case discovery uses a deterministic path tie-break and rejects missing document order', () => {
  const root = mkdtempSync(path.join(os.tmpdir(), 'fshine-case-order-'));
  try {
    writeDocument(root, 'cases/fixed/b.yaml', { schemaVersion: 2, suite: 'fixed', chapter: 'B', order: 1, cases: [] });
    writeDocument(root, 'cases/fixed/a.yaml', { schemaVersion: 2, suite: 'fixed', chapter: 'A', order: 1, cases: [] });
    assert.deepEqual(
      discoverCaseFiles(root).map((file) => path.basename(file)),
      ['a.yaml', 'b.yaml'],
    );

    writeDocument(root, 'cases/sim/missing-order.yaml', { schemaVersion: 2, suite: 'sim', chapter: '缺顺序', cases: [] });
    assert.throws(() => discoverCaseFiles(root), /order/);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('chapter catalog files remain discovered and lint after the schema upgrade', () => {
  assert.deepEqual(
    CASE_FILES.map((file) => path.relative(PROMPTFOO_ROOT, file).split(path.sep).join('/')),
    [
      'cases/fixed/10-query.yaml',
      'cases/fixed/20-failures.yaml',
      'cases/fixed/30-boundaries.yaml',
      'cases/sim/40-recall.yaml',
      'cases/sim/50-lifecycle.yaml',
      'cases/sim/60-finance.yaml',
      'cases/sim/70-write-blocked.yaml',
      'cases/sim/80-interaction.yaml',
    ],
  );
  const catalog = loadCaseCatalog();
  const report = lintCaseCatalog(catalog);
  assert.equal(report.ok, true, report.errors.join('\n'));

  const fixedOnly = {
    documents: catalog.documents.filter(({ document }) => document.suite === 'fixed'),
    cases: catalog.cases.filter((caseDef) => caseDef.kind === 'fixed'),
  };
  const fixedOnlyReport = lintCaseCatalog(fixedOnly);
  assert.equal(fixedOnlyReport.ok, false);
  assert.ok(fixedOnlyReport.errors.some((error) => error.includes('sim')));
});

test('canonical executable catalog ignores manual metadata, document partition, and input order', () => {
  const catalog = fixtureCatalog();
  const before = clone(catalog);
  const canonical = canonicalExecutableCatalog(catalog);
  assert.deepEqual(JSON.parse(canonical), {
    schemaVersion: 2,
    suites: ['fixed', 'sim'],
    cases: [
      { caseId: 'E01', kind: 'fixed', sourceCaseId: 'E01', trials: 3, definition: { id: 'E01', turns: ['第一问'] } },
      { caseId: 'E02', kind: 'fixed', sourceCaseId: 'E02', trials: 2, definition: { id: 'E02', turns: ['第二问'] } },
      { caseId: 'SIM-01', kind: 'sim', sourceCaseId: 'SIM-01', trials: 1, goal: '核对' },
    ],
  });
  assert.deepEqual(catalog, before, 'hashing must not mutate the source catalog');

  const reordered = fixtureCatalog();
  reordered.documents.reverse();
  reordered.documents[0].file = 'cases/sim/renamed.yaml';
  reordered.documents[0].document.chapter = '改写后的章节';
  reordered.documents[0].document.order = 999;
  reordered.documents[1].document.chapter = '另一章节';
  reordered.documents[1].document.order = -1;
  reordered.documents[1].document.cases.reverse();
  for (const caseDef of reordered.cases) {
    caseDef.title = `新标题-${caseDef.caseId}`;
    if (caseDef.definition !== undefined) caseDef.definition.title = `新定义标题-${caseDef.caseId}`;
  }
  reordered.cases.reverse();

  assert.equal(canonicalExecutableCatalog(reordered), canonical);
  assert.equal(executableCatalogHash(reordered), executableCatalogHash(catalog));
  assert.match(executableCatalogHash(catalog), /^[a-f0-9]{64}$/);

  const split = clone(catalog);
  const fixedDocument = split.documents.find(({ document }) => document.suite === 'fixed').document;
  const [firstCase, secondCase] = fixedDocument.cases;
  fixedDocument.cases = [firstCase];
  split.documents.push({
    file: 'cases/fixed/second-chapter.yaml',
    document: { schemaVersion: 2, suite: 'fixed', chapter: '拆出的第二章', order: 30, cases: [secondCase] },
  });
  assert.equal(executableCatalogHash(split), executableCatalogHash(catalog));
});

test('executable catalog hash changes for executable drift and fails closed on invalid identity', () => {
  const catalog = fixtureCatalog();
  const baseline = executableCatalogHash(catalog);

  const trials = clone(catalog);
  trials.documents[1].document.cases[0].trials = 4;
  assert.notEqual(executableCatalogHash(trials), baseline);

  const goal = clone(catalog);
  goal.documents[0].document.cases[0].goal = '改写目标';
  assert.notEqual(executableCatalogHash(goal), baseline);

  const suite = clone(catalog);
  suite.documents[0].document.suite = 'fixed';
  assert.notEqual(executableCatalogHash(suite), baseline);

  const oldVersion = clone(catalog);
  oldVersion.documents[0].document.schemaVersion = 1;
  assert.throws(() => executableCatalogHash(oldVersion), /schemaVersion/);

  const duplicate = clone(catalog);
  duplicate.documents[0].document.cases[0].caseId = 'E01';
  assert.throws(() => executableCatalogHash(duplicate), /重复|duplicate/i);
});
