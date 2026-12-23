/**
 * 真实只读冒烟脚本的绊线（`scripts/eval/real/smoke.ts`）。
 *
 * 三道锁：
 *   ① 纯函数单测：参数解析（缺省干跑、拒绝 --allow-write、--conformance/--samples/--plan）、
 *      只读硬闸（写/未声明/未登记一律抛 SmokeAbort）、只读集合派生、回执摘要（retryable
 *      缺省语义）、符合性纯函数面（样例文件形状、采样计划与预算截断、B1/B3 机械判据、
 *      限流决策、CONF 行严格格式）。
 *   ② 判定路径绊线：故意改坏的清单喂给判定模块（checkExecutionLayerConformance）必须报出
 *      D1/D2/D3/D5 的 must 问题，且每条都能打出严格格式的 CONF finding 行、汇总计数一致。
 *   ③ 子进程集成：对仓内 dummy 夹具真跑——写 operation 被硬闸中止（exit 2）、只读 operation
 *      走通（exit 0）、干跑零调用；--conformance 在参照实现上 exit 0（must=0、retryable 只
 *      记录不判定、绝不执行 S4/S5 探针）；--plan 只打印采样计划零调用；受控采样真跑两次
 *      调用间隔 ≥10s。
 *
 * 反向绊线（亲跑验证）：把 smoke.ts 里 selectProbeOperation / assertReadOnlyCall 的
 * `access !== READ_ACCESS` 判断去掉，下面的硬闸用例与集成用例立刻红；把 runReadOnlyProbeSteps
 * 入口的运行时断言去掉，「结构性禁探针」用例立刻红。
 */
