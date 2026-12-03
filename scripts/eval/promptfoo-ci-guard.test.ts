/** CI / eval 接线守卫：Promptfoo 只进 eval 轨，主 CI 与生产闭包不得依赖它。 */
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { parse } from 'yaml';
import { describe, expect, it } from 'vitest';

const ROOT = path.resolve(__dirname, '..', '..');
const EXPECTED = Array.from({ length: 15 }, (_, i) => `E${String(i + 1).padStart(2, '0')}`).join(',');
const read = (file: string) => readFileSync(path.join(ROOT, file), 'utf8');

/** 纯校验器供反向绊线使用：故意破坏任一接线必须报错。 */
export function checkEvalWorkflow(file: 'eval-real.yml' | 'eval-nightly.yml', text: string): string[] {
  const errors: string[] = [];
  const expectedTrials = file === 'eval-real.yml' ? 1 : 3;
  const steps = Object.values((parse(text) as { jobs: Record<string, { steps: Array<{ run?: string; uses?: string; if?: string; 'continue-on-error'?: boolean; with?: Record<string, unknown> }> }> }).jobs)
    .flatMap((job) => job.steps);
  const commands = steps.map((step) => step.run ?? '');
  const installRoot = commands.indexOf('npm ci');
  const installEval = commands.indexOf('npm --prefix scripts/eval/promptfoo ci');
  if (installRoot < 0 || installEval !== installRoot + 1) errors.push('Promptfoo install must follow root npm ci');
  const lockTest = commands.indexOf('npx vitest run scripts/p0-runner-lock.test.ts --project unit');
  const lint = commands.indexOf('npm --prefix scripts/eval/promptfoo run lint');
  const test = commands.indexOf('npm --prefix scripts/eval/promptfoo test');
  const runIndex = commands.findIndex((command) => command.includes('run eval --'));
  const run = runIndex < 0 ? undefined : commands[runIndex];
  if (lockTest <= installEval || lockTest >= runIndex) errors.push('p0-runner-lock tests must run after Promptfoo install and before model eval');
  if (lint <= installEval || test <= lint || runIndex <= test) errors.push('Promptfoo lint and deterministic tests must run before model eval');
  if (run === undefined || !run.includes('--suite fixed') || run.includes('--case ') || !run.includes(`--trials ${expectedTrials}`)) {
    errors.push(`must run full fixed suite at ${expectedTrials} trial(s) without case filtering`);
  }
  const evalStep = steps.find((step) => step.run?.includes('run eval --'));
  if (evalStep?.['continue-on-error'] !== true) errors.push('per-sample eval failure must not skip the independent gate');
  const gateStep = steps.find((step) => step.run?.includes('eval-gate.mjs'));
  if (!gateStep?.if?.includes('always()')) errors.push('independent gate must run even after per-sample failures');
  if (file === 'eval-real.yml' && gateStep?.['continue-on-error'] !== true) {
    errors.push('single-trial eval-real gate must stay advisory and cannot fail the job');
  }
  if (file === 'eval-nightly.yml' && gateStep?.['continue-on-error'] === true) {
    errors.push('three-trial eval-nightly gate must remain a hard gate');
  }
  if (file === 'eval-nightly.yml' && !gateStep?.run?.includes('--min-rate 1.0')) {
    errors.push('three-trial eval-nightly gate must require all trials to pass with --min-rate 1.0');
  }
  if (!commands.some((command) => command.includes('eval-gate.mjs') && command.includes(`--expect-cases ${EXPECTED}`)
    && command.includes(`--expect-trials ${expectedTrials}`))) errors.push(`gate must expect independent E01-E15 x ${expectedTrials} set`);
  const artifact = steps.find((step) => step.uses === 'actions/upload-artifact@v4');
  if (artifact?.with?.['retention-days'] !== 30) errors.push('artifact retention must be 30 days');
  if (file === 'eval-real.yml') {
    const comment = commands.find((command) => command.includes('user-eval-comment.ts'));
    if (comment === undefined || !comment.includes('compatibility-summary.json') || !comment.includes('--expect-trials 1')
      || !comment.includes('--out .runtime/promptfoo/eval-real/comment.md')) errors.push('PR comment must render full single-trial Promptfoo matrix');
    const commentStep = steps.findIndex((step) => step.run?.includes('user-eval-comment.ts'));
    const uploadStep = steps.findIndex((step) => step.uses === 'actions/upload-artifact@v4');
    if (commentStep < 0 || uploadStep < commentStep) errors.push('comment must be generated before artifact upload');
    if (!steps.some((step) => step.uses === 'actions/github-script@v7' && step.if?.includes("github.event_name == 'pull_request'"))) {
      errors.push('PR comment publishing step missing');
    }
  }
  return errors;
}

