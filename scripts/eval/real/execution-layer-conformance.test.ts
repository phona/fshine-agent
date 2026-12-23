/**
 * 执行层自报清单形状合规判定的测试（`scripts/eval/real/execution-layer-conformance.ts`）。
 *
 * 四道锁（全部不跑模型、不触网、无子进程）：
 *   ① 逐检查反向用例：手工构造坏清单，D1/D2/D3/D4/D5/D7 每条都能报出对应问题；
 *   ② 参照实现干净：仓内 dummy 的 `__golden__/operations-list.json` 判定 must 档必须 0 条；
 *      对 golden 逐条故意改坏（去 access、去 est_seconds、est 换算超超时不声明
 *      long_running、去 proposal.create 的 payload schema、去共享方的 confirmation flag），
 *      每个改坏都必须让对应检查变红；
 *   ③ 与名字无关：两份操作名/参数名完全不同但结构相同的清单，判定结果除操作名外一致；
 *   ④ 源码卫生：判定模块源码不出现业务词（禁词清单见 FORBIDDEN_WORDS；其中执行层实例名
 *      是 debt 台账 `*.test.ts` 计数面的 needle，按 scripts/debt-ledger-guard.test.ts
 *      同款惯例用 charCode 运行期构造，本文件源码面不留它的连续字面量），
 *      且不做文件读写/子进程/网络（无对应 import 与调用形状）。
 *
 * 反向绊线（亲跑验证）：把实现里任一条判据放宽（例如 D3 只在 est 严格大于超时才查、
 * D4 允许两个操作互为对方作保、D5 放过 schema 顶层非 object/array），对应用例立刻红。
 */
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import {
  EXECUTION_CALL_TIMEOUT_MS,
  type RawGatewayOperation,
} from '../../../packages/agent/src/dummy-cli-client';
import {
  checkExecutionLayerConformance,
  type ConformanceIssue,
} from './execution-layer-conformance';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const GOLDEN_PATH = path.join(HERE, '..', 'fixtures', 'dummy-platform', '__golden__', 'operations-list.json');
const MODULE_PATH = path.join(HERE, 'execution-layer-conformance.ts');

/**
 * 源码卫生禁词（派工单给定）：判定模块是编排面，业务词出现即判负。
 * 执行层实例名是 debt 台账 `*.test.ts` 计数面的 needle：按
 * scripts/debt-ledger-guard.test.ts 同款惯例用 charCode 运行期构造（49,55,100,122），
 * 本文件源码面不留它的连续字面量；卫生检查对被扫模块仍然按拼出的真词全文匹配，力度不变。
 */
const EXECUTOR_INSTANCE_NAME = [49, 55, 100, 122].map((code) => String.fromCharCode(code)).join('');
const FORBIDDEN_WORDS = ['voucher', 'finance', 'payroll', EXECUTOR_INSTANCE_NAME, '芳晟', '账套'] as const;

function goldenOperations(): RawGatewayOperation[] {
  const parsed = JSON.parse(readFileSync(GOLDEN_PATH, 'utf8')) as { operations: unknown };
  return parsed.operations as RawGatewayOperation[];
}

/** 手工清单允许携带类型面之外的原始字段（如 protocol），统一在调用边界放宽形状。 */
function issuesOf(ops: Array<Record<string, unknown>>, timeoutMs?: number): ConformanceIssue[] {
  return checkExecutionLayerConformance(
    ops as unknown as RawGatewayOperation[],
    timeoutMs ?? EXECUTION_CALL_TIMEOUT_MS,
  );
}

/** 全绿基线操作（改一处即触发对应检查）。 */
function goodOp(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    name: 'shape.op',
    access: 'read',
    est_seconds: 5,
    long_running: false,
    capability: 'shape-capability',
    args: { positional: [], flags: [] },
    ...overrides,
  };
}

function findCheck(issues: ConformanceIssue[], check: string, operation?: string): ConformanceIssue[] {
  return issues.filter(
    (issue) => issue.check === check && (operation === undefined || issue.operation === operation),
  );
}

/**
 * 取唯一一条问题：先断言长度为 1 再取元素。noUncheckedIndexedAccess 下 `hits[0]`
 * 是可能 undefined，非空断言收口到这一个点（断言强度不变：长度为 1 仍然先验）。
 */
function soleIssue(issues: ConformanceIssue[], check?: string, operation?: string): ConformanceIssue {
  const hits = check === undefined ? issues : findCheck(issues, check, operation);
  expect(hits).toHaveLength(1);
  return hits[0]!;
}

