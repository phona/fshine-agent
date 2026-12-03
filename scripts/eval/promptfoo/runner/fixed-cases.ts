/** The YAML catalog is the only executable source of E01–E15 data. */
import type { UserCase } from '../../convergence-r1/cases';
import { loadCaseDocuments } from '../lib/paths.mjs';
import { resolveFixedOracle } from './fixed-oracles';

export interface FixedCatalogEntry {
  caseId: string;
  kind: 'fixed';
  title: string;
  sourceCaseId: string;
  fixtureId: string;
  oracleId: string;
  trials: number;
  blocked: { reason: string } | null;
  definition: UserCase;
}

export function loadFixedCatalog(): FixedCatalogEntry[] {
  return loadCaseDocuments<{ suite: string; cases: FixedCatalogEntry[] }>()
    .filter(({ document }) => document.suite === 'fixed')
    .flatMap(({ document }) => document.cases);
}

export function fixedCaseFromYaml(entry: Pick<FixedCatalogEntry, 'caseId' | 'sourceCaseId' | 'title' | 'oracleId' | 'definition'>): UserCase {
  const binding = resolveFixedOracle(entry.oracleId);
  const definition = entry.definition;
  if (definition === undefined || definition === null || typeof definition !== 'object') {
    throw new Error(`${entry.caseId}: fixed definition 缺失`);
  }
  if (binding.sourceCaseId !== entry.sourceCaseId || definition.id !== entry.sourceCaseId
    || definition.id !== entry.caseId || definition.title !== entry.title) {
    throw new Error(`${entry.caseId}: YAML definition 与目录/标题/oracle 绑定不一致`);
  }
  return definition;
}

export function loadFixedCanary(sourceCaseId: string): UserCase {
  const entry = loadFixedCatalog().find((candidate) => candidate.sourceCaseId === sourceCaseId);
  if (entry === undefined) throw new Error(`未知 fixed sourceCaseId：${sourceCaseId}`);
  return fixedCaseFromYaml(entry);
}

export const FIXED_CASES: readonly UserCase[] = Object.freeze(loadFixedCatalog().map(fixedCaseFromYaml));
