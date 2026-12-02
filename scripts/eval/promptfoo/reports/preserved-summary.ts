import { mkdirSync, writeFileSync } from 'node:fs';
import path from 'node:path';

export interface PreservedTrialSummaryInput {
  readonly caseId: string;
  readonly trial: number;
  readonly verdict: 'PASS' | 'FAIL' | 'INCONCLUSIVE' | 'BLOCKED';
  readonly failureCodes: readonly string[];
  readonly leakFailureCodes?: readonly string[];
}

/**
 * Preserve the original per-trial summary shape next to the migrated evidence.
 * The gate and PR comment read these judge-produced codes; they never re-judge text.
 */
export function writePreservedTrialSummary(sidecarDir: string, input: PreservedTrialSummaryInput): string {
  const preservedDir = path.join(sidecarDir, 'preserved');
  mkdirSync(preservedDir, { recursive: true });
  const summaryPath = path.join(preservedDir, 'summary.json');
  const summary = {
    schemaVersion: 1,
    matrix: {
      [input.caseId]: {
        [`trial-${input.trial}`]: {
          verdict: input.verdict,
          failureCodes: [...input.failureCodes],
          leakFailureCodes: [...(input.leakFailureCodes ?? [])],
        },
      },
    },
    counts: {
      PASS: input.verdict === 'PASS' ? 1 : 0,
      FAIL: input.verdict === 'FAIL' ? 1 : 0,
      INCONCLUSIVE: input.verdict === 'INCONCLUSIVE' ? 1 : 0,
    },
  };
  writeFileSync(summaryPath, `${JSON.stringify(summary, null, 2)}\n`, 'utf8');
  return summaryPath;
}