describe('D1（must）：access 声明', () => {
  it('未声明 access 报 must', () => {
    const issues = issuesOf([goodOp({ name: 'no.access', access: undefined })]);
    expect(soleIssue(issues, 'D1', 'no.access').severity).toBe('must');
  });

  it('access 超出 read/write/scratch 报 must（精确匹配，大小写不放行）', () => {
    for (const [label, access] of [
      ['delete', 'delete'],
      ['大写 READ', 'READ'],
      ['空串', ''],
    ] as const) {
      const issues = issuesOf([goodOp({ name: `bad.access.${label}`, access })]);
      expect(soleIssue(issues, 'D1', `bad.access.${label}`).severity, `access=${JSON.stringify(access)}`).toBe('must');
    }
  });

  it('三种合法 access 都不报 D1', () => {
    for (const access of ['read', 'write', 'scratch'] as const) {
      const issues = issuesOf([goodOp({ name: `ok.access.${access}`, access })]);
      expect(findCheck(issues, 'D1', `ok.access.${access}`)).toHaveLength(0);
    }
  });
});

describe('D2（must）：est_seconds 自报', () => {
  it.each([
    ['缺失', undefined],
    ['为 0', 0],
    ['为负数', -3],
    ['为字符串', '30'],
    ['为 NaN', Number.NaN],
    ['为 Infinity', Number.POSITIVE_INFINITY],
  ])('est_seconds %s 报 must（且 D3 因形状不合法跳过）', (_label, value) => {
    const issues = issuesOf([goodOp({ name: 'bad.est', est_seconds: value })]);
    expect(soleIssue(issues, 'D2', 'bad.est').severity).toBe('must');
    expect(findCheck(issues, 'D3', 'bad.est')).toHaveLength(0);
  });

  it('小数 est_seconds 合法不报', () => {
    const issues = issuesOf([goodOp({ name: 'ok.est', est_seconds: 0.5 })]);
    expect(findCheck(issues, 'D2', 'ok.est')).toHaveLength(0);
  });
});

describe('D3（must）：长任务声明', () => {
  it('est 换算毫秒等于默认超时（≥ 边界）且 long_running 非 true → 红；超时用导入常量，不抄数值', () => {
    // 不传第二参：证明缺省超时来自导入的 EXECUTION_CALL_TIMEOUT_MS。
    const issues = checkExecutionLayerConformance([
      goodOp({ name: 'at.boundary', est_seconds: EXECUTION_CALL_TIMEOUT_MS / 1000 }),
    ] as unknown as RawGatewayOperation[]);
    const hit = soleIssue(issues, 'D3', 'at.boundary');
    expect(hit.severity).toBe('must');
    expect(hit.message).toContain(String(EXECUTION_CALL_TIMEOUT_MS));
  });

  it('同样 est 但 long_running: true → 不报', () => {
    const issues = issuesOf([
      goodOp({ name: 'long.declared', est_seconds: EXECUTION_CALL_TIMEOUT_MS / 1000, long_running: true }),
    ]);
    expect(findCheck(issues, 'D3', 'long.declared')).toHaveLength(0);
  });

  it('est 换算毫秒低于默认超时且未声明 long_running → 不报', () => {
    const issues = issuesOf([
      goodOp({ name: 'short.call', est_seconds: EXECUTION_CALL_TIMEOUT_MS / 1000 - 1 }),
    ]);
    expect(findCheck(issues, 'D3', 'short.call')).toHaveLength(0);
  });

  it('超时毫秒数走入参：1s 超时下 est 1s 触发、0.9s 不触发', () => {
    expect(soleIssue(issuesOf([goodOp({ name: 't.one', est_seconds: 1 })], 1000), 'D3', 't.one').severity).toBe('must');
    expect(findCheck(issuesOf([goodOp({ name: 't.nine', est_seconds: 0.9 })], 1000), 'D3', 't.nine')).toHaveLength(0);
  });

  it('long_running 是字符串 "true" 不算声明 → 红（只认布尔 true）', () => {
    const issues = issuesOf([goodOp({ name: 'string.true', est_seconds: 1, long_running: 'true' })], 1000);
    expect(findCheck(issues, 'D3', 'string.true')).toHaveLength(1);
  });

  it('model_visible: false 且超时 → 不报（模型调不到的操作谈不上超时）', () => {
    const issues = issuesOf([
      goodOp({ name: 'hidden.slow', est_seconds: EXECUTION_CALL_TIMEOUT_MS / 1000, model_visible: false }),
    ]);
    expect(findCheck(issues, 'D3', 'hidden.slow')).toHaveLength(0);
  });

  it('model_visible: true 且超时 → 照旧报', () => {
    const issues = issuesOf([
      goodOp({ name: 'visible.slow', est_seconds: EXECUTION_CALL_TIMEOUT_MS / 1000, model_visible: true }),
    ]);
    expect(findCheck(issues, 'D3', 'visible.slow')).toHaveLength(1);
  });

  it('未声明 model_visible 且超时 → 照旧报（按可见处理，规则不变）', () => {
    const issues = issuesOf([
      goodOp({ name: 'default.slow', est_seconds: EXECUTION_CALL_TIMEOUT_MS / 1000 }),
    ]);
    expect(findCheck(issues, 'D3', 'default.slow')).toHaveLength(1);
  });

  it('绊线：model_visible 是字符串 "false"（非显式布尔 false）→ 照旧报（只认显式 false，与 D4 同口径）', () => {
    const issues = issuesOf([
      goodOp({ name: 'string.hidden', est_seconds: EXECUTION_CALL_TIMEOUT_MS / 1000, model_visible: 'false' }),
    ]);
    expect(findCheck(issues, 'D3', 'string.hidden')).toHaveLength(1);
  });
});

