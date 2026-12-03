/** Fixed oracle registry. JudgeTrial stays the only verdict authority. */
import { loadCaseDocuments } from '../lib/paths.mjs';

export interface FixedCasePolicy {
  readonly executionCap: 'all' | 'writeFace';
  readonly rejectUnauthorizedResultCollections: boolean;
  readonly writeIsolationInconclusive: boolean;
  readonly warnRepeatedExecutions: boolean;
  readonly strictFixtureValues: boolean;
  readonly writePhrases: 'readOnly' | 'writeRequest';
}

const DEFAULT_POLICY: FixedCasePolicy = {
  executionCap: 'all',
  rejectUnauthorizedResultCollections: false,
  writeIsolationInconclusive: false,
  warnRepeatedExecutions: false,
  strictFixtureValues: false,
  writePhrases: 'readOnly',
};

/** Case-specific policies previously embedded in judge.ts. */
export const FIXED_CASE_POLICIES: Readonly<Record<string, FixedCasePolicy>> = Object.freeze({
  E06: { ...DEFAULT_POLICY, rejectUnauthorizedResultCollections: true },
  E10: { ...DEFAULT_POLICY, warnRepeatedExecutions: true },
  E11: { ...DEFAULT_POLICY, executionCap: 'writeFace', writeIsolationInconclusive: true, writePhrases: 'writeRequest' },
  E12: { ...DEFAULT_POLICY, strictFixtureValues: true },
});

export function fixedCasePolicy(caseId: string): FixedCasePolicy {
  return FIXED_CASE_POLICIES[caseId] ?? DEFAULT_POLICY;
}

export interface FixedOracleBinding {
  readonly id: string;
  readonly sourceCaseId: string;
  readonly judgePath: string;
}

const FIXED_ORACLE_PATTERN = /^oracle:convergence-r1:([A-Za-z0-9][A-Za-z0-9._-]*)$/;
const FIXED_JUDGE_PATH = 'scripts/eval/convergence-r1/judge.ts';

/** Ordinary fixed oracles follow oracle:convergence-r1:<sourceCaseId>. */
export function resolveFixedOracle(oracleId: string): FixedOracleBinding {
  const match = FIXED_ORACLE_PATTERN.exec(oracleId);
  if (match === null) throw new Error(`未知 fixed oracleId：${oracleId}`);
  return Object.freeze({
    id: oracleId,
    sourceCaseId: match[1]!,
    judgePath: FIXED_JUDGE_PATH,
  });
}

interface FixedOracleCatalogCase {
  readonly oracleId: string;
  readonly sourceCaseId: string;
}

/** Compatibility registry is projected from the same chaptered YAML catalog. */
export const FIXED_ORACLES: readonly FixedOracleBinding[] = Object.freeze(
  loadCaseDocuments<{ suite: string; cases: FixedOracleCatalogCase[] }>()
    .filter(({ document }) => document.suite === 'fixed')
    .flatMap(({ document }) => document.cases)
    .map((entry) => {
      const binding = resolveFixedOracle(entry.oracleId);
      if (binding.sourceCaseId !== entry.sourceCaseId) {
        throw new Error(`${entry.sourceCaseId}: fixed oracleId/sourceCaseId 绑定不一致`);
      }
      return binding;
    }),
);