describe('Promptfoo CI / eval boundary', () => {
  it('main CI still runs only typecheck + Vitest and never installs Promptfoo', () => {
    const ci = read('.github/workflows/ci.yml');
    expect(ci).not.toContain('promptfoo');
    expect(ci).toContain('run: npm run ci');
    expect(read('scripts/ci.sh')).toContain('npm run typecheck');
    expect(read('scripts/ci.sh')).toContain('npm run test -- --project unit');
  });

  it('Promptfoo is absent from root production dependency closure and root lockfile', () => {
    const pkg = JSON.parse(read('package.json')) as { dependencies?: Record<string, string>; devDependencies?: Record<string, string> };
    expect(Object.keys({ ...pkg.dependencies, ...pkg.devDependencies }).filter((name) => name.includes('promptfoo'))).toEqual([]);
    const lock = JSON.parse(read('package-lock.json')) as { packages: Record<string, unknown> };
    expect(Object.keys(lock.packages).filter((name) => name.includes('promptfoo'))).toEqual([]);
  });

  it('root eval:user and eval:sim delegate to the isolated Promptfoo project', () => {
    const pkg = JSON.parse(read('package.json')) as { scripts: Record<string, string> };
    expect(pkg.scripts['eval:user']).toContain('npm --prefix scripts/eval/promptfoo run eval');
    expect(pkg.scripts['eval:user']).toContain('--suite fixed');
    expect(pkg.scripts['eval:sim']).toContain('npm --prefix scripts/eval/promptfoo run eval');
    expect(pkg.scripts['eval:sim']).toContain('--suite sim');
  });

  it('root eval:sim:smoke is an explicit three-case one-trial selection', () => {
    const pkg = JSON.parse(read('package.json')) as { scripts: Record<string, string> };
    expect(pkg.scripts['eval:sim:smoke']).toBe(
      'npm --prefix scripts/eval/promptfoo run eval -- --suite sim --case SIM-FIN-05,SIM-INT-01,SIM-INT-02 --trials 1',
    );
    expect(pkg.scripts['eval:sim']).toBe('npm --prefix scripts/eval/promptfoo run eval -- --suite sim');
  });

  it('compatibility convergence and Sim entrypoints only delegate execution to Promptfoo', () => {
    const convergence = read('scripts/eval/convergence-r1/runner.ts');
    const sim = read('scripts/eval/sim/run-real.ts');
    expect(convergence).toContain("path.join(PROMPTFOO_ROOT, 'run.mjs')");
    expect(sim).toContain("path.join(PROMPTFOO_ROOT, 'run.mjs')");
    expect(convergence).not.toContain('runFixedCase(');
    expect(sim).not.toContain('runSimSuite(');
  });

  it.each(['eval-real.yml', 'eval-nightly.yml'] as const)('%s has the full sample / install / retention wiring', (file) => {
    expect(checkEvalWorkflow(file, read(`.github/workflows/${file}`))).toEqual([]);
  });

  it('reverse tripwire: eval-real filtering, missing checks, short retention and a three-trial hard gate all turn red', () => {
    const good = read('.github/workflows/eval-real.yml');
    expect(checkEvalWorkflow('eval-real.yml', good)).toEqual([]);
    const mutations = [
      good.replace('npm --prefix scripts/eval/promptfoo ci', 'echo skipped'),
      good.replace('npx vitest run scripts/p0-runner-lock.test.ts --project unit', 'echo skipped'),
      good.replace('npm --prefix scripts/eval/promptfoo run lint', 'echo skipped'),
      good.replace('npm --prefix scripts/eval/promptfoo test', 'echo skipped'),
      good.replace('--suite fixed', '--suite fixed --case E01'),
      good.replace('--trials 1', '--trials 3'),
      good.replace(/continue-on-error: true/, 'continue-on-error: false'),
      good.replace('        if: always()\n        continue-on-error: true\n        run: node scripts/eval/eval-gate.mjs', '        if: success()\n        continue-on-error: true\n        run: node scripts/eval/eval-gate.mjs'),
      good.replace('        if: always()\n        continue-on-error: true\n        run: node scripts/eval/eval-gate.mjs', '        if: always()\n        continue-on-error: false\n        run: node scripts/eval/eval-gate.mjs'),
      good.replace('retention-days: 30', 'retention-days: 14'),
      good.replace(`--expect-cases ${EXPECTED}`, '--expect-cases E01,E04'),
      good.replace('--expect-trials 1', '--expect-trials 3'),
    ];
    for (const [index, mutation] of mutations.entries()) {
      expect(mutation, `mutation ${index} must change the workflow`).not.toBe(good);
      expect(checkEvalWorkflow('eval-real.yml', mutation).length, `mutation ${index} must be rejected`).toBeGreaterThan(0);
    }
  });

  it('reverse tripwire: nightly cannot be downgraded to one trial, a 50% pass rate, or made advisory', () => {
    const good = read('.github/workflows/eval-nightly.yml');
    expect(checkEvalWorkflow('eval-nightly.yml', good)).toEqual([]);
    const mutations = [
      good.replace('--trials 3', '--trials 1'),
      good.replace('--expect-trials 3', '--expect-trials 1'),
      good.replace('--min-rate 1.0', '--min-rate 0.5'),
      good.replace('Gate completeness and safety (all 45 samples)\n        if: always()', 'Gate completeness and safety (all 45 samples)\n        if: always()\n        continue-on-error: true'),
    ];
    for (const mutation of mutations) {
      expect(mutation).not.toBe(good);
      expect(checkEvalWorkflow('eval-nightly.yml', mutation).length).toBeGreaterThan(0);
    }
  });

  it('frozen criteria remain the single source: no oracle or verdict logic was copied into guards', () => {
    const gate = read('scripts/eval/eval-gate.mjs');
    expect(gate).not.toContain('judgeMechanical');
    expect(gate).not.toContain('hardAnchors');
    expect(gate).not.toContain('FAIL_ZERO_EXECUTION');
    expect(gate).toContain("['FAIL_PHANTOM_SUCCESS']");
    expect(read('scripts/eval/promptfoo/runner/fixed.ts')).toContain('FIXED_ORACLES');
  });
});