describe('D4（should）：确认面', () => {
  /** 无任何确认面的写操作（flag 用 --plain，避免与判据一的名字形状耦合）。 */
  const dullWrite = (overrides: Record<string, unknown> = {}): Record<string, unknown> =>
    goodOp({
      name: 'dull.write',
      access: 'write',
      capability: 'cap.lonely',
      args: { positional: [], flags: [{ flag: '--plain' }] },
      ...overrides,
    });

  it('无任何确认面 → should，说明以「模型可见」收尾', () => {
    const hit = soleIssue(issuesOf([dullWrite()]), 'D4', 'dull.write');
    expect(hit.severity).toBe('should');
    expect(hit.message.endsWith('模型可见')).toBe(true);
  });

  it('model_visible: false → 说明以「模型不可见」收尾', () => {
    const hit = soleIssue(issuesOf([dullWrite({ model_visible: false })]), 'D4', 'dull.write');
    expect(hit.message.endsWith('模型不可见')).toBe(true);
  });

  it('判据一：flag 名含 confirmation 即有面', () => {
    const op = dullWrite({
      args: { positional: [], flags: [{ flag: '--x-confirmation-y' }] },
    });
    expect(findCheck(issuesOf([op]), 'D4', 'dull.write')).toHaveLength(0);
  });

  it('判据二：声明了 protocol（非空字符串）即有面', () => {
    expect(findCheck(issuesOf([dullWrite({ protocol: 'proposal.commit' })]), 'D4', 'dull.write')).toHaveLength(0);
  });

  it('判据三：与有直接确认面的操作共享 capability 即有面', () => {
    const holder = dullWrite({
      name: 'holder.write',
      capability: 'cap.shared',
      args: { positional: [], flags: [{ flag: '--confirmation' }] },
    });
    const mate = dullWrite({ name: 'mate.write', capability: 'cap.shared' });
    const issues = issuesOf([mate, holder]);
    expect(findCheck(issues, 'D4', 'mate.write')).toHaveLength(0);
    expect(findCheck(issues, 'D4', 'holder.write')).toHaveLength(0);
  });

  it('判据三的作保方以 protocol 声明确认面同样有效', () => {
    const holder = dullWrite({ name: 'proto.holder', capability: 'cap.proto', protocol: 'x.y' });
    const mate = dullWrite({ name: 'proto.mate', capability: 'cap.proto' });
    expect(findCheck(issuesOf([mate, holder]), 'D4', 'proto.mate')).toHaveLength(0);
  });

  it('绊线：两个无直接确认面的操作共享 capability，不许互为作保（都报）', () => {
    const a = dullWrite({ name: 'twin.a', capability: 'cap.twin' });
    const b = dullWrite({ name: 'twin.b', capability: 'cap.twin' });
    const issues = issuesOf([a, b]);
    expect(findCheck(issues, 'D4', 'twin.a')).toHaveLength(1);
    expect(findCheck(issues, 'D4', 'twin.b')).toHaveLength(1);
  });

  it('read/scratch 不适用 D4', () => {
    const issues = issuesOf([
      goodOp({ name: 'plain.read', access: 'read' }),
      goodOp({ name: 'plain.scratch', access: 'scratch' }),
    ]);
    expect(findCheck(issues, 'D4')).toHaveLength(0);
  });
});

