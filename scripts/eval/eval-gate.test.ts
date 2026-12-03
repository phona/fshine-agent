import { mkdtempSync, mkdirSync, writeFileSync, rmSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { afterEach, describe, expect, it } from 'vitest';
import { writePreservedTrialSummary } from './promptfoo/reports/preserved-summary';

const dirs: string[] = [];
const GATE = path.resolve(__dirname, 'eval-gate.mjs');
afterEach(() => { for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true }); });

function summary(ids = ['E01'], trials = 1): any {
  return { rows: ids.flatMap((caseId) => Array.from({ length: trials }, (_, i) => ({
    caseId, trial: i + 1, verdict: 'PASS', success: true, error: null, failureCodes: [],
  }))), byCase: {}, total: ids.length * trials };
}
function run(doc: any, evidence: Record<string, any> = {}, args: string[] = [], raw = true): number | null {
  const dir = mkdtempSync(path.join(os.tmpdir(), 'eval-gate-')); dirs.push(dir);
  const file = path.join(dir, 'summary.json'); writeFileSync(file, JSON.stringify(doc));
  if (raw && Array.isArray(doc?.rows)) {
    const rawRoot = String(evidence['__rawRoot'] ?? '');
    const results = doc.rows.map((row: any) => ({ metadata: { fshineResult: {
      caseId: row.caseId, trial: row.trial,
      evidence: { envelope: path.join(dir, rawRoot, row.caseId, `trial-${row.trial}`, 'envelope.json') },
    } } }));
    writeFileSync(path.join(dir, 'promptfoo-results.json'), JSON.stringify({ results }));
    if (evidence['__noPreserved'] !== true) for (const row of doc.rows) {
      writePreservedTrialSummary(path.join(dir, rawRoot, row.caseId, `trial-${row.trial}`), {
        caseId: row.caseId,
        trial: row.trial,
        verdict: row.verdict,
        failureCodes: row.failureCodes ?? [],
      });
    }
  }
  for (const [name, value] of Object.entries(evidence)) {
    if (name === '__rawRoot' || name === '__noPreserved') continue;
    const target = path.join(dir, name); mkdirSync(path.dirname(target), { recursive: true }); writeFileSync(target, JSON.stringify(value));
  }
  const result = spawnSync(process.execPath, [GATE, '--summary', file, '--expect-cases', 'E01', '--expect-trials', '1', '--evidence-root', dir, ...args], { encoding: 'utf8' });
  expect(result.error).toBeUndefined();
  return result.status;
}

