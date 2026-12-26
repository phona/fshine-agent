/**
 * date-period 冻结面守卫（第六轮之二，README 两句无守卫约束的收口）。
 *
 * README 写了两句约束、此前没有任何能变红的测试：
 *   a) 「runner 校验两聚合哈希，不一致拒绝运行」（README 第 20–21、25–26 行）——守
 *      convergence-r1/runner.ts 的 verifyLock（runner.ts:234）：锁缺失返回含「不存在」的
 *      问题串（主流程 runner.ts:776 放行，smoke/首轮前允许）；criteria/cases 哈希不一致
 *      必出问题串（主流程据此 fail-closed，退出码 2、不跑任何轮次）；一致为空。另对
 *      真套件数据断言实锁一致——冻结后改 cases/判据不重冻结，跑评测之前这条先红。
 *   c) 「不触碰 convergence-r1 的冻结用例集与判据锁」（README 第 3–4 行）——形状检查：
 *      本目录 .ts 不得 import convergence-r1 的 judge/cases/criteria 路径。这是对 import
 *      路径的格式检查（引号串含该路径段即红），不判语义。注意「判定复用 R1 judge」指
 *      runner.ts 自己复用（runner.ts:23-25 import），不是本目录 import。
 *
 * 为什么函数级测（ask 做法二）而非从评测入口测（做法一）：runner CLI 没有 dry-run/校验
 * 模式（parseArgs runner.ts:83 全览；--judge-selftest 走自测分支，不经过锁校验
 * runner.ts:750-754），锁校验通过的套件从入口继续跑就是模型轮次——「校验通过」情形从
 * 入口测绕不开模型。故按 ask 条件转做法二：只给 verifyLock 加 export（不改任何逻辑），
 * 直接调函数断言返回值。
 *
 * 反向绊线（实测读数记在提交说明）：
 *   · verifyLock 临时改成恒通过（return [];）→ criteria/cases 不一致、不可解析三例红；
 *     恢复绿；
 *   · 本目录造一个 import judge 的临时 .ts → 形状守卫红；删除绿。
 *
 * 误伤面（形状检查）：只看引号串里是否含 convergence-r1/(judge|cases|criteria) 路径段；
 * 注释文字、文件名清单（files 映射的复核清单）里出现同名文件不含路径段则不匹配。
 * 豁免面：本守卫文件自身（freeze-guard.test.ts）被扫描排除——它是唯一的豁免，理由：
 * 守卫自身需要 import runner（verifyLock）与 criteria（实锁复算），不是套件数据面；
 * 其余本目录 .ts（含未来新增）一律全扫。
 */
import { existsSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterAll, describe, expect, it } from 'vitest';
import { verifyLock } from '../../convergence-r1/runner';
import { sha256Hex, stableStringify } from '../../convergence-r1/hash';
import { buildCriteriaDocument } from '../../convergence-r1/criteria';
import { suite } from './suite';

const HERE = __dirname;
const GUARD_FILE = 'freeze-guard.test.ts';