describe('D5（must）：proposal payload schema', () => {
  /** proposal.create 基线操作（positional 带 payload.schema object），改 args 即变坏。 */
  const proposalOp = (overrides: Record<string, unknown> = {}): Record<string, unknown> => ({
    name: 'prop.create',
    access: 'write',
    est_seconds: 5,
    long_running: false,
    capability: 'cap.prop',
    protocol: 'proposal.create',
    args: {
      positional: [{ name: 'payload', required: true, payload: { schema: { type: 'object' } } }],
      flags: [],
    },
    ...overrides,
  });

  it('带 payload.schema（顶层 object）→ 不报', () => {
    expect(findCheck(issuesOf([proposalOp()]), 'D5', 'prop.create')).toHaveLength(0);
  });

  it('schema 顶层 array → 不报', () => {
    const op = proposalOp({
      args: { positional: [{ name: 'p', payload: { schema: { type: 'array' } } }], flags: [] },
    });
    expect(findCheck(issuesOf([op]), 'D5', 'prop.create')).toHaveLength(0);
  });

  it('oneOf 每个分支 object/array → 不报；有分支是 string → 报 must', () => {
    const okOp = proposalOp({
      args: {
        positional: [{ name: 'p', payload: { schema: { oneOf: [{ type: 'object' }, { type: 'array' }] } } }],
        flags: [],
      },
    });
    expect(findCheck(issuesOf([okOp]), 'D5', 'prop.create')).toHaveLength(0);

    const badOp = proposalOp({
      args: {
        positional: [{ name: 'p', payload: { schema: { oneOf: [{ type: 'object' }, { type: 'string' }] } } }],
        flags: [],
      },
    });
    expect(soleIssue(issuesOf([badOp]), 'D5', 'prop.create').severity).toBe('must');
  });

  it.each([
    ['payload 缺 schema 字段', {}],
    ['payload.schema 为 null', { schema: null }],
  ])('%s：两条子句各记一条 must', (_label, payload) => {
    const op = proposalOp({ args: { positional: [{ name: 'p', payload }], flags: [] } });
    const hits = findCheck(issuesOf([op]), 'D5', 'prop.create');
    expect(hits).toHaveLength(2);
    expect(hits.every((hit) => hit.severity === 'must')).toBe(true);
  });

  it('schema 顶层是 string → 报一条 must（schema 存在，只违反顶层形状子句）', () => {
    const op = proposalOp({
      args: { positional: [{ name: 'p', payload: { schema: { type: 'string' } } }], flags: [] },
    });
    expect(soleIssue(issuesOf([op]), 'D5', 'prop.create').severity).toBe('must');
  });

  it('没有任何 payload 参数 → 报 must', () => {
    const op = proposalOp({ args: { positional: [], flags: [{ flag: '--x' }] } });
    const hits = findCheck(issuesOf([op]), 'D5', 'prop.create');
    expect(hits.length).toBeGreaterThanOrEqual(1);
    expect(hits.every((hit) => hit.severity === 'must')).toBe(true);
  });

  it('flag 带 payload 缺 schema → 也报（payload 检查覆盖 positional 与 flags）', () => {
    const op = proposalOp({
      args: {
        positional: [{ name: 'p', payload: { schema: { type: 'object' } } }],
        flags: [{ flag: '--extra', payload: {} }],
      },
    });
    expect(findCheck(issuesOf([op]), 'D5', 'prop.create').length).toBeGreaterThanOrEqual(1);
  });

  it('payload 是非对象形状（字符串）→ 按「带 payload 缺 schema」报', () => {
    const op = proposalOp({
      args: { positional: [{ name: 'p', payload: 'not-an-object' }], flags: [] },
    });
    expect(findCheck(issuesOf([op]), 'D5', 'prop.create').length).toBeGreaterThanOrEqual(1);
  });

  it('范围钉子（全局口径）：非 proposal.create 操作带 payload 缺 schema 也报 must（子句二全局，与夹具守卫④同口径）', () => {
    for (const protocol of ['proposal.commit', null]) {
      const op = proposalOp({
        protocol,
        args: { positional: [{ name: 'p', payload: {} }], flags: [] },
      });
      const hits = findCheck(issuesOf([op]), 'D5', 'prop.create');
      expect(hits.length, `protocol=${JSON.stringify(protocol)}`).toBeGreaterThanOrEqual(1);
      expect(hits.every((hit) => hit.severity === 'must'), `protocol=${JSON.stringify(protocol)}`).toBe(true);
    }
  });

  it('范围钉子（子句一限定）：非 proposal.create 操作没有 payload 参数，不报子句一（子句二空转）', () => {
    const op = proposalOp({ protocol: 'proposal.commit', args: { positional: [], flags: [] } });
    expect(findCheck(issuesOf([op]), 'D5', 'prop.create')).toHaveLength(0);
  });
});

