/**
 * 能力目录派生守卫（判据档 §2 / 本切片 A3·G1）：目录必须完全由 operation 声明派生，
 * 没有任何手写业务名常量表。每条断言在「故意破坏」时必须红。
 */
import { describe, expect, it } from 'vitest';
import {
  deriveCapabilityCatalog,
  renderCapabilitySummary,
  type CapabilityEntry,
} from './src/capability-catalog';
import type { RawGatewayOperation } from './src/dummy-cli-client';

function op(name: string, access: 'read' | 'write' | 'scratch' | undefined, capability?: string): RawGatewayOperation {
  return { name, ...(access === undefined ? {} : { access }), ...(capability === undefined ? {} : { capability }) };
}

describe('能力目录派生（单一来源，无手写清单）', () => {
  it('① 空清单 → 空目录（没有任何硬编码业务名漏出来）', () => {
    expect(deriveCapabilityCatalog([])).toEqual([]);
  });

  it('② 全部 operation 未声明 capability → 空目录 + 空摘要（退化为现状）', () => {
    const ops = [op('a.query', 'read'), op('a.commit', 'write')];
    expect(deriveCapabilityCatalog(ops)).toEqual([]);
    expect(renderCapabilitySummary(deriveCapabilityCatalog(ops))).toBe('');
  });

  it('③ 同 capability 的 query/prepare/commit 合并为一项，read/write 取并集', () => {
    const ops = [
      op('dummy.query', 'read', '记录办理'),
      op('dummy.prepare', 'write', '记录办理'),
      op('dummy.commit', 'write', '记录办理'),
    ];
    expect(deriveCapabilityCatalog(ops)).toEqual([{ name: '记录办理', read: true, write: true }]);
  });

  it('④ 给清单加一个带新 capability 的 operation → 目录多一条（证明是派生的）', () => {
    const base = [op('dummy.query', 'read', '记录办理')];
    const before = deriveCapabilityCatalog(base);
    const after = deriveCapabilityCatalog([...base, op('new.export', 'write', '全新能力')]);
    expect(before).toHaveLength(1);
    expect(after).toHaveLength(2);
    expect(after).toContainEqual({ name: '全新能力', read: false, write: true });
  });

  it('⑤ 只读能力只读标记、仅写能力写标记，互不串味（复用 access 派生）', () => {
    const ops = [
      op('a.query', 'read', '只读核对'),
      op('a.export', 'write', '长时导出'),
    ];
    expect(deriveCapabilityCatalog(ops)).toEqual([
      { name: '只读核对', read: true, write: false },
      { name: '长时导出', read: false, write: true },
    ]);
    // 旧规（scratch 能力以 read:false/write:false 进目录）已废：本地计算类操作不进目录，
    // 见 ⑦（整条剔除）与 ⑧（混合能力保留、标记只看 read/write）。
  });

  it('⑥ 摘要只含业务名与读/写标记，不含 operation 名、不含 --、不含参数名', () => {
    const entries: CapabilityEntry[] = [
      { name: '记录办理', read: true, write: true },
      { name: '长时导出', read: false, write: true },
      { name: '只读核对', read: true, write: false },
    ];
    const summary = renderCapabilitySummary(entries);
    expect(summary).toBe('可办：记录办理（含写入）、长时导出（写入）、只读核对');
    expect(summary).not.toContain('dummy.');
    expect(summary).not.toContain('--');
    expect(summary).not.toContain('collection');
  });

  it('⑦ 纯本地计算（access 非 read/write）能力整条不进目录（与宿主允许集合同一把尺）', () => {
    // 宿主允许集合只收 access=read/write（readOnlyOperationNames ∪ writeOperationNames）：
    // 目录若把 scratch/未声明 access 的能力列进「可办」，Worker 也调不了——列着办不了。
    const ops = [
      op('invoice.parse', 'scratch', '票据解析'),
      op('invoice.render', 'scratch', '票据解析'),
      op('mystery.op', undefined, '票据解析'),
    ];
    expect(deriveCapabilityCatalog(ops)).toEqual([]);
    expect(renderCapabilitySummary(deriveCapabilityCatalog(ops))).toBe('');
  });

  it('⑧ 读写与本地计算混合的能力保留，标记只看 read/write 声明', () => {
    const ops = [
      op('record.query', 'read', '记录办理'),
      op('record.commit', 'write', '记录办理'),
      op('record.calc', 'scratch', '记录办理'),
      op('audit.view', 'read', '台账核对'),
      op('audit.calc', 'scratch', '台账核对'),
    ];
    expect(deriveCapabilityCatalog(ops)).toEqual([
      { name: '记录办理', read: true, write: true },
      { name: '台账核对', read: true, write: false },
    ]);
  });

  it('⑨ model_visible:false 的 operation 不进目录（缺省按可见，只认显式 false）', () => {
    const ops: RawGatewayOperation[] = [
      op('a.query', 'read', '记录办理'),
      // 与可见操作共享能力：能力保留，但隐藏操作的 write 不计标记。
      { name: 'a.hidden.commit', access: 'write', capability: '记录办理', model_visible: false },
      // 独占一个能力的隐藏操作：整条能力不出现。
      { name: 'a.secret', access: 'read', capability: '隐藏核对', model_visible: false },
      // 只认显式 false：显式 true 按可见。
      { name: 'a.shown', access: 'read', capability: '显式可见', model_visible: true },
    ];
    expect(deriveCapabilityCatalog(ops)).toEqual([
      { name: '记录办理', read: true, write: false },
      { name: '显式可见', read: true, write: false },
    ]);
    expect(deriveCapabilityCatalog(ops).map((entry) => entry.name)).not.toContain('隐藏核对');
  });

  it('⑩ 含本地计算能力的清单渲染后无空括号：摘要只剩读写能力', () => {
    const ops = [
      op('record.query', 'read', '记录办理'),
      op('record.commit', 'write', '记录办理'),
      op('invoice.parse', 'scratch', '票据解析'),
    ];
    const summary = renderCapabilitySummary(deriveCapabilityCatalog(ops));
    expect(summary).toBe('可办：记录办理（含写入）');
    expect(summary).not.toContain('（）');
    expect(summary).not.toContain('票据解析');
  });
});