const TMP_DIRS: string[] = [];
afterAll(() => {
  for (const dir of TMP_DIRS.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function freshDir(): string {
  const dir = mkdtempSync(path.join(os.tmpdir(), 'freeze-guard-'));
  TMP_DIRS.push(dir);
  return dir;
}

/** 冻结哈希的 canonical 形态：与 runner.ts:158 / freeze.ts:20 同款公式（三处同源，漂移需三处同改）。 */
function canonicalJson(value: unknown): string {
  return JSON.stringify(JSON.parse(stableStringify(value)), null, 2) + '\n';
}

describe('冻结锁校验（README：runner 校验两聚合哈希，不一致拒绝运行）', () => {
  const frozen = {
    criteriaSha256: 'a'.repeat(64),
    casesSha256: 'b'.repeat(64),
    criteriaText: '',
    casesText: '',
  };

  it('锁文件缺失 → 一条含「不存在」的问题串（smoke/首轮前允许，主流程放行）', () => {
    const problems = verifyLock(frozen, path.join(freshDir(), 'criteria.lock'));
    expect(problems).toHaveLength(1);
    expect(problems[0]).toContain('criteria.lock 不存在');
    // 主流程 runner.ts:776 的机械映射：含「不存在」的问题串不触发拒绝。
    expect(problems.some((p) => !p.includes('不存在'))).toBe(false);
  });

  it('criteria 哈希不一致 → 一条「criteria sha256 … 不一致——冻结后不得改判据」（主流程必拒绝）', () => {
    const dir = freshDir();
    writeFileSync(path.join(dir, 'criteria.lock'), JSON.stringify({ criteriaSha256: '9'.repeat(64), casesSha256: frozen.casesSha256 }));
    const problems = verifyLock(frozen, path.join(dir, 'criteria.lock'));
    expect(problems).toHaveLength(1);
    expect(problems[0]).toContain('criteria sha256 与 criteria.lock 不一致');
    expect(problems[0]).toContain('冻结后不得改判据');
    expect(problems[0]).toContain(`实际 ${frozen.criteriaSha256}`);
    expect(problems.some((p) => !p.includes('不存在'))).toBe(true);
  });

  it('cases 哈希不一致 → 一条「cases sha256 … 不一致——冻结后不得改用例」（主流程必拒绝）', () => {
    const dir = freshDir();
    writeFileSync(path.join(dir, 'criteria.lock'), JSON.stringify({ criteriaSha256: frozen.criteriaSha256, casesSha256: '7'.repeat(64) }));
    const problems = verifyLock(frozen, path.join(dir, 'criteria.lock'));
    expect(problems).toHaveLength(1);
    expect(problems[0]).toContain('cases sha256 与 criteria.lock 不一致');
    expect(problems[0]).toContain('冻结后不得改用例');
    expect(problems.some((p) => !p.includes('不存在'))).toBe(true);
  });

  it('锁不可解析 → 一条「criteria.lock 不可解析」（主流程必拒绝，不是放行）', () => {
    const dir = freshDir();
    writeFileSync(path.join(dir, 'criteria.lock'), 'not-json{{{');
    const problems = verifyLock(frozen, path.join(dir, 'criteria.lock'));
    expect(problems).toHaveLength(1);
    expect(problems[0]).toContain('criteria.lock 不可解析');
    expect(problems.some((p) => !p.includes('不存在'))).toBe(true);
  });

  it('一致 → 空问题串（校验通过）', () => {
    const dir = freshDir();
    writeFileSync(path.join(dir, 'criteria.lock'), JSON.stringify({ criteriaSha256: frozen.criteriaSha256, casesSha256: frozen.casesSha256 }));
    expect(verifyLock(frozen, path.join(dir, 'criteria.lock'))).toEqual([]);
  });

  it('date-period 实锁与套件数据一致：cases/判据改了不重冻结，这条在跑评测前先红', () => {
    expect(existsSync(suite.lockPath), 'criteria.lock 已生成（README：冻结后必须存在）').toBe(true);
    const criteriaText = canonicalJson(buildCriteriaDocument());
    const casesText = canonicalJson([...suite.cases]);
    const problems = verifyLock(
      { criteriaSha256: sha256Hex(criteriaText), casesSha256: sha256Hex(casesText), criteriaText, casesText },
      suite.lockPath,
    );
    expect(problems, `实锁不一致即拒绝运行（fail-closed）：${problems.join('；')}`).toEqual([]);
  });
});

describe('import 隔离形状（README：不触碰 convergence-r1 的冻结用例集与判据锁）', () => {
  /** 引号串里含 convergence-r1 的 judge/cases/criteria 路径段即红（import/export-from/require/
   *  动态 import 统一被这个形状盖住：任何模块引用都是一条完整引号串）。 */
  const FORBIDDEN_IMPORT = /['"][^'"]*convergence-r1\/(judge|cases|criteria)(?:\.[cm]?js)?['"]/;

  function suiteTsFiles(): string[] {
    return readdirSync(HERE, { recursive: true })
      .map(String)
      .filter((rel) => rel.endsWith('.ts') && rel !== GUARD_FILE)
      .sort();
  }

  it('守卫非空转：本目录至少扫到 suite.ts 与一个 cases/*.ts', () => {
    const files = suiteTsFiles();
    expect(files).toContain('suite.ts');
    expect(files.some((f) => f.startsWith(`cases${path.sep}`) && f.endsWith('.ts'))).toBe(true);
  });

  it('本目录 .ts（守卫自身除外）不 import convergence-r1 的 judge/cases/criteria 路径', () => {
    for (const rel of suiteTsFiles()) {
      const text = readFileSync(path.join(HERE, rel), 'utf8');
      const hit = text.match(FORBIDDEN_IMPORT);
      expect(hit, `${rel} 出现对 convergence-r1 ${hit?.[1] ?? ''} 的 import（套件只带数据面；判定复用 R1 judge 是 runner 复用，不是本目录 import）`).toBeNull();
    }
  });
});