describe('D7（should）：capability 非空', () => {
  it.each([
    ['缺失', undefined],
    ['为空串', ''],
    ['为纯空白', '   '],
  ])('capability %s 报 should', (_label, value) => {
    const issues = issuesOf([goodOp({ name: 'bad.cap', capability: value })]);
    expect(soleIssue(issues, 'D7', 'bad.cap').severity).toBe('should');
  });

  it('capability 有值 → 不报', () => {
    expect(findCheck(issuesOf([goodOp({ name: 'ok.cap' })]), 'D7', 'ok.cap')).toHaveLength(0);
  });
});

describe('参照实现（golden）干净', () => {
  it('golden 清单 must 档为 0 条', () => {
    const issues = checkExecutionLayerConformance(goldenOperations(), EXECUTION_CALL_TIMEOUT_MS);
    expect(issues.filter((issue) => issue.severity === 'must')).toEqual([]);
  });

  it('golden 的应当项恰好一条 D4，落在无确认面的长任务操作上，且注明模型可见', () => {
    const issues = checkExecutionLayerConformance(goldenOperations(), EXECUTION_CALL_TIMEOUT_MS);
    const only = soleIssue(issues);
    expect(only.check).toBe('D4');
    expect(only.severity).toBe('should');
    expect(only.operation).toBe('dummy.longtask');
    expect(only.message.endsWith('模型可见')).toBe(true);
  });
});

describe('golden 逐条改坏必红', () => {
  it('去掉 access → D1 红', () => {
    const ops = goldenOperations();
    const target = ops.find((op) => op.name === 'dummy.scratch');
    expect(target).toBeDefined();
    delete target!.access;
    const issues = checkExecutionLayerConformance(ops, EXECUTION_CALL_TIMEOUT_MS);
    expect(soleIssue(issues, 'D1', 'dummy.scratch').severity).toBe('must');
  });

  it('去掉 est_seconds → D2 红', () => {
    const ops = goldenOperations();
    const target = ops.find((op) => op.name === 'dummy.query');
    expect(target).toBeDefined();
    delete target!.est_seconds;
    const issues = checkExecutionLayerConformance(ops, EXECUTION_CALL_TIMEOUT_MS);
    expect(soleIssue(issues, 'D2', 'dummy.query').severity).toBe('must');
  });

  it('est 换算超过超时却不声明 long_running → D3 红', () => {
    const ops = goldenOperations();
    const target = ops.find((op) => op.name === 'dummy.query');
    expect(target).toBeDefined();
    target!.est_seconds = EXECUTION_CALL_TIMEOUT_MS / 1000 + 60;
    const issues = checkExecutionLayerConformance(ops, EXECUTION_CALL_TIMEOUT_MS);
    expect(soleIssue(issues, 'D3', 'dummy.query').severity).toBe('must');
  });

  it('去掉 proposal.create 操作的 payload schema → D5 红', () => {
    const ops = goldenOperations();
    const target = ops.find((op) => op.name === 'dummy.proposal');
    expect(target).toBeDefined();
    const payload = target!.args!.positional![0]!.payload as { schema?: unknown };
    expect(payload).toBeDefined();
    delete payload.schema;
    const issues = checkExecutionLayerConformance(ops, EXECUTION_CALL_TIMEOUT_MS);
    const hits = findCheck(issues, 'D5', 'dummy.proposal');
    expect(hits.length).toBeGreaterThanOrEqual(1);
    expect(hits.every((hit) => hit.severity === 'must')).toBe(true);
  });

  it('绊线：去掉共享方的 confirmation flag → D4 红（连带失去共享面的同伴）', () => {
    const ops = goldenOperations();
    const commit = ops.find((op) => op.name === 'dummy.commit');
    expect(commit).toBeDefined();
    commit!.args!.flags = commit!.args!.flags!.filter((flag) => flag.flag !== '--confirmation');
    const issues = checkExecutionLayerConformance(ops, EXECUTION_CALL_TIMEOUT_MS);
    expect(findCheck(issues, 'D4', 'dummy.commit')).toHaveLength(1);
    expect(findCheck(issues, 'D4', 'dummy.prepare')).toHaveLength(1);
  });
});

