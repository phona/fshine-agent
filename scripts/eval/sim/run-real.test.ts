import { spawnSync } from 'node:child_process';
import path from 'node:path';
import { describe, expect, it } from 'vitest';

import { REPO_ROOT } from '../promptfoo/lib/paths.mjs';
import { SIM_INTERACTION_CASES, SIM_READ_CASES } from './cases';

const ENTRY = path.join(REPO_ROOT, 'scripts/eval/sim/run-real.ts');

function run(args: readonly string[], overrides: NodeJS.ProcessEnv = {}) {
  const env: NodeJS.ProcessEnv = {
    ...process.env,
    LLM_API_BASE_URL: '',
    LLM_API_KEY: '',
  };
  for (const key of ['SIM_INTERACTION', 'SIM_CASES_ONLY', 'SIM_CONCURRENCY', 'SIM_RUN_ROOT']) delete env[key];
  Object.assign(env, overrides);
  return spawnSync(process.execPath, ['--import', 'tsx', ENTRY, ...args], {
    cwd: REPO_ROOT,
    encoding: 'utf8',
    env,
  });
}

function listedIds(stdout: string): string[] {
  const doc = JSON.parse(stdout) as { cases: Array<{ caseId: string }> };
  return doc.cases.map((entry) => entry.caseId);
}

describe('run-real 兼容入口的预注册选样与硬停', () => {
  it('缺省只列读切片，不再扩成全部 SimCase', () => {
    const result = run(['--list']);
    expect(result.status, result.stderr).toBe(0);
    expect(listedIds(result.stdout)).toEqual(SIM_READ_CASES.map((entry) => entry.id));
  });

  it('SIM_INTERACTION=1 只列交互用例池', () => {
    const result = run(['--list'], { SIM_INTERACTION: '1' });
    expect(result.status, result.stderr).toBe(0);
    expect(listedIds(result.stdout)).toEqual(SIM_INTERACTION_CASES.map((entry) => entry.id));
  });

  it('SIM_CASES_ONLY 保持给定顺序且不混入其它用例', () => {
    const result = run(['--list'], { SIM_CASES_ONLY: 'SIM-05,SIM-01,SIM-02,SIM-03,SIM-06' });
    expect(result.status, result.stderr).toBe(0);
    expect(listedIds(result.stdout)).toEqual(['SIM-05', 'SIM-01', 'SIM-02', 'SIM-03', 'SIM-06']);
  });

  it('五例 × 3 trials 超过硬停时在委托前拒绝，不启动 Promptfoo', () => {
    const result = run([], { SIM_CASES_ONLY: 'SIM-05,SIM-01,SIM-02,SIM-03,SIM-06' });
    expect(result.status).toBe(2);
    expect(result.stderr).toMatch(/样本数 15 超过预注册硬停 12/);
    expect(result.stdout).not.toContain('[promptfoo]');
  });

  it('运行期 --trials 不能绕开硬停', () => {
    const result = run(['--case', 'SIM-05,SIM-01', '--trials', '10']);
    expect(result.status).toBe(2);
    expect(result.stderr).toMatch(/样本数 20 超过预注册硬停 12/);
    expect(result.stdout).not.toContain('[promptfoo]');
  });

  it('显式 --case 也不能选读切片之外的用例', () => {
    const result = run(['--case', 'SIM-INT-01']);
    expect(result.status).toBe(2);
    expect(result.stderr).toMatch(/未知\/非读切片用例：SIM-INT-01/);
    expect(result.stdout).not.toContain('[promptfoo]');
  });

  it('仅逗号的显式 case 列表 fail-closed，不悄悄扩成全池', () => {
    const result = run(['--case', ',', '--list']);
    expect(result.status).toBe(2);
    expect(result.stderr).toMatch(/不能为空/);
  });
});
