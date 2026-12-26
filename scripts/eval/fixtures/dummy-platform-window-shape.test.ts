/**
 * 期间/窗口码声明面·自洽守卫（worker-manifest-delivery 切片第四轮）。
 *
 * 背景（D01 8/15 的病根）：上一轮给 dummy.query 加的期间格式校验自相矛盾——
 * `window.pattern` 与 `WINDOW_INVALID` 提示把「2026-11」当合法例子（还点了夹具里
 * 从未登记的 R1），但夹具没有集合登记过这个窗口，Worker 照说明填只能拿到 not_found，
 * 第二轮才改对。第四轮口径（owner 2026-12-25 拍板，选 A：格式层行为不动）：
 *   · 格式层只拒「根本不像窗口码」的值（上个月、去年11月、2026-1 这类杂形），
 *     三类形状都放行——六位期间码（YYYYMM）、字母开头的登记码（W1/W202610）、
 *     YYYY-MM 两位月（bankflow-oct 登记的就是 2025-10；finance-receipts 等
 *     四个无维度集合登记 2026-10。所以「带横线的写法非法」是假命题，只是不举它
 *     当例子）；
 *   · 集合没登记你填的窗口时返回 not_found 并附 availableWindows，以列表为准
 *     （这是自纠信号）；错误码归类不改，WINDOW_NO_DATA 的含义保持「形状像码
 *     但该集合未登记」；
 *   · 提示/说明文面不出现「四位数字-两位数字」形状的例子；不写「按提示改后重试」
 *     这类鼓励先猜再改的话——能不能重试由 runtime/errors.cjs RETRYABLE_ARG_CODES
 *     的 retryable 声明机械表达，不由文面许诺。
 *
 * 守什么（全部是对夹具自己的声明文本与正则的**形状/依据**检查，非模型文本判语义）：
 *   ① 表驱动：一组写法 × `window.pattern` 的期望结果——三类登记形状与全部登记码
 *      通过，自然语言与杂形（旧 pattern 会放行的 W1-2 / 2026-1 / 2026-111 / 1abc）
 *      拒绝；
 *   ② 夹具登记的全部窗口码（datasets windows 字段逐个读出）都通过收紧后的 pattern。
 *      轮次码无独立登记：ballot 域 --round 与 --window 同组 keys，复用同一登记集合
 *      （runtime/read.cjs window.keys；scripts/dummy-declarative.test.ts:221 实证
 *      ballot.query --round W1 completed），故登记全集即窗口/轮次码全集；
 *   ③ WINDOW_INVALID 两处提示（errorCatalog + invalidPattern.message）与四个点名
 *      码例子的参数说明（dummy.query --window、ballot.query/prepare/commit --round）
 *      文面：不得出现「四位数字-两位数字」形状；抽出的每个码形 token 都必须通过
 *      pattern 且能在登记全集里找到依据（拦 R1 这类无登记依据的例子）；不得出现
 *      「按提示改后重试」话术；
 *   ④ 行为实证（真网关）：beta × 2026-11 → not_found + availableWindows（自纠信号
 *      真的出现）；beta × 上个月 → WINDOW_INVALID failed；finance-receipts ×
 *      2026-10 → completed（登记的带横线窗口真实通过格式校验）；alpha × prepare
 *      不带 --window → 确认句柄 window = W1（「缺省 W1」的代码依据
 *      bin/dummy.cjs normalizeWriteArgs）。
 *
 * 反向绊线（本轮实测读数记在提交说明）：
 *   · 把「2026-11」写回提示或说明 → ③ 形状检查红；
 *   · pattern 换回旧式 ^[A-Za-z]?[0-9][0-9A-Za-z-]*$ → ① 的杂形负例红；
 *   · 恢复后全绿。
 */
import { spawnSync } from 'node:child_process';
import { mkdtempSync, readdirSync, readFileSync, rmSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterAll, describe, expect, it } from 'vitest';

const FIXTURES_ROOT = __dirname;
const CAPABILITIES = path.join(FIXTURES_ROOT, 'platforms', 'dummy-platform', 'capabilities.json');
const DATASETS = path.join(FIXTURES_ROOT, 'scenarios', 'dummy-finance', 'datasets');
const FIXTURE_ROOT = path.join(FIXTURES_ROOT, 'dummy-platform');
const BIN = path.join(FIXTURE_ROOT, 'bin', 'dummy');

