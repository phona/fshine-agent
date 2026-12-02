import { readFileSync } from 'node:fs';
import { isDeepStrictEqual } from 'node:util';
import path from 'node:path';
import { pathToFileURL } from 'node:url';

import Ajv2020 from 'ajv/dist/2020.js';
import { parse as parseYaml } from 'yaml';

import { CASE_FILES, PROMPTFOO_ROOT, readJson } from './paths.mjs';
import { loadFixedCanary, resolveFixedOracle } from '../runner/fixed.ts';
import { fixedCaseFromYaml } from '../runner/fixed-cases.ts';
import { loadSimCanary, resolveSimOracle, simCaseFromYaml } from '../runner/sim.ts';
import { resolveFixtureDeclaration } from '../../sim/cases/fixtures.ts';

const caseSchema = readJson(path.join(PROMPTFOO_ROOT, 'schema', 'case.schema.json'));
const ajv = new Ajv2020({ allErrors: true, strict: false });
const validateCaseSchema = ajv.compile(caseSchema);

export function loadCaseCatalog() {
  const documents = CASE_FILES.map((file) => ({
    file: path.relative(PROMPTFOO_ROOT, file).split(path.sep).join('/'),
    document: parseYaml(readFileSync(file, 'utf8')),
  }));
  const cases = documents.flatMap((entry) => entry.document.cases);
  return { documents, cases };
}

function schemaErrors(validate, value, label) {
  if (validate(value)) return [];
  return (validate.errors ?? []).map((error) => `${label}${error.instancePath || '/'} ${error.message ?? 'schema 校验失败'}`);
}

export function lintCaseCatalog(catalog) {
  const errors = [];
  const blockedCaseIds = [];
  const seenCaseIds = new Set();

  for (const { file, document } of catalog.documents) {
    errors.push(...schemaErrors(validateCaseSchema, document, `${file}: `));
    if (document === null || typeof document !== 'object' || !Array.isArray(document.cases)) continue;
    for (const caseDef of document.cases) {
      const label = `${file}:${String(caseDef?.caseId ?? '<unknown>')}`;
      if (caseDef.kind !== document.suite) errors.push(`${label}: kind=${String(caseDef.kind)} 与 suite=${String(document.suite)} 不一致`);
      if (typeof caseDef.caseId === 'string') {
        if (!/^[A-Za-z0-9][A-Za-z0-9._-]*$/.test(caseDef.caseId)) errors.push(`${label}: caseId 含非法字符`);
        if (seenCaseIds.has(caseDef.caseId)) errors.push(`${label}: caseId 重复：${caseDef.caseId}`);
        seenCaseIds.add(caseDef.caseId);
      }
      if (caseDef.blocked !== null && caseDef.blocked !== undefined) {
        if (typeof caseDef.blocked.reason !== 'string' || caseDef.blocked.reason.trim() === '') {
          errors.push(`${label}: blocked 用例必须给出非空 reason`);
        } else {
          blockedCaseIds.push(caseDef.caseId);
        }
      }
      if (caseDef.kind === 'sim') {
        if (caseDef.enabled === false) {
          if (caseDef.blocked === null || caseDef.blocked === undefined) errors.push(`${label}: enabled:false 必须同时登记 blocked.reason`);
          if (typeof caseDef.blockedBy !== 'string' || caseDef.blockedBy.trim() === '') errors.push(`${label}: enabled:false 必须给出非空 blockedBy`);
        } else if (caseDef.enabled === true) {
          if (caseDef.blocked !== null) errors.push(`${label}: enabled:true 不得同时标记 blocked`);
          if (caseDef.blockedBy !== null) errors.push(`${label}: enabled:true 的 blockedBy 必须为 null`);
        }
      }

      try {
        resolveFixtureDeclaration(caseDef.fixtureId);
      } catch (error) {
        errors.push(`${label}: ${error instanceof Error ? error.message : String(error)}`);
      }

      if (caseDef.kind === 'fixed') {
        try {
          const binding = resolveFixedOracle(caseDef.oracleId);
          const source = fixedCaseFromYaml(caseDef);
          loadFixedCanary(caseDef.sourceCaseId);
          if (binding.sourceCaseId !== caseDef.sourceCaseId || source.id !== caseDef.sourceCaseId) {
            errors.push(`${label}: oracle/sourceCaseId 绑定不一致`);
          }
        } catch (error) {
          errors.push(`${label}: ${error instanceof Error ? error.message : String(error)}`);
        }
      } else if (caseDef.kind === 'sim') {
        try {
          const oracle = resolveSimOracle(caseDef.oracleId);
          const source = loadSimCanary(caseDef.sourceCaseId);
          const projected = simCaseFromYaml(caseDef);
          if (oracle.id !== caseDef.oracleId) errors.push(`${label}: oracleId 绑定不一致`);
          if (!isDeepStrictEqual(projected, source)) errors.push(`${label}: YAML SimCase 与 sourceCaseId 现有 canary 不一致`);
        } catch (error) {
          errors.push(`${label}: ${error instanceof Error ? error.message : String(error)}`);
        }
      } else {
        errors.push(`${label}: kind 必须是 fixed 或 sim`);
      }
    }
  }

  return {
    ok: errors.length === 0,
    errors,
    caseCount: catalog.cases.length,
    blockedCaseIds,
  };
}

function main() {
  const report = lintCaseCatalog(loadCaseCatalog());
  if (!report.ok) {
    for (const error of report.errors) console.error(`[lint] ${error}`);
    process.exitCode = 1;
    return;
  }
  console.log(`[lint] ${report.caseCount} cases ok; blocked=${report.blockedCaseIds.length}${report.blockedCaseIds.length > 0 ? ` (${report.blockedCaseIds.join(', ')})` : ''}`);
}

if (process.argv[1] !== undefined && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href) {
  main();
}
