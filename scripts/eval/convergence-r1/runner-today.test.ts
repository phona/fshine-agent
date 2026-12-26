/**
 * 日期注入缝 ④（worker-manifest-delivery 切片守卫补齐）：评测入口的 `--today`。
 *
 * docs/architecture/contract.md §5 列的四条注入缝里，评测入口的注入在 runner.ts 两处：
 * CLI 解析（parseArgs 的 --today 分支）→ runTrial 后**转交给运行时**（assembleSessionCore 的
 * `today: () => options.today!`）+ **记进每 trial 的 inputs.json**（`today` 字段）。本文件
 * 各补一条能变红的用例：删掉任一处，对应断言即红。
 *
 * 假件：vi.mock 拦截 assembleSessionCore（捕获注入参数、返回假 session/registry——不建真
 * 会话、不调模型、零网络）；LLM_API_KEY 用仓内哑值（只为过 runner 的密钥在场检查，不发生
 * 任何模型请求）；judge/leak/shape 照常跑（对假数据判 FAIL 无妨——本守卫只断言注入转交与
 * inputs.json 读数，不冒充模型行为评估）。
 */
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';

/** 注入值：过去的固定日期（系统当天永不等于它——绊线稳定）。 */
const INJECTED_TODAY = '2026-11-18';

const { captured } = vi.hoisted(() => ({
  captured: [] as Array<Record<string, unknown>>,
}));

vi.mock('../../ask-runtime', () => ({
  // runTrial 的 createDrivers 组装参数里引用（假装配不调用 createDrivers，给个假实现即可）。
  mainThinkingLevelFrom: () => ({}),
  // 假装配：捕获 options（守卫断言 today 转交），返回最小假 assembled 让 runTrial 走完落盘。
  assembleSessionCore: async (options: Record<string, unknown>) => {
    captured.push(options);
    return {
      auditPath: '/nonexistent-today-seam/audit.jsonl',
      session: {
        send: async () => ({ reply: '（测试）已查。', taskIds: [] }),
        transcript: () => [],
      },
      taskRegistry: { list: () => [] },
      close: () => {},
    };
  },
}));

import { ALL_CASES } from './cases';
import { parseArgs, runTrial } from './runner';

const tempDirs: string[] = [];
const savedEnv: string | undefined = process.env['LLM_API_KEY'];
afterEach(() => {
  for (const dir of tempDirs.splice(0)) rmSync(dir, { recursive: true, force: true });
  captured.length = 0;
  // 密钥只在内存假值，不落盘、不进对话；测试完恢复现场。
  if (savedEnv === undefined) delete process.env['LLM_API_KEY'];
  else process.env['LLM_API_KEY'] = savedEnv;
});

function tempDir(): string {
  const dir = mkdtempSync(path.join(os.tmpdir(), 'runner-today-'));
  tempDirs.push(dir);
  return dir;
}

describe('评测入口 --today：CLI 解析 → 转交运行时 → 记入 inputs.json', () => {
  it('parseArgs 接受 --today <YYYY-MM-DD>；非法格式与缺省各有如实读数', () => {
    const parsed = parseArgs(['--case', 'E01', '--today', INJECTED_TODAY]);
    expect('usageError' in parsed).toBe(false);
    if (!('usageError' in parsed)) expect(parsed.today).toBe(INJECTED_TODAY);
    // 缺省 = 不注入（undefined；runTrial/inputs.json 两处都会如实降级为系统当天）。
    const noToday = parseArgs(['--case', 'E01']);
    expect('usageError' in noToday).toBe(false);
    if (!('usageError' in noToday)) expect(noToday.today).toBeUndefined();
    // 非法形状拒绝（CLI 契约）。
    const bad = parseArgs(['--case', 'E01', '--today', '20261118']);
    expect('usageError' in bad).toBe(true);
  });

  it('runTrial 把 --today 转交给运行时（assembleSessionCore 收到注入时钟）并记进 inputs.json', async () => {
    // 假密钥：只过 runner 的「密钥在场」检查（不发生任何模型请求——装配被 mock）。
    process.env['LLM_API_KEY'] = 'today-seam-guard-dummy-not-a-key';
    const trialDir = path.join(tempDir(), 'trial');
    await runTrial({
      caseDef: ALL_CASES[0]!,
      trial: 1,
      trialDir,
      runId: 'today-seam-guard',
      frozen: {
        criteriaSha256: 'today-seam-guard',
        casesSha256: 'today-seam-guard',
        criteriaText: '（守卫夹具：不校验文本，仅 judge 输出记录用）',
        casesText: '（守卫夹具：不校验文本，仅 judge 输出记录用）',
      },
      today: INJECTED_TODAY,
    });
    // ① 转交：assembleSessionCore 恰被调用一次，today 是返回注入值的时钟。
    expect(captured).toHaveLength(1);
    const todayFn = captured[0]!['today'] as (() => string) | undefined;
    expect(typeof todayFn).toBe('function');
    expect(todayFn!()).toBe(INJECTED_TODAY);
    // ② 读数：inputs.json 的 today 字段 = 注入值（judge 之前落盘，逐字段核对）。
    const inputs = JSON.parse(readFileSync(path.join(trialDir, 'inputs.json'), 'utf8')) as Record<string, unknown>;
    expect(inputs['today']).toBe(INJECTED_TODAY);
  });
});