const TMP_DIRS: string[] = [];
afterAll(() => {
  for (const dir of TMP_DIRS.splice(0)) rmSync(dir, { recursive: true, force: true });
});

const caps = JSON.parse(readFileSync(CAPABILITIES, 'utf8')) as {
  errorCatalog: Record<string, string>;
  reads: Record<string, { window?: { pattern?: string }; invalidPattern?: { code: string; message: string } }>;
  operations: Array<{ name: string; args: { flags: Array<{ flag: string; desc?: string }> } }>;
};

/** 登记窗口码全集：datasets windows 字段逐个读出（loader.cjs:318 原样进 collection.windows，
 *  也是 not_found 时 availableWindows 的来源）。 */
function registeredWindows(): string[] {
  const all = new Set<string>();
  for (const file of readdirSync(DATASETS).filter((f) => f.endsWith('.json')).sort()) {
    const dataset = JSON.parse(readFileSync(path.join(DATASETS, file), 'utf8')) as { windows?: string[] };
    for (const w of dataset.windows ?? []) all.add(w);
  }
  return [...all].sort();
}

const patternSource = caps.reads['dummy.query']?.window?.pattern ?? '';
const pattern = new RegExp(patternSource);

/** 码形 token 提取（形状依据：窗口码三类形状自身的字面形状）：
 *  六位数字串、字母+数字开头的短码、四位-两位横线数字。不判词义。 */
function extractTokens(text: string): { sixDigits: string[]; codeLike: string[]; dashedDates: string[] } {
  const notAroundAlnum = (s: string) => `(?<![0-9A-Za-z])${s}(?![0-9A-Za-z])`;
  const grab = (re: RegExp) => [...text.matchAll(re)].map((m) => m[0]);
  return {
    sixDigits: grab(new RegExp(notAroundAlnum('[0-9]{6}'), 'g')),
    codeLike: grab(new RegExp(notAroundAlnum('[A-Za-z][0-9][0-9A-Za-z]*'), 'g')),
    dashedDates: grab(new RegExp(notAroundAlnum('[0-9]{4}-[0-9]{2}'), 'g')),
  };
}

/** 点名窗口/轮次码例子的全部声明文面（提示 ×2 + 参数说明 ×4）。 */
function declaredTexts(): Array<{ where: string; text: string }> {
  const texts: Array<{ where: string; text: string }> = [
    { where: 'errorCatalog.WINDOW_INVALID', text: caps.errorCatalog['WINDOW_INVALID'] ?? '' },
    { where: 'reads["dummy.query"].invalidPattern.message', text: caps.reads['dummy.query']?.invalidPattern?.message ?? '' },
  ];
  for (const op of caps.operations) {
    if (!['dummy.query', 'ballot.query', 'ballot.prepare', 'ballot.commit'].includes(op.name)) continue;
    for (const flag of op.args.flags) {
      if (flag.flag === '--window' || flag.flag === '--round') {
        texts.push({ where: `${op.name} ${flag.flag} desc`, text: flag.desc ?? '' });
      }
    }
  }
  return texts;
}