import { spawnSync } from 'node:child_process';
import { writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import { EXECUTION_CALL_TIMEOUT_MS, type RawGatewayOperation } from '../../../packages/agent/src/dummy-cli-client';
import type { ExecutionOutcome } from '@fshine/contracts/execution-contract';
import { checkExecutionLayerConformance } from './execution-layer-conformance';
import {
  RATE_LIMIT_RETRY_WAIT_MS,
  RATE_LIMITED_CODE,
  SAMPLED_CALL_BUDGET,
  SAMPLED_CALL_INTERVAL_MS,
  SmokeAbort,
  accessIndex,
  assertReadOnlyCall,
  b3MissingCode,
  buildSampledPlan,
  countByAccess,
  formatConfFinding,
  formatConfSummary,
  isAdapterSyntheticFailure,
  longRunningNames,
  parseSamplesFile,
  parseSmokeArgs,
  rateLimitAction,
  readOnlyNames,
  requiredArgCount,
  runReadOnlyProbeSteps,
  summarizeOutcome,
  USAGE,
} from './smoke';

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..', '..');
const SMOKE = 'scripts/eval/real/smoke.ts';

function op(name: string, access?: string, extra: Partial<RawGatewayOperation> = {}): RawGatewayOperation {
  return { name, ...(access === undefined ? {} : { access }), ...extra };
}

describe('parseSmokeArgs：缺省干跑 + 只读纪律', () => {
  it('缺省 = 干跑（run=false），无参数、无 op', () => {
    const parsed = parseSmokeArgs([]);
    expect(parsed).toMatchObject({ run: false, args: {} });
  });

  it('--run 打开真跑；--dry-run 显式回落', () => {
    expect(parseSmokeArgs(['--run'])).toMatchObject({ run: true });
    expect(parseSmokeArgs(['--run', '--dry-run'])).toMatchObject({ run: false });
  });

  it('解析 --op= / --arg=k=v / --config= / --out=', () => {
    const parsed = parseSmokeArgs(['--op=dummy.query', '--arg=collection=alpha', '--config=/x.yaml', '--out=/tmp/e.json']);
    expect(parsed).toMatchObject({
      op: 'dummy.query',
      args: { collection: 'alpha' },
      configPath: '/x.yaml',
      out: '/tmp/e.json',
    });
  });

  it('拒绝 --allow-write（本脚本不存在写开关）', () => {
    const parsed = parseSmokeArgs(['--allow-write']);
    expect(parsed).toHaveProperty('usageError');
    expect((parsed as { usageError: string }).usageError).toContain('只读');
  });

  it('拒绝未知参数与畸形 --arg', () => {
    expect(parseSmokeArgs(['--bogus'])).toHaveProperty('usageError');
    expect(parseSmokeArgs(['--arg=novalue'])).toHaveProperty('usageError');
  });

  it('--help 走帮助分支', () => {
    expect(parseSmokeArgs(['--help'])).toMatchObject({ help: true });
  });

  it('USAGE 文本的参数写法与解析器一致（--arg=k=v，不是 --arg k=v）', () => {
    expect(USAGE).toContain('--arg=k=v');
    expect(USAGE).not.toContain('--arg k=v');
  });
});

describe('parseSmokeArgs：--conformance / --samples / --plan', () => {
  it('解析 --conformance 布尔开关（缺省 false）', () => {
    expect(parseSmokeArgs([])).toMatchObject({ conformance: false });
    expect(parseSmokeArgs(['--conformance'])).toMatchObject({ conformance: true });
    expect(parseSmokeArgs(['--run', '--conformance'])).toMatchObject({ run: true, conformance: true });
  });

  it('解析 --samples=<路径>', () => {
    expect(parseSmokeArgs(['--samples=/x/samples.json'])).toMatchObject({ samplesPath: '/x/samples.json' });
    expect(parseSmokeArgs(['--samples='])).toMatchObject({ samplesPath: undefined });
  });

  it('解析 --plan（必须与 --samples 同用；缺样例文件 = usageError）', () => {
    expect(parseSmokeArgs(['--samples=/x/samples.json', '--plan'])).toMatchObject({ plan: true, samplesPath: '/x/samples.json' });
    const noSamples = parseSmokeArgs(['--plan']);
    expect(noSamples).toHaveProperty('usageError');
    expect((noSamples as { usageError: string }).usageError).toContain('--samples');
  });
});

describe('assertReadOnlyCall：只读硬闸（确定性中止，不依赖模型/人记得）', () => {
  const index = accessIndex([op('a', 'read'), op('b', 'write'), op('c', 'scratch'), op('d')]);

  it('access=read 放行（不抛）', () => {
    expect(() => assertReadOnlyCall('a', index)).not.toThrow();
  });

  it('access=write / scratch / 未声明 / 未登记 一律 SmokeAbort', () => {
    for (const name of ['b', 'c', 'd', 'not-registered']) {
      expect(() => assertReadOnlyCall(name, index), name).toThrow(SmokeAbort);
    }
  });

  it('中止原因点名 access 值（人话可判）', () => {
    try {
      assertReadOnlyCall('b', index);
      throw new Error('应当抛错');
    } catch (error) {
      expect(error).toBeInstanceOf(SmokeAbort);
      expect((error as Error).message).toContain('access=write');
    }
  });
});

describe('读数工具', () => {
  const ops = [op('r1', 'read'), op('w1', 'write'), op('s1', 'scratch'), op('u1'), op('lr', 'write', { long_running: true })];

  it('countByAccess 把未声明归到 undeclared', () => {
    expect(countByAccess(ops)).toEqual({ read: 1, write: 2, scratch: 1, undeclared: 1 });
  });

  it('readOnlyNames 只收 access=read', () => {
    expect(readOnlyNames(ops)).toEqual(['r1']);
  });

  it('accessIndex 给未声明 access 记空串（硬闸按非 read 处理）', () => {
    expect(accessIndex(ops).get('u1')).toBe('');
    expect(accessIndex(ops).get('r1')).toBe('read');
  });

  it('longRunningNames 只收 long_running=true', () => {
    expect(longRunningNames(ops)).toEqual(['lr']);
  });

  it('requiredArgCount 数必填的位置参数与 flag', () => {
    const withArgs = op('q', 'read', {
      args: { positional: [{ name: 'p', required: true }], flags: [{ flag: '--c', required: true }, { flag: '--w', required: false }] },
    });
    expect(requiredArgCount(withArgs)).toBe(2);
    expect(requiredArgCount(op('plain', 'read'))).toBe(0);
  });
});

describe('summarizeOutcome：retryable 缺省语义', () => {
  it('失败未声明 retryable → 标「未声明（按不可重试锁）」', () => {
    const summary = summarizeOutcome({ status: 'failed', error: { code: 'X', message: 'm' } });
    expect(summary).toMatchObject({ status: 'failed', code: 'X', retryable: '未声明（按不可重试锁）' });
  });

  it('失败显式 retryable=true 原样透传', () => {
    expect(summarizeOutcome({ status: 'refused', error: { code: 'Y', message: 'm', retryable: true } }))
      .toMatchObject({ status: 'refused', retryable: true });
  });

  it('needs_input 暴露 missing；completed 暴露 hasData', () => {
    expect(summarizeOutcome({ status: 'needs_input', missing: [{ name: 'collection', description: 'd' }] }))
      .toMatchObject({ status: 'needs_input', missing: ['collection'] });
    expect(summarizeOutcome({ status: 'completed', data: { a: 1 } })).toMatchObject({ status: 'completed', hasData: true });
  });
});

// ---------------------------------------------------------------------------
// 符合性检查的纯函数面（--conformance）
// ---------------------------------------------------------------------------

describe('parseSamplesFile：样例文件形状（fail-closed）', () => {
  it('合法文件：每个操作一组参数；args 缺省 = {}', () => {
    const parsed = parseSamplesFile('{"operations":[{"operation":"dummy.query","args":{"collection":"alpha"}},{"operation":"ballot.query"}]}');
    expect(parsed).toEqual({
      entries: [
        { operation: 'dummy.query', args: { collection: 'alpha' } },
        { operation: 'ballot.query', args: {} },
      ],
    });
  });

  it('形状不合法一律拒绝：非 JSON / 顶层非对象 / operations 缺失或为空 / 条目缺 operation / args 非对象', () => {
    expect(parseSamplesFile('not json')).toHaveProperty('error');
    expect(parseSamplesFile('[]')).toHaveProperty('error');
    expect(parseSamplesFile('{}')).toHaveProperty('error');
    expect(parseSamplesFile('{"operations":[]}')).toHaveProperty('error');
    expect(parseSamplesFile('{"operations":["dummy.query"]}')).toHaveProperty('error');
    expect(parseSamplesFile('{"operations":[{"operation":""}]}')).toHaveProperty('error');
    expect(parseSamplesFile('{"operations":[{"operation":"a","args":["x"]}]}')).toHaveProperty('error');
  });
});

describe('buildSampledPlan：只对显式样例且 access=read 的操作出计划（预算截断）', () => {
  const catalog: RawGatewayOperation[] = [
    { name: 'r1', access: 'read' },
    { name: 'r2', access: 'read' },
    { name: 'w1', access: 'write' },
  ];

  it('read 条目 → 2 次调用（B1 + B4 同 dispatchKey 重放）；write/未知条目 SKIP', () => {
    const plan = buildSampledPlan(
      [
        { operation: 'r1', args: { a: '1' } },
        { operation: 'w1', args: {} },
        { operation: 'ghost', args: {} },
      ],
      catalog,
    );
    expect(plan.entries).toHaveLength(1);
    expect(plan.entries[0]!.operation).toBe('r1');
    expect(plan.entries[0]!.calls).toHaveLength(2);
    expect(plan.entries[0]!.calls[0]).toMatchObject({ phase: 'b1', dispatchKey: 'smoke-samples-r1-b1' });
    expect(plan.entries[0]!.calls[1]).toMatchObject({ phase: 'b4-replay', dispatchKey: 'smoke-samples-r1-b1' });
    expect(plan.totalCalls).toBe(2);
    expect(plan.skipped).toEqual([
      { operation: 'w1', reason: expect.stringContaining('access=write') },
      { operation: 'ghost', reason: expect.stringContaining('不在执行层自报清单里') },
    ]);
    expect(plan.truncatedCount).toBe(0);
  });

  it('单次运行预算上限 20 次调用：第 11 个条目被截断并如实登记', () => {
    const many = Array.from({ length: 11 }, (_, index) => ({ operation: `r${index}`, args: {} }));
    const wide: RawGatewayOperation[] = Array.from({ length: 11 }, (_, index) => ({ name: `r${index}`, access: 'read' }));
    const plan = buildSampledPlan(many, wide);
    expect(plan.entries).toHaveLength(10);
    expect(plan.totalCalls).toBe(SAMPLED_CALL_BUDGET);
    expect(plan.truncatedCount).toBe(1);
    expect(plan.skipped[0]).toMatchObject({ operation: 'r10', reason: expect.stringContaining('预算') });
  });

  it('受控常量是硬纪律：间隔 ≥10s、预算 =20、限流等待 =60s', () => {
    expect(SAMPLED_CALL_INTERVAL_MS).toBeGreaterThanOrEqual(10_000);
    expect(SAMPLED_CALL_BUDGET).toBe(20);
    expect(RATE_LIMIT_RETRY_WAIT_MS).toBe(60_000);
    expect(RATE_LIMITED_CODE).toBe('RATE_LIMITED');
  });
});

describe('isAdapterSyntheticFailure：B1 判据（宿主合成回执 = 没拿到执行层规范结果行）', () => {
  it('EXECUTION_* 命名空间与 result_unknown = 宿主合成（判负）', () => {
    expect(isAdapterSyntheticFailure({ status: 'failed', error: { code: 'EXECUTION_NO_RESULT', message: 'm' } })).toBe(true);
    expect(isAdapterSyntheticFailure({ status: 'failed', error: { code: 'EXECUTION_SPAWN_FAILED', message: 'm' } })).toBe(true);
    expect(isAdapterSyntheticFailure({ status: 'refused', error: { code: 'EXECUTION_REFUSED', message: 'm' } })).toBe(true);
    expect(isAdapterSyntheticFailure({ status: 'failed', error: { code: 'result_unknown', message: 'm' } })).toBe(true);
    expect(isAdapterSyntheticFailure({ status: 'failed', error: { code: 'EXECUTION_UNKNOWN_ERROR', message: 'm' } })).toBe(true);
  });

  it('执行层自报回执（业务失败/拒绝/成功）不算宿主合成（B1 过）', () => {
    expect(isAdapterSyntheticFailure({ status: 'failed', error: { code: 'QUERY_REQUIRED', message: 'm' } })).toBe(false);
    expect(isAdapterSyntheticFailure({ status: 'refused', error: { code: 'GATE_REFUSE', message: 'm' } })).toBe(false);
    expect(isAdapterSyntheticFailure({ status: 'completed', data: {} })).toBe(false);
    expect(isAdapterSyntheticFailure({ status: 'needs_input', missing: [] })).toBe(false);
    expect(isAdapterSyntheticFailure({ status: 'accepted', operationId: 'op1' })).toBe(false);
  });
});

describe('b3MissingCode：B3 判据（失败回执必须带非空 code；retryable 只记录不判定）', () => {
  it('failed/refused 缺 code 或空串 code = 违约', () => {
    expect(b3MissingCode({ status: 'failed', error: { code: '', message: 'm' } })).toBe(true);
    expect(b3MissingCode({ status: 'refused', error: { code: '', message: 'm' } })).toBe(true);
    const missingCode = { status: 'failed', error: { message: 'no code field' } } as unknown as ExecutionOutcome;
    expect(b3MissingCode(missingCode)).toBe(true);
  });

  it('失败回执带非空 code = 过；retryable=true（参数形状错误）不产生 B3 违约', () => {
    expect(b3MissingCode({ status: 'failed', error: { code: 'QUERY_REQUIRED', message: 'm', retryable: true } })).toBe(false);
    expect(b3MissingCode({ status: 'refused', error: { code: 'GATE_REFUSE', message: 'm' } })).toBe(false);
  });

  it('非失败回执（completed/needs_input/accepted）不在 B3 断言范围', () => {
    expect(b3MissingCode({ status: 'completed', data: {} })).toBe(false);
    expect(b3MissingCode({ status: 'needs_input', missing: [{ name: 'collection', description: 'd' }] })).toBe(false);
    expect(b3MissingCode({ status: 'accepted', operationId: 'op1' })).toBe(false);
  });
});

describe('rateLimitAction：限流等 60s 重试一次，再拒即停', () => {
  it('RATE_LIMITED 首次 → 等待重试；重试后仍 RATE_LIMITED → 停', () => {
    expect(rateLimitAction('RATE_LIMITED', false)).toBe('wait-and-retry');
    expect(rateLimitAction('RATE_LIMITED', true)).toBe('stop');
  });

  it('其它失败码不触发限流处置（只按普通失败记录）', () => {
    expect(rateLimitAction('QUERY_REQUIRED', false)).toBe('none');
    expect(rateLimitAction(undefined, false)).toBe('none');
  });
});

describe('CONF 行的严格格式', () => {
  it('finding 行：CONF finding <编号> | <must|should> | <操作名> | <说明>', () => {
    expect(formatConfFinding({ check: 'D3', severity: 'must', operation: 'dummy.query', message: 'est 超时未声明长任务' }))
      .toBe('CONF finding D3 | must | dummy.query | est 超时未声明长任务');
    expect(formatConfFinding({ check: 'B3', severity: 'must', operation: 'r1', message: '缺 code' }))
      .toBe('CONF finding B3 | must | r1 | 缺 code');
    expect(formatConfFinding({ check: 'D7', severity: 'should', operation: '*', message: '全清单' }))
      .toBe('CONF finding D7 | should | * | 全清单');
  });

  it('summary 行：CONF summary must=<n> should=<n>', () => {
    expect(formatConfSummary(0, 1)).toBe('CONF summary must=0 should=1');
    expect(formatConfSummary(2, 0)).toBe('CONF summary must=2 should=0');
  });
});

describe('故意改坏的清单喂给判定路径：必须报出问题（D 系列）', () => {
  const broken: RawGatewayOperation[] = [
    { name: 'ok.query', access: 'read', est_seconds: 10, capability: '查询' },
    // est 换算 3600000ms ≥ 单次调用超时 60000ms，但没声明 long_running → D3 must；缺 capability → D7 should。
    { name: 'bad.est', access: 'read', est_seconds: 3600 },
    // access / est_seconds / capability 全缺 → D1 must + D2 must + D7 should。
    { name: 'no.decl' },
    // protocol=proposal.create 但没有任何带 payload.schema 的参数 → D5 must。
    // （protocol 是清单原始面的自报字段，RawGatewayOperation 类型面按未知字段忽略——
    // 判定模块就是从原始面窄化读它的，测试构造用 as 断言对齐。）
    { name: 'prop.no.schema', access: 'write', est_seconds: 1, capability: '提案', protocol: 'proposal.create' } as RawGatewayOperation,
  ];

  it('判定模块报出 D1/D2/D3/D5 的 must 问题', () => {
    const issues = checkExecutionLayerConformance(broken, EXECUTION_CALL_TIMEOUT_MS);
    expect(issues.some((issue) => issue.check === 'D1' && issue.severity === 'must' && issue.operation === 'no.decl')).toBe(true);
    expect(issues.some((issue) => issue.check === 'D2' && issue.severity === 'must' && issue.operation === 'no.decl')).toBe(true);
    expect(issues.some((issue) => issue.check === 'D3' && issue.severity === 'must' && issue.operation === 'bad.est')).toBe(true);
    expect(issues.some((issue) => issue.check === 'D5' && issue.severity === 'must' && issue.operation === 'prop.no.schema')).toBe(true);
    // 参照行（声明齐备的只读操作）不产生任何问题。
    expect(issues.some((issue) => issue.operation === 'ok.query')).toBe(false);
  });

  it('每个问题都能打出严格格式的 CONF finding 行，且汇总行计数一致', () => {
    const issues = checkExecutionLayerConformance(broken, EXECUTION_CALL_TIMEOUT_MS);
    for (const issue of issues) {
      expect(formatConfFinding(issue)).toMatch(/^CONF finding D\d \| (must|should) \| [^|]+ \| .+/);
    }
    const must = issues.filter((issue) => issue.severity === 'must').length;
    const should = issues.filter((issue) => issue.severity === 'should').length;
    expect(formatConfSummary(must, should)).toBe(`CONF summary must=${must} should=${should}`);
    expect(must).toBeGreaterThan(0);
  });
});

describe('结构性禁探针：探针函数拒绝 conformance 模式凭据（运行时断言兜底）', () => {
  it('传 conformance 模式对象给探针函数 → 以「只接受 readonly-probe 模式」中止（类型面之外的第二道闸）', async () => {
    // 绊线必须是真红：断言匹配的是入口运行时断言的**具体中止原因**。若把入口断言去掉，
    // 函数会继续走到后面的探针逻辑并抛别的错误（如「只读探针无目标」），不含这串词 → 本用例红。
    await expect(runReadOnlyProbeSteps(
      { kind: 'conformance' } as never,
      { client: {} as never, accessByName: new Map(), operations: [], requestedOp: undefined, probeArgs: {}, readings: [] },
    )).rejects.toThrow(/readonly-probe 模式/);
  });
});

// ---------------------------------------------------------------------------
// 子进程集成：对仓内 dummy 夹具真跑（不触真实层）
// ---------------------------------------------------------------------------

function runSmoke(args: readonly string[], outPath: string, timeoutMs = 25_000): { status: number | null; stdout: string; stderr: string } {
  const env: NodeJS.ProcessEnv = { ...process.env, TMPDIR: os.tmpdir() };
  const result = spawnSync(process.execPath, ['--import', 'tsx', SMOKE, ...args, `--out=${outPath}`], {
    cwd: REPO_ROOT,
    env,
    encoding: 'utf8',
    timeout: timeoutMs,
  });
  return { status: result.status, stdout: result.stdout ?? '', stderr: result.stderr ?? '' };
}

const evidencePath = (name: string): string => path.join(os.tmpdir(), `real-smoke-test-${name}-${process.pid}.json`);

/** 样例文件落盘（返回路径）：--samples / --plan 的子进程用例用。 */
function writeSamplesFile(name: string, content: string): string {
  const filePath = path.join(os.tmpdir(), `real-smoke-samples-${name}-${process.pid}.json`);
  writeFileSync(filePath, content);
  return filePath;
}

describe('子进程集成：硬闸与只读走通（仓内 dummy）', () => {
  it('干跑：exit 0 且打印「干跑结束」（不发任何调用）', () => {
    const run = runSmoke([], evidencePath('dry'));
    expect(run.status).toBe(0);
    expect(run.stdout).toContain('干跑结束');
  });

  it('写 operation 被硬闸中止：exit 2 且打印中止原因', () => {
    const run = runSmoke(['--run', '--op=dummy.commit'], evidencePath('write'));
    expect(run.status).toBe(2);
    expect(run.stderr).toContain('安全硬闸');
    expect(run.stderr).toContain('access=write');
  });

  it('只读 operation 走通：exit 0 且只读集合非空', () => {
    const run = runSmoke(['--run', '--op=dummy.query', '--arg=collection=alpha'], evidencePath('read'));
    expect(run.status).toBe(0);
    expect(run.stdout).toContain('只读集合');
  });
});

describe('子进程集成：--conformance（仓内 dummy，参照实现声明检查必须干净）', () => {
  it('--run --conformance：exit 0、CONF summary must=0、B3 只记录 retryable，且绝不执行 S4/S5 探针', () => {
    const run = runSmoke(['--run', '--conformance'], evidencePath('conf'));
    expect(run.status).toBe(0);
    expect(run.stdout).toContain('CONF summary must=0');
    // 结构性禁探针的输出面证据：conformance 模式下不允许出现探针步骤。
    expect(run.stdout).not.toContain('[S4]');
    expect(run.stdout).not.toContain('[S5]');
    expect(run.stdout).not.toContain('read-probe');
    expect(run.stdout).not.toContain('dispatchkey-replay');
    // B3 对每个只读操作发一次无参调用；dummy 缺参回执 retryable=true 是参数形状错误的
    // 合法声明——只记录，不产生 finding（owner 2026-12-23 裁决）。
    expect(run.stdout).toContain('B3 dummy.query');
    expect(run.stdout).toContain('B3 ballot.query');
    expect(run.stdout).toContain('retryable 只记录，不判定');
    expect(run.stdout).not.toContain('CONF finding B3');
    // 未给 --samples：整段 B1/B2/B4 采样必须留下 SKIP 读数（文档 §5：「没跑」不得读成「过了」），
    // 否则 must=0 会冒充全过。
    expect(run.stdout).toContain('未给 --samples=<路径>：B1/B2/B4 受控采样本轮未执行（SKIP）');
    expect(run.stdout).toContain('[SKIP] 受控采样 B1/B2/B4（未给 --samples，本轮未执行）');
    expect(run.stdout).toContain('skip=1');
  }, 60_000);

  it('--conformance 不带 --run：仍是干跑（不发任何调用）', () => {
    const run = runSmoke(['--conformance'], evidencePath('conf-dry'));
    expect(run.status).toBe(0);
    expect(run.stdout).toContain('干跑结束');
    expect(run.stdout).toContain('[conformance]');
  });

  it('--samples 真跑但缺 --conformance：exit 2 且说明用法', () => {
    const samples = writeSamplesFile('missing-conf', '{"operations":[{"operation":"dummy.query","args":{"collection":"alpha"}}]}');
    const run = runSmoke(['--run', `--samples=${samples}`], evidencePath('samples-noconf'));
    expect(run.status).toBe(2);
    expect(run.stderr).toContain('--samples 需要与 --conformance --run 同用');
  });

  it('--plan：只打印将要调用的操作与次数，不发起任何调用（零调用，秒回）', () => {
    const samples = writeSamplesFile(
      'plan',
      '{"operations":[{"operation":"dummy.query","args":{"collection":"alpha"}},{"operation":"ballot.query","args":{"topic":"demo"}},{"operation":"dummy.commit","args":{}}]}',
    );
    const run = runSmoke(['--samples=' + samples, '--plan'], evidencePath('plan'));
    expect(run.status).toBe(0);
    expect(run.stdout).toContain('--plan 生效：只打印将要调用的操作与次数，不发起任何调用');
    expect(run.stdout).toContain('dummy.query：2 次（B1 正常调用 + B4 同 dispatchKey 重放）');
    expect(run.stdout).toContain('调用合计：4 次');
    expect(run.stdout).toContain('SKIP dummy.commit');
    // 计划模式零调用：没有 B1/B3 调用读数行，没有 CONF finding。
    expect(run.stdout).not.toContain('CONF finding');
    expect(run.stdout).not.toContain('B1 dummy.query');
    expect(run.stdout).not.toContain('B3 dummy.query');
  });

  it('坏样例文件（非 JSON）：--plan 下 exit 2 且打印中止原因', () => {
    const samples = writeSamplesFile('broken', 'not json at all');
    const run = runSmoke(['--samples=' + samples, '--plan'], evidencePath('samples-broken'));
    expect(run.status).toBe(2);
    expect(run.stderr).toContain('中止');
    expect(run.stderr).toContain('样例文件');
  });

  it('受控采样真跑（1 条目）：B1/B2/B4 读数齐全、两次调用间隔 ≥10s、exit 0', () => {
    const samples = writeSamplesFile('live', '{"operations":[{"operation":"dummy.query","args":{"collection":"alpha"}}]}');
    const run = runSmoke(['--run', '--conformance', `--samples=${samples}`], evidencePath('samples-live'), 80_000);
    expect(run.status).toBe(0);
    expect(run.stdout).toContain('B1 dummy.query');
    expect(run.stdout).toContain('B2 dummy.query');
    expect(run.stdout).toContain('B4 dummy.query');
    // 受控间隔：两次采样调用的总间隔（读数行上的受控保证值）必须 ≥10s。
    const intervalMatch = run.stdout.match(/两次调用间隔 (\d+)ms ≥/);
    expect(intervalMatch).not.toBeNull();
    expect(Number(intervalMatch![1])).toBeGreaterThanOrEqual(10_000);
    expect(run.stdout).toContain('CONF summary must=0');
  }, 90_000);
});