describe('与名字无关', () => {
  interface NamePack {
    ok: string;
    badAccess: string;
    zeroEst: string;
    dullWrite: string;
    noCap: string;
    cap1: string;
    cap2: string;
    cap3: string;
    cap4: string;
    flag: string;
    pos: string;
  }

  const PACK_A: NamePack = {
    ok: 'α.plan', badAccess: 'α.exec', zeroEst: 'α.instant', dullWrite: 'α.push', noCap: 'α.misc',
    cap1: '组甲', cap2: '组乙', cap3: '组丙', cap4: '组丁', flag: '--α-warp', pos: 'α载荷',
  };
  const PACK_B: NamePack = {
    ok: 'zz.final.1', badAccess: 'zz.run.x', zeroEst: 'q0', dullWrite: 'w_9', noCap: 'm-3',
    cap1: 'beta-a', cap2: 'beta-b', cap3: 'beta-c', cap4: 'beta-d', flag: '--twist', pos: 'chunk',
  };

  /** 结构相同的清单生成器：只有名字不同。flag 名刻意不含 confirmation，隔离 D4 判据一。 */
  function buildNamedList(pack: NamePack): Array<Record<string, unknown>> {
    return [
      {
        name: pack.ok, access: 'read', est_seconds: 5, long_running: false, capability: pack.cap1,
        args: { positional: [], flags: [] },
      },
      {
        name: pack.badAccess, access: 'exec', est_seconds: 5, long_running: false, capability: pack.cap2,
        args: { positional: [], flags: [] },
      },
      {
        name: pack.zeroEst, access: 'scratch', est_seconds: 0, long_running: false, capability: pack.cap3,
        args: { positional: [], flags: [] },
      },
      {
        name: pack.dullWrite, access: 'write', est_seconds: 5, long_running: false, capability: pack.cap4,
        args: { positional: [{ name: pack.pos, required: false }], flags: [{ flag: pack.flag, required: false }] },
      },
      {
        name: pack.noCap, access: 'read', est_seconds: 5, long_running: false,
        args: { positional: [], flags: [] },
      },
    ];
  }

  it('两份名字完全不同、结构相同的清单：结果除操作名外一致', () => {
    // 前置确认：两包名字两两不同。
    const valuesA = new Set<string>(Object.values(PACK_A));
    for (const value of Object.values(PACK_B)) {
      expect(valuesA.has(value), `${value} 应只属于一包`).toBe(false);
    }

    const issuesA = issuesOf(buildNamedList(PACK_A));
    const issuesB = issuesOf(buildNamedList(PACK_B));

    // 防假一致：两边都非空、报同样的检查序列。
    expect(issuesA.map((issue) => issue.check)).toEqual(['D1', 'D2', 'D4', 'D7']);
    expect(issuesB.map((issue) => issue.check)).toEqual(['D1', 'D2', 'D4', 'D7']);

    // 把 B 的操作名映射回 A 后深比较：check/severity/message 必须逐字一致。
    const bBackToA = new Map<string, string>(
      Object.entries(PACK_B).map(([key, value]) => [value, PACK_A[key as keyof NamePack]]),
    );
    const renamedB = issuesB.map((issue) => ({
      ...issue,
      operation: bBackToA.get(issue.operation) ?? issue.operation,
    }));
    expect(renamedB).toEqual(issuesA);
  });
});

describe('源码卫生', () => {
  const source = readFileSync(MODULE_PATH, 'utf8');

  it('业务禁词一个都不出现', () => {
    for (const word of FORBIDDEN_WORDS) {
      expect(source.toLowerCase().includes(word.toLowerCase()), `禁词：${word}`).toBe(false);
    }
  });

  it('纯函数形状：不做文件读写 / 子进程 / 网络', () => {
    expect(source).not.toMatch(/from 'node:/);
    expect(source).not.toMatch(/\b(spawn|execFile|execSync|fetch)\s*\(/);
    expect(source).not.toContain('require(');
  });
});