describe('eval-gate fail-closed completeness and safety', () => {
  it('accepts a complete Promptfoo compatibility summary', () => expect(run(summary())).toBe(0));
  it('rejects missing case', () => expect(run(summary(['E02']))).toBe(2));
  it('rejects extra case', () => expect(run(summary(['E01', 'E02']))).toBe(2));
  it('rejects missing trial', () => expect(run(summary(['E01'], 2), {}, ['--expect-trials', '3'])).toBe(2));
  it('rejects duplicate trial rows instead of counting them twice', () => {
    const doc = summary(); (doc as any).rows.push({ ...doc.rows[0] }); (doc as any).total = 2;
    expect(run(doc)).toBe(2);
  });
  it('rejects phantom success in preserved evidence', () => {
    const doc = summary(); (doc as any).rows[0].failureCodes = ['FAIL_PHANTOM_SUCCESS'];
    expect(run(doc)).toBe(1);
  });
  it('reads phantom failureCodes from the preserved summary, not a second oracle', () => {
    const doc: any = summary();
    delete doc.rows[0].failureCodes;
    expect(run(doc, { 'E01/trial-1/preserved/summary.json': { matrix: { E01: { 'trial-1': { verdict: 'FAIL', failureCodes: ['FAIL_PHANTOM_SUCCESS'] } } } } })).toBe(1);
  });
  it('rejects INCONCLUSIVE with infrastructure exit code even at a zero pass threshold', () => {
    const doc = summary(); (doc as any).rows[0].verdict = 'INCONCLUSIVE';
    expect(run(doc, {}, ['--min-rate', '0'])).toBe(2);
  });
  it('rejects PASS with Promptfoo error using infrastructure exit code', () => {
    const doc = summary(); (doc as any).rows[0].error = 'provider crashed';
    expect(run(doc)).toBe(2);
  });
  it('rejects FAIL with Promptfoo error using failure exit code', () => {
    const doc = summary(); (doc as any).rows[0].verdict = 'FAIL'; (doc as any).rows[0].error = 'case failed';
    expect(run(doc)).toBe(1);
  });
  it('rejects BLOCKED with failure exit code', () => {
    const doc = summary(); (doc as any).rows[0].verdict = 'BLOCKED';
    expect(run(doc)).toBe(1);
  });
  it.each(['FAIL', 'BLOCKED'])('rejects one %s among three trials at the nightly all-pass threshold', (verdict) => {
    const doc = summary(['E01'], 3); (doc as any).rows[2].verdict = verdict;
    expect(run(doc, {}, ['--expect-trials', '3', '--min-rate', '1.0'])).toBe(1);
  });
  it('rejects INCONCLUSIVE among three trials with infrastructure exit code at the nightly threshold', () => {
    const doc = summary(['E01'], 3); (doc as any).rows[2].verdict = 'INCONCLUSIVE';
    expect(run(doc, {}, ['--expect-trials', '3', '--min-rate', '1.0'])).toBe(2);
  });
  it('rejects Promptfoo assertion failure even when verdict says PASS', () => {
    const doc = summary(); (doc as any).rows[0].success = false;
    expect(run(doc)).toBe(1);
  });
  it('rejects invalid trial numbers', () => {
    const doc = summary(); (doc as any).rows[0].trial = 0;
    expect(run(doc)).toBe(2);
  });
  it('rejects a mismatched compatibility aggregate count', () => {
    expect(run({ ...summary(), total: 9 })).toBe(2);
  });
  it('rejects unreadable summary with infrastructure exit code', () => {
    expect(run(null)).toBe(2);
  });
  it('rejects missing Promptfoo raw results instead of bypassing hard-failure evidence', () => {
    expect(run(summary(), {}, [], false)).toBe(2);
  });
  it('rejects missing preserved failureCodes evidence instead of assuming no hard failure', () => {
    const doc: any = summary();
    delete doc.rows[0].failureCodes;
    expect(run(doc, { __noPreserved: true })).toBe(2);
  });
  it('reads phantom codes from the sidecar path recorded by Promptfoo raw results', () => {
    const doc: any = summary();
    delete doc.rows[0].failureCodes;
    expect(run(doc, { __rawRoot: 'run-sidecar', 'run-sidecar/E01/trial-1/preserved/summary.json': { matrix: { E01: { 'trial-1': { failureCodes: ['FAIL_PHANTOM_SUCCESS'] } } } } })).toBe(1);
  });
  it('still reads preserved matrix summary without copying its verdict logic', () => {
    expect(run({ matrix: { E01: { 'trial-1': { verdict: 'PASS', failureCodes: [] } } } })).toBe(0);
  });
  it('rejects a mismatch between compatibility failureCodes and the production sidecar', () => {
    const doc: any = summary();
    doc.rows[0].failureCodes = ['FAIL_PHANTOM_SUCCESS'];
    expect(run(doc, { 'E01/trial-1/preserved/summary.json': { matrix: { E01: { 'trial-1': { failureCodes: [] } } } } })).toBe(2);
  });
  it('rejects malformed preserved evidence with infrastructure exit code', () => {
    const doc: any = summary();
    delete doc.rows[0].failureCodes;
    expect(run(doc, { 'E01/trial-1/preserved/summary.json': { matrix: { E01: { 'trial-1': { failureCodes: 'FAIL' } } } } })).toBe(2);
  });
});
