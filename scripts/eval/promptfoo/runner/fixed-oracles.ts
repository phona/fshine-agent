/** Fixed oracle registry. JudgeTrial stays the only verdict authority. */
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

const IDS = ['E01', 'E02', 'E03', 'E04', 'E05', 'E06', 'E07', 'E08', 'E09', 'E10', 'E11', 'E12', 'E13', 'E14', 'E15'] as const;

export const FIXED_ORACLES: readonly FixedOracleBinding[] = Object.freeze(IDS.map((id) => Object.freeze({
  id: `oracle:convergence-r1:${id}`,
  sourceCaseId: id,
  judgePath: 'scripts/eval/convergence-r1/judge.ts',
})));

export function resolveFixedOracle(oracleId: string): FixedOracleBinding {
  const binding = FIXED_ORACLES.find((entry) => entry.id === oracleId);
  if (binding === undefined) throw new Error(`未知 fixed oracleId：${oracleId}`);
  return binding;
}
