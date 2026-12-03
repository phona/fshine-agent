import { existsSync, readdirSync, readFileSync } from 'node:fs';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { expect, it } from 'vitest';
import { ALL_CASES } from './cases';
import { judgeTrial, judgmentBodyHash } from './judge';

const baselineSource = process.env['FSHINE_BASELINE_SOURCE'];
const sampleRoots = (process.env['FSHINE_EVAL_SAMPLES'] ?? '').split(path.delimiter).filter(Boolean);

/**
 * Opt-in archived-evidence parity: compare the migrated judge with the baseline
 * commit's judge on identical evidence. Archives stay outside the repository.
 */
it.runIf(baselineSource !== undefined && sampleRoots.length > 0)('archived evidence replay parity is 100% against baseline judge', async () => {
  const baseline = await import(pathToFileURL(path.join(baselineSource!, 'scripts/eval/convergence-r1/judge.ts')).href) as {
    judgeTrial: typeof judgeTrial;
    judgmentBodyHash: typeof judgmentBodyHash;
  };
  let total = 0;
  for (const root of sampleRoots) {
    const runsRoot = path.join(root, 'runs');
    if (!existsSync(runsRoot)) continue;
    for (const caseId of readdirSync(runsRoot)) {
      const caseDef = ALL_CASES.find((entry) => entry.id === caseId);
      if (caseDef === undefined) continue;
      for (const name of readdirSync(path.join(runsRoot, caseId))) {
        const trialDir = path.join(runsRoot, caseId, name);
        const judgmentPath = path.join(trialDir, 'judgment.json');
        if (!existsSync(judgmentPath)) continue;
        const old = JSON.parse(readFileSync(judgmentPath, 'utf8')) as ReturnType<typeof judgeTrial>;
        const input = { trialDir, caseDef, trial: old.trial, criteriaSha256: old.criteriaSha256, casesSha256: old.casesSha256 };
        const expected = baseline.judgeTrial(input);
        const actual = judgeTrial(input);
        expect(baseline.judgmentBodyHash(expected), `${root}/${caseId}/${name}`).toBe(judgmentBodyHash(actual));
        total += 1;
      }
    }
  }
  expect(total).toBeGreaterThan(0);
});