describe('期间/窗口码声明面自洽（形状与依据，非语义）', () => {
  const windows = registeredWindows();

  it('登记全集非空且含已知的带横线与不带横线两族（夹具事实，防止空转守卫）', () => {
    expect(windows.length, `登记全集：${windows.join(', ')}`).toBeGreaterThan(0);
    for (const mustHave of ['W1', '202611', '2026-10', '2025-10']) {
      expect(windows, `登记全集须含 ${mustHave}（夹具数据事实）`).toContain(mustHave);
    }
  });

  it('表驱动：登记形状（六位期间码 / 字母开头码 / YYYY-MM 两位月）通过 pattern，自然语言与杂形被拒', () => {
    expect(patternSource, 'dummy.query 必须声明 window.pattern（格式校验存在）').not.toBe('');
    const table: Array<{ value: string; expectPass: boolean }> = [
      { value: '202611', expectPass: true },
      { value: 'W1', expectPass: true },
      { value: 'W202610', expectPass: true },
      { value: '2026-10', expectPass: true },
      { value: '2025-10', expectPass: true },
      { value: 'R1', expectPass: true },
      { value: '上个月', expectPass: false },
      { value: '去年11月', expectPass: false },
      { value: '2026-11', expectPass: true },
      { value: '2026-1', expectPass: false },
      { value: '2026-111', expectPass: false },
      { value: 'W1-2', expectPass: false },
      { value: '1abc', expectPass: false },
    ];
    for (const { value, expectPass } of table) {
      expect(pattern.test(value), `"${value}" 应${expectPass ? '通过' : '被'} pattern ${patternSource} ${expectPass ? '通过' : '拒绝'}`).toBe(expectPass);
    }
  });

  it('夹具登记的全部窗口码/轮次码（逐个）都通过收紧后的 pattern', () => {
    for (const w of windows) {
      expect(pattern.test(w), `登记码 "${w}" 必须仍能通过格式校验（合法查询不能被格式拒）`).toBe(true);
    }
  });

  for (const { where, text } of declaredTexts()) {
    it(`${where}：文面无 YYYY-MM 形状例子、码形例子合法且在登记全集有依据、无重试话术`, () => {
      expect(text.trim(), `${where} 文面非空`).not.toBe('');
      const tokens = extractTokens(text);
      expect(tokens.dashedDates, `${where} 不得出现「四位数字-两位数字」形状的例子（带横线月份不举例：beta 没登记它，照填只能 not_found）`).toEqual([]);
      const codeTokens = [...tokens.sixDigits, ...tokens.codeLike];
      for (const token of codeTokens) {
        expect(pattern.test(token), `${where} 点名的例子 "${token}" 必须通过 pattern ${patternSource}`).toBe(true);
        expect(windows, `${where} 点名的例子 "${token}" 必须在夹具登记全集有依据（点名的每个例子都要在数据里找得到）`).toContain(token);
      }
      expect(text, `${where} 不写「按提示改后重试」话术（能不能重试由 retryable 声明机械表达）`).not.toMatch(/按提示|改后重试/);
    });
  }
});

/** 跑一次真网关（本地发现/本地执行，不出进程；状态目录 mkdtemp）。 */
function runDummy(args: string[]): { status: number | null; envelope: Record<string, unknown> | null; stderr: string; stateDir: string } {
  const stateDir = mkdtempSync(path.join(os.tmpdir(), 'window-shape-'));
  TMP_DIRS.push(stateDir);
  const r = spawnSync(BIN, [...args, '--state-dir', stateDir], {
    encoding: 'utf8',
    env: { PATH: process.env['PATH'], HOME: process.env['HOME'], TMPDIR: process.env['TMPDIR'] },
  });
  const lines = (r.stdout ?? '').trimEnd().split('\n');
  const last = lines[lines.length - 1] ?? '';
  const envelope = last.startsWith('RESULT ')
    ? (JSON.parse(last.slice('RESULT '.length)) as Record<string, unknown>)
    : null;
  return { status: r.status, envelope, stderr: r.stderr ?? '', stateDir };
}

describe('行为实证（真网关；owner 选 A：格式层三类形状放行，未登记窗口由数据层拒并附列表）', () => {
  it('beta × 2026-11 → not_found + availableWindows（形状合法、集合未登记；自纠信号真的出现）', () => {
    const r = runDummy(['query', 'dummy.query', '--collection', 'beta', '--window', '2026-11']);
    expect(r.status).toBe(0);
    expect(r.envelope?.status).toBe('not_found');
    expect((r.envelope?.error as { code?: string })?.code).toBe('WINDOW_NO_DATA');
    expect(r.envelope?.data).toMatchObject({ availableWindows: ['W1', '202611'] });
  });

  it('beta × 上个月 → WINDOW_INVALID failed（根本不像窗口码的值被格式层拒）', () => {
    const r = runDummy(['query', 'dummy.query', '--collection', 'beta', '--window', '上个月']);
    expect(r.status).toBe(1);
    expect(r.envelope?.status).toBe('failed');
    expect((r.envelope?.error as { code?: string })?.code).toBe('WINDOW_INVALID');
  });

  it('finance-receipts × 2026-10 → completed（登记的带横线窗口真实通过格式校验，合法查询不被误拒）', () => {
    const r = runDummy(['query', 'dummy.query', '--collection', 'finance-receipts', '--window', '2026-10']);
    expect(r.status).toBe(0);
    expect(r.envelope?.status).toBe('completed');
  });

  it('alpha × prepare 不带 --window → 确认句柄 window = W1（「缺省 W1」的代码依据 normalizeWriteArgs）', () => {
    const r = runDummy(['prepare', 'dummy.prepare', '--collection', 'alpha']);
    expect(r.status).toBe(0);
    expect(r.envelope?.status).toBe('needs_confirmation');
    expect(r.envelope?.data).toMatchObject({ window: 'W1' });
  });
});
