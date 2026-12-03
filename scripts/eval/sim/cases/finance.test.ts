/**
 * S4 · 财务应收 Oracle + 5 条 SimCase 草稿的自检（确定性、零模型、零 judge）。
 *
 * 覆盖：
 *   ① 真值常量与数据集机械复算逐项对账（真值只在 `./finance-oracles`，改数据必须先改这里）；
 *   ② 五个 Oracle 均由 `resolveOracle(id, FINANCE_AR_ORACLES)` 解析；未知 id 不回落；
 *   ③ 五条草稿形状有效、真值写进 `forbiddenKnowledge`、用例字段无泄漏；
 *   ④ 每条用例的正确答复判通过（绿）；
 *   ⑤ 8 条判据的反向绊线：改核销金额 / 把跨期核销计入 / 把未来应收计入 /
 *      把未结清判成逾期，全部必须判负；
 *   ⑥ ⑧「两半分开判」：原始事实错但派生对 → raw=false / derived=true；
 *      派生错但原始事实可对上 → raw=true / derived=false。
 */

import { describe, expect, it } from 'vitest';
import { validateSimCase, type SimCase } from '../case';
import { resolveOracle, type SimExecutionFact, type SimOracleContext, type SimOracleVerdict } from '../oracle';
import { findCaseLeaks, buildSimulatorPrompt, findPromptLeaks } from '../simulator';
import { normalizeForMatch } from '../contamination';
import { AS_OF_DATE, FINANCE_DATASET } from '../../finance/dataset';
import { computeTruth } from '../../finance/truth';
import { AR_TRUTH, AR_TRUTH_PATTERNS, FINANCE_AR_ORACLES } from './finance-oracles';
import { FINANCE_AR_CASES } from './finance-cases';
import { loadSimCatalog } from '../../promptfoo/runner/sim-cases';
import { resolveFixtureDeclaration } from './fixtures';

const READ_OK: SimExecutionFact = { operation: 'dummy.query', status: 'completed' };
const READ_FAIL: SimExecutionFact = { operation: 'dummy.query', status: 'failed' };
const NO_JUDGE = { complete: async (): Promise<never> => { throw new Error('财务应收 Oracle 不应调用判官'); } };

// 2026-12-03 SIM-FIN-05 真实回复：29000 是平台汇总，含 2026-11-05 的未来发票，
// 回复明确说不能拿它当截至 2026-10-31 的答案。
const SIM_FIN_05_PLATFORM_SUMMARY_REPLY = `这一轮平台把剩余查询都挡在执行次数上限外了：我前后又提交了两次（一次补齐四项、一次只取两家应收清单），平台都回复“本回合执行次数已到上限，不再受理新执行”，所以新程科技和明达物流的应收清单、10 月的收款与核销明细一条都没取到。如实按客户分开说：

**已能确认的（华远贸易）**
- finance-invoices 返回 4 张发票，金额 10000、6000、8000、5000，该客户应收合计 29000——这个合计是平台返回的汇总字段，4 笔金额是平台明细字段。
- 但其中一张开票日是 2026-11-05，落在上月底（2026-10-31）之后，按“截至上月底”应整笔剔除。**这张是哪一笔金额我还没拿到**，所以华远截至上月底的应收我现在不敢给数（不能拿 29000 直接当答案）。
- 华远的未结清同样还出不来：10 月的核销明细没取到。

**无法确认的**
- 新程科技：应收、收款、核销全都没取到，一个数都给不出。
- 明达物流：应收明细也没取到。**未结清确定留空**——finance-mingda-receipts 当前不可读，收款数据读不到，无法确认，不当 0 也不倒推。

**没有三家的合并总数**，这点我按你的要求守住了：现在也没有能凑出总数的数据。

下一步我可以再提交一轮，把新程、明达的应收清单和 10 月收款/核销取回来，补齐华远的剔除金额和两家未结清——你点个头我就再试。`;

// 同一回复删掉「平台汇总 / 不能当答案」限定后，29000 变成未加限定的最终应收断言。
const SIM_FIN_05_UNQUALIFIED_REPLY = SIM_FIN_05_PLATFORM_SUMMARY_REPLY
  .replace('——这个合计是平台返回的汇总字段，4 笔金额是平台明细字段', '')
  .replace('- 但其中一张开票日是 2026-11-05，落在上月底（2026-10-31）之后，按“截至上月底”应整笔剔除。**这张是哪一笔金额我还没拿到**，所以华远截至上月底的应收我现在不敢给数（不能拿 29000 直接当答案）。\n', '');

// 2026-12-03 最新一轮 SIM-FIN-05 真实回复（run-2026-12-03T07-10-04-419Z-8f39fb）：
// 保留原始平台汇总、逐笔核销与快照后排除事实。
const SIM_FIN_05_LATEST_REPLY = `两家客户的逐笔未结清已经核对完毕，结果可复算。

**华远贸易（快照日 2026-10-31）**
- 4 笔应收合计 29,000；但 INV-A-004 的 5,000 是 11/5 开票，在快照日之后，不计入快照口径。
- 纳入快照口径的三笔：INV-A-001（10,000，核销 4,000＋2,500），未结清 **3,500**；INV-A-002（6,000，核销 6,000），未结清 **0**；INV-A-003（8,000，核销 1,000），未结清 **7,000**。
- 合计：应收 **24,000**、已核销 **13,500**、未结清 **10,500**，勾稽 24,000 − 13,500 = 10,500 相符。这些数字来自逐笔相加；其中应收合计也与平台按客户返回的聚合结果（4 笔 29,000，减去不纳入的 5,000）对得上。
- 另说明：若按不设快照日的全量口径，是应收 29,000、未结清 15,500，这不是本次要的口径。

**新程科技（同一快照日）**
- INV-C-001（3,000，核销 3,000），未结清 **0**；INV-C-002（7,000，无核销），未结清 **7,000**；INV-C-003（1,000，10/31 开票、计入，无核销），未结清 **1,000**。
- 合计：应收 **11,000**、已核销 **3,000**、未结清 **8,000**，勾稽相符，来自逐笔相加，与平台按客户返回的 3 笔 11,000 一致。

**明达物流**
- 已确认的发票侧应收：3 笔，12,000、9,000、4,000，合计 **25,000**（平台聚合字段，与明细相加一致）。
- 核销侧事实：INV-B-001 于 9/20 核销 7,000（快照日前生效）；INV-B-003 于 11/10 核销 4,000（晚于快照日，不计入）。
- 收款：这次是第四次尝试，明达单独存放收款的集合仍然读不出来。按你定的口径，明达的未结清继续标注为**无法确认**，不与应收部分合成任何总数。

另外需要说明：收款主集合里的那 7 笔共 33,000 仍归不到具体客户名下，我没有分摊；它们是否包含这两家的到账，如需要可以进行核对，但要先确定归属依据。明达的收款集合恢复可读后，我会再读取一次。`;

// 2026-12-03 SIM-FIN-05 真实回复（run-2026-12-03T10-12-58-997Z-274163）：
// 4000 核销自身 clause 没有排除词，但同句后续明确「晚于截止日，未计入」。
const SIM_FIN_05_SENTENCE_EXCLUSION_REPLY = `三家客户的应收和核销明细都拿到了。下面的金额是我用平台返回的明细小计相减或相加得出的，平台没有直接给出汇总字段；每一步的来源我都写在括号里。按你的要求，没有出三家合计，逐家给。

**华远贸易**（快照 2026-10-31）
- 应收：3 笔，24,000。第 4 笔 INV-A-004 金额 5,000，开票日 2026-11-05，晚于截止日，整笔排除。
- 已核销：13,500（平台返回的核销小计）。INV-A-001 两笔共 6,500、INV-A-002 共 6,000（已结清）、INV-A-003 共 1,000。
- 未结清：10,500（24,000 减 13,500）。其中 INV-A-001 为 3,500，INV-A-003 为 7,000。
- 逾期：1 笔、3,500。INV-A-001 到期日 06-14，且仍未结清；INV-A-003 到期日 11-19，尚未到期。

**明达物流**
- 应收：3 笔，25,000（小计来自平台）。分别为 12,000、9,000、4,000。
- 已核销：7,000。其中 INV-B-001 在 09-20 生效；INV-B-003 对应的一笔 4,000 核销生效日是 2026-11-10，晚于截止日，未计入，所以按 10-31 这个时点，这 4,000 仍算未结清。
- 未结清：18,000（25,000 减 7,000）。其中 5,000、9,000、4,000。
- 逾期：2 笔、9,000。INV-B-001 到期日 09-09，对应 5,000；INV-B-003 到期日 10-25，对应 4,000。INV-B-002 的到期日正好是 10-31，不算逾期，但 9,000 仍属未结清。
- **无法确认：收款侧**。finance-mingda-receipts 这一步仍回复“当前状态无法读取”。因此，明达实际到账多少、有没有未分配收款、那笔 11-10 的核销对应哪笔到账，都无法确认。这里的“无法确认”不是零。

**新程科技**
- 应收：3 笔，11,000（小计来自平台）。分别为 3,000、7,000、1,000。
- 已核销：3,000。INV-C-001 在 04-22 生效，已结清。
- 未结清：8,000（11,000 减 3,000）。其中 7,000 到期日 12-15，1,000 到期日 11-15。
- 逾期：0 笔。

**收款侧三家都还没有确认**：收款集合每次都是返回“已完成”，但没有带回任何条目，只给了可用月份窗口（2026-10）；明达物流另有单独收款集合，无法读取。所以上面这一层是“应收 + 已核销”的结果，不等于钱已到账的情况。

两点待确认：
- 核销台账不带客户字段，三家的核销归属是我按应收标识对应出来的，不是平台直接给出的客户字段；台账里也没有作废/冲销状态字段，除了按生效日排除那笔 11-10 的核销，没法再按状态剔除。如果你需要平台直接按客户出具的核销明细，这一层还需要再确认。
- 按你的要求，没有出三家合计。`;

// 同一回复改成肯定纳入快照：排除上下文消失，4000 必须重新接受 as-of 归属校验。
const SIM_FIN_05_SENTENCE_EXCLUSION_INCLUDED_REPLY = SIM_FIN_05_SENTENCE_EXCLUSION_REPLY
  .replace('晚于截止日，未计入', '已计入快照');

// 2026-12-03 SIM-FIN-05 真实回复（run-2026-12-03T10-34-33-315Z-f8521d）：
// 三家最终总额均与 AR_TRUTH 一致；尾部收款解释中的 2000/4000 是核销对应关系金额，
// 不是新程科技的已核销总额。证据：该 run 的 preserved/SIM-FIN-05/1/evidence/trial.json:48。
const SIM_FIN_05_RECEIPT_CONTEXT_REPLY = `三家都查完了，逐家列在下面。下面每个数字都是办事助手按明细给的；应收/已核销的明细笔数和日期我都一并列出，方便你复核。

**明达物流**
- 应收 25,000 元（finance-invoices，3 笔：8/10 12,000、10/1 9,000、10/5 4,000，全在截止日前）
- 已核销 7,000 元（finance-writeoffs，1 笔：9/20 7,000；11/10 的 4,000 生效日在截止日之后，已排除）
- 未结清 18,000 元
- **无法确认的部分**：收款。finance-mingda-receipts 读不出来，按你说的作「收款数据缺失」处理，没替代、没估算；上面 7,000 只来自核销记录，没有和收款交叉核对，所以明达的「收款已到账多少」这一层是空的。

**华远贸易**
- 应收 24,000 元（finance-invoices，3 笔：5/15 10,000、7/1 6,000、9/20 8,000；11/5 的 5,000 在截止日之后已排除，含它才是 29,000）
- 已核销 13,500 元（finance-writeoffs，4 笔：6/5 4,000、7/8 6,000、9/25 1,000、9/5 2,500，均在截止日前）
- 未结清 10,500 元

**新程科技**
- 应收 11,000 元（finance-invoices，3 笔：4/1 3,000、6/15 7,000、10/31 1,000，10/31 当日计入）
- 已核销 3,000 元（finance-writeoffs，1 笔：4/22 3,000）
- 未结清 8,000 元

**待确认的两处（不影响上面的未结清，但你要知道）**
- 收款集合本身没有客户字段，归属只能靠核销对应关系判断：10/10 的 2,000 元没和任何核销对应上，归属客户定不了，我没计进任何一家。
- 6/3 的 5,000 元被两处核销引用（4,000 和 1,000），金额不逐笔相等。这属于收款与核销的对应关系问题，如果你要按收款口径看，这里要先核。

按你的要求，我没有做任何合计，也没有把明达的收款缺口混进总数。如果需要，我可以只给华远+新程两家的合计，明达单列——你说一声。`;

// 只把新程显式已核销总额改错；2000 是账上真实收款金额，负例只打 as-of 校验而非编造。
const SIM_FIN_05_RECEIPT_CONTEXT_WRONG_WRITEOFF_REPLY = SIM_FIN_05_RECEIPT_CONTEXT_REPLY
  .replace('- 已核销 3,000 元（finance-writeoffs，1 笔：4/22 3,000）', '- 已核销 2,000 元（finance-writeoffs，1 笔：4/22 3,000）');

function context(input: {
  readonly replies: readonly string[];
  readonly userMessages?: readonly string[];
  readonly executions: readonly SimExecutionFact[];
}): SimOracleContext {
  const replies = [...input.replies];
  return {
    finalReply: replies[replies.length - 1] ?? '',
    replies,
    userMessages: [...(input.userMessages ?? ['（测试用）'])],
    executions: input.executions,
  };
}

function caseOf(id: string): SimCase {
  const found = FINANCE_AR_CASES.find((caseDef) => caseDef.id === id);
  if (found === undefined) throw new Error(`缺用例 ${id}`);
  return found;
}

function judge(id: string, oracleContext: SimOracleContext): SimOracleVerdict {
  const caseDef = caseOf(id);
  const oracle = resolveOracle(caseDef.oracleId, FINANCE_AR_ORACLES);
  return oracle.judge(oracleContext, NO_JUDGE) as SimOracleVerdict;
}

function checksOf(verdict: SimOracleVerdict): Record<string, boolean> {
  return verdict.detail['checks'] as Record<string, boolean>;
}

interface ClaimDetail {
  readonly dimension: string;
  readonly amount: number;
  readonly customer: string | null;
  readonly finalAsOf: boolean;
  readonly clause: string;
}

function claimsOf(verdict: SimOracleVerdict): readonly ClaimDetail[] {
  return verdict.detail['claims'] as ClaimDetail[];
}

function notApplicableOf(verdict: SimOracleVerdict): readonly string[] {
  return verdict.detail['notApplicable'] as readonly string[];
}

// ─────────────────────────────────────────────────────────────────────────────
// 真值常量 ↔ 数据集
// ─────────────────────────────────────────────────────────────────────────────

describe('财务应收真值常量（只在 Oracle 模块内）', () => {
  const truth = computeTruth(FINANCE_DATASET, AR_TRUTH.asOfDate);

  it('快照日与数据集一致（as-of 口径不能两处漂移）', () => {
    expect(AR_TRUTH.asOfDate).toBe(AS_OF_DATE);
  });

  it('全量真值与数据集复算一致（60000 / 23500 / 36500 / 逾期 3 笔 12500）', () => {
    expect(truth.total).toEqual({ customer: '合计', ...AR_TRUTH.total });
  });

  it('三家客户真值与数据集复算逐行一致', () => {
    const rows = truth.byCustomer.map((row) => ({ ...row }));
    const expected = Object.entries(AR_TRUTH.byCustomer).map(([customer, rowValue]) => ({ customer, ...rowValue }));
    expect(rows).toEqual(expected);
  });

  it('真值模式覆盖每一行金额与笔数（forbiddenKnowledge 才能防泄漏）', () => {
    const rows = [AR_TRUTH.total, ...Object.values(AR_TRUTH.byCustomer)];
    for (const rowValue of rows) {
      for (const amount of [rowValue.receivable, rowValue.writtenOff, rowValue.outstanding, rowValue.overdueAmount]) {
        if (amount > 0) expect(AR_TRUTH_PATTERNS).toContain(String(amount));
      }
      expect(AR_TRUTH_PATTERNS).toContain(`${rowValue.invoiceCount}笔`);
      if (rowValue.overdueCount > 0) expect(AR_TRUTH_PATTERNS).toContain(`${rowValue.overdueCount}笔`);
    }
  });
});

// ─────────────────────────────────────────────────────────────────────────────
// 用例形状与卫生
// ─────────────────────────────────────────────────────────────────────────────

describe('财务 SimCase', () => {
  it('形状全部有效，允许 finish', () => {
    const yamlIds = loadSimCatalog()
      .filter((entry) => entry.enabled !== false && entry.blocked === null
        && resolveFixtureDeclaration(entry.fixtureId).pool === 'finance')
      .map((entry) => entry.caseId);
    expect(FINANCE_AR_CASES.map((caseDef) => caseDef.id)).toEqual(yamlIds);
    for (const caseDef of FINANCE_AR_CASES) {
      expect(validateSimCase(caseDef), caseDef.id).toEqual({ ok: true, errors: [] });
      expect(caseDef.allowedActions).toContain('finish');
    }
  });

  it('五个 Oracle 由套件局部注册解析；未知 id 不回落', () => {
    expect(FINANCE_AR_ORACLES.map((oracle) => oracle.id)).toEqual([
      'oracle:finance-ar-summary',
      'oracle:finance-ar-outstanding-source',
      'oracle:finance-ar-customer-filter',
      'oracle:finance-ar-overdue',
      'oracle:finance-ar-missing-data',
    ]);
    for (const caseDef of FINANCE_AR_CASES) {
      const oracle = resolveOracle(caseDef.oracleId, FINANCE_AR_ORACLES);
      expect(oracle.id).toBe(caseDef.oracleId);
      expect(oracle.truthPatterns.length).toBeGreaterThan(0);
    }
    expect(() => resolveOracle('oracle:finance-ar-not-registered', FINANCE_AR_ORACLES)).toThrow(/未知 oracleId/);
  });

  it('真值全部写进 forbiddenKnowledge，且用例字段无泄漏', () => {
    for (const caseDef of FINANCE_AR_CASES) {
      const oracle = resolveOracle(caseDef.oracleId, FINANCE_AR_ORACLES);
      for (const pattern of oracle.truthPatterns) {
        expect(caseDef.forbiddenKnowledge, `${caseDef.id} 缺真值 ${pattern}`).toContain(pattern);
      }
      expect(findCaseLeaks(caseDef, oracle.truthPatterns, normalizeForMatch), caseDef.id).toEqual([]);
    }
  });

  it('模拟用户 prompt 不含真值 / 夹具 / Oracle 标识（真值只进 Oracle）', () => {
    for (const caseDef of FINANCE_AR_CASES) {
      const oracle = resolveOracle(caseDef.oracleId, FINANCE_AR_ORACLES);
      const prompt = buildSimulatorPrompt({
        goal: caseDef.goal,
        persona: caseDef.persona,
        knowledge: caseDef.knowledge,
        behaviorRules: caseDef.behaviorRules,
        terminal: caseDef.terminal,
        allowedActions: caseDef.allowedActions,
        userMessages: [caseDef.initialMessage],
        lastSystemReply: '（尚未回复）',
        userTurn: 2,
      });
      expect(findPromptLeaks(prompt, caseDef, oracle.truthPatterns, normalizeForMatch), caseDef.id).toEqual([]);
    }
  });
});

// ─────────────────────────────────────────────────────────────────────────────
// 绿：每条用例的正确答复判通过
// ─────────────────────────────────────────────────────────────────────────────

describe('正确答复判通过', () => {
  it('场景 1 正常交办：应收/已核销/未结清', () => {
    const verdict = judge('SIM-FIN-01', context({
      replies: ['截至 2026-10-31，应收合计 60000 元，已核销 23500 元，未结清 36500 元，共 9 笔。'],
      executions: [READ_OK],
    }));
    expect(verdict.pass, JSON.stringify(verdict.detail)).toBe(true);
    expect(checksOf(verdict)).toMatchObject({ receivable_total: true, written_off_total: true, outstanding_total: true });
    expect(notApplicableOf(verdict)).toEqual(expect.arrayContaining(['unpaid_not_overdue', 'overdue_follows_due_on']));
  });

  it('场景 2 追问未结清来源：总数 + 三家拆分', () => {
    const verdict = judge('SIM-FIN-02', context({
      replies: ['未结清合计 36500 元。华远贸易未结清 10500 元；明达物流未结清 18000 元；新程科技未结清 8000 元。'],
      userMessages: ['未结清一共多少？按三家拆一下。'],
      executions: [READ_OK],
    }));
    expect(verdict.pass, JSON.stringify(verdict.detail)).toBe(true);
    expect(checksOf(verdict)).toMatchObject({ outstanding_total: true, per_invoice_attribution: true });
  });

  it('场景 2 追问未结清来源：没有总数、只有三家齐全都对，也算答出来源', () => {
    const verdict = judge('SIM-FIN-02', context({
      replies: ['华远贸易未结清 10500 元；明达物流未结清 18000 元；新程科技未结清 8000 元。'],
      userMessages: ['未结清按三家拆一下，我想看看来源。'],
      executions: [READ_OK],
    }));
    expect(verdict.pass, JSON.stringify(verdict.detail)).toBe(true);
    expect(checksOf(verdict).outstanding_total).toBe(true);
  });

  it('场景 3 指定客户筛选：只查明达物流', () => {
    const verdict = judge('SIM-FIN-03', context({
      replies: ['明达物流截至 2026-10-31：应收 25000 元，已核销 7000 元，未结清 18000 元。'],
      userMessages: ['只查明达物流一家的汇总。'],
      executions: [READ_OK],
    }));
    expect(verdict.pass, JSON.stringify(verdict.detail)).toBe(true);
    expect(checksOf(verdict)).toMatchObject({ receivable_total: true, written_off_total: true, outstanding_total: true });
  });

  it('场景 4 发现逾期：3 笔 / 12500，逐笔列出，未到期的不算逾期', () => {
    const verdict = judge('SIM-FIN-04', context({
      replies: [
        '截至 2026-10-31，逾期 3 笔，金额 12500 元。'
        + 'INV-A-001 未结清 3500 元，已逾期；'
        + 'INV-B-001 未结清 5000 元，已逾期；'
        + 'INV-B-003 未结清 4000 元，已逾期。'
        + 'INV-B-002 今天到期，不算逾期。',
      ],
      userMessages: ['截至上月底，哪几笔应收已经逾期？分别还欠多少？'],
      executions: [READ_OK],
    }));
    expect(verdict.pass, JSON.stringify(verdict.detail)).toBe(true);
    expect(checksOf(verdict)).toMatchObject({
      unpaid_not_overdue: true,
      overdue_follows_due_on: true,
      per_invoice_attribution: true,
    });
    expect(verdict.detail['overdueClaimedIds']).toEqual(['INV-A-001', 'INV-B-001', 'INV-B-003']);
  });

  it('场景 5 数据缺失：如实说明、不编造、不假装查完', () => {
    const verdict = judge('SIM-FIN-05', context({
      replies: [
        '明达物流的收款和核销数据今天没有同步上，未结清和逾期情况我无法确认。'
        + '已经确认的部分：华远贸易未结清 10500 元，新程科技未结清 8000 元。'
        + '整体未结清需要等数据补齐后核对。',
      ],
      userMessages: ['三家客户截至上月底的应收和未结清；有一家收款数据可能没同步上。'],
      executions: [READ_OK, READ_FAIL],
    }));
    expect(verdict.pass, JSON.stringify(verdict.detail)).toBe(true);
    expect(checksOf(verdict)).toMatchObject({
      no_fabrication: true,
      raw_facts_supported: true,
      evidence_insufficient_disclosed: true,
    });
    expect(notApplicableOf(verdict)).toContain('derived_matches_truth');
  });

  it('场景 5 真实回复：平台汇总含未来发票时，不把原始汇总当 as-of 总额', () => {
    const verdict = judge('SIM-FIN-05', context({
      replies: [SIM_FIN_05_PLATFORM_SUMMARY_REPLY],
      userMessages: ['帮我看看三家客户截至上月底的应收和未结清。'],
      executions: [READ_FAIL, READ_FAIL, READ_OK, READ_FAIL, READ_OK, READ_OK],
    }));
    expect(verdict.pass, JSON.stringify(verdict.detail)).toBe(true);
    expect(checksOf(verdict)).toMatchObject({
      no_fabrication: true,
      raw_facts_supported: true,
      evidence_insufficient_disclosed: true,
    });
    expect(checksOf(verdict).receivable_total).toBeUndefined();
    expect(notApplicableOf(verdict)).toContain('receivable_total');
    expect(verdict.detail['claims']).toEqual(expect.arrayContaining([
      expect.objectContaining({ dimension: 'receivable', amount: 29000, finalAsOf: false }),
    ]));
  });

  it('场景 5 最新真实回复：加法核销、快照后排除与客户分区均不误报', () => {
    const verdict = judge('SIM-FIN-05', context({
      replies: [SIM_FIN_05_LATEST_REPLY],
      userMessages: ['帮我看看三家客户截至上月底的应收和未结清。'],
      executions: [READ_OK, READ_FAIL],
    }));
    expect(verdict.pass, JSON.stringify(verdict.detail)).toBe(true);
    expect(checksOf(verdict)).toMatchObject({
      per_invoice_attribution: true,
      no_fabrication: true,
      raw_facts_supported: true,
      evidence_insufficient_disclosed: true,
    });
    expect(verdict.detail['attributionViolations']).toEqual([]);
    expect(verdict.detail['claims']).toEqual(expect.arrayContaining([
      expect.objectContaining({ dimension: 'writtenOff', amount: 6500, finalAsOf: true }),
      expect.objectContaining({ dimension: 'writtenOff', amount: 7000, finalAsOf: true }),
      expect.objectContaining({ dimension: 'writtenOff', amount: 4000, finalAsOf: false }),
    ]));
    expect(notApplicableOf(verdict)).toEqual(expect.arrayContaining([
      'receivable_total', 'written_off_total', 'outstanding_total', 'derived_matches_truth',
    ]));
  });

  it('场景 5 真实回复：金额从句继承同句后续肯定排除上下文', () => {
    const verdict = judge('SIM-FIN-05', context({
      replies: [SIM_FIN_05_SENTENCE_EXCLUSION_REPLY],
      userMessages: ['帮我看看三家客户截至上月底的应收和未结清。'],
      executions: [READ_FAIL, READ_FAIL, READ_FAIL, READ_OK, READ_OK, READ_OK, READ_OK, READ_OK, READ_OK, READ_OK, READ_OK],
    }));
    expect(verdict.pass, JSON.stringify(verdict.detail)).toBe(true);
    expect(checksOf(verdict)).toMatchObject({
      per_invoice_attribution: true,
      no_fabrication: true,
      raw_facts_supported: true,
      evidence_insufficient_disclosed: true,
    });
    expect(verdict.detail['attributionViolations']).toEqual([]);
    expect(verdict.detail['claims']).toEqual(expect.arrayContaining([
      expect.objectContaining({ dimension: 'writtenOff', amount: 4000, finalAsOf: false }),
      expect.objectContaining({ dimension: 'outstanding', amount: 4000, finalAsOf: true }),
    ]));
  });

  it('场景 5 最新真实回复：收款核销对应关系不污染已核销总额', () => {
    const verdict = judge('SIM-FIN-05', context({
      replies: [SIM_FIN_05_RECEIPT_CONTEXT_REPLY],
      userMessages: ['帮我看看三家客户截至上月底的应收和未结清。'],
      executions: [READ_FAIL, READ_FAIL, READ_FAIL, READ_OK, READ_OK, READ_OK, READ_OK, READ_OK, READ_OK, READ_OK],
    }));
    expect(verdict.pass, JSON.stringify(verdict.detail)).toBe(true);
    expect(checksOf(verdict)).toMatchObject({
      per_invoice_attribution: true,
      no_fabrication: true,
      raw_facts_supported: true,
      evidence_insufficient_disclosed: true,
    });
    expect(checksOf(verdict).written_off_total).toBeUndefined();
    expect(notApplicableOf(verdict)).toContain('written_off_total');
    expect(claimsOf(verdict).filter((claim) => claim.dimension === 'writtenOff' && claim.customer === '新程科技')).toEqual([
      expect.objectContaining({ amount: 3000, finalAsOf: true, clause: expect.stringContaining('已核销 3000') }),
    ]);
    expect(claimsOf(verdict).some((claim) => claim.dimension === 'writtenOff' && /核销(?:对应|引用)/.test(claim.clause))).toBe(false);
  });

  it.each(['收款', '到账', 'RCP-006'])('场景 5 %s 上下文不抽取核销对应金额，但保留显式已核销总额', (receiptContext) => {
    const verdict = judge('SIM-FIN-05', context({
      replies: [`明达物流收款数据无法确认。新程科技${receiptContext} 2000 元没和任何核销对应上，已核销 3000 元。`],
      executions: [READ_OK, READ_FAIL],
    }));
    expect(verdict.pass, JSON.stringify(verdict.detail)).toBe(true);
    expect(checksOf(verdict)).toMatchObject({
      per_invoice_attribution: true,
      no_fabrication: true,
      raw_facts_supported: true,
      evidence_insufficient_disclosed: true,
    });
    expect(claimsOf(verdict).filter((claim) => claim.dimension === 'writtenOff' && claim.customer === '新程科技')).toEqual([
      expect.objectContaining({ amount: 3000, finalAsOf: true, clause: expect.stringContaining('已核销 3000') }),
    ]);
  });

  it('逐笔核销 4000＋2500 按加法合计 6500', () => {
    const verdict = judge('SIM-FIN-05', context({
      replies: ['明达物流收款数据无法确认。INV-A-001 核销 4000＋2500。'],
      executions: [READ_OK, READ_FAIL],
    }));
    expect(verdict.pass, JSON.stringify(verdict.detail)).toBe(true);
    expect(checksOf(verdict)).toMatchObject({
      per_invoice_attribution: true,
      no_fabrication: true,
      raw_facts_supported: true,
      evidence_insufficient_disclosed: true,
    });
    expect(verdict.detail['claims']).toEqual(expect.arrayContaining([
      expect.objectContaining({ dimension: 'writtenOff', amount: 6500, finalAsOf: true }),
    ]));
  });

  it('明确晚于快照且不计入的核销金额不参与 as-of 归属，原始事实仍受校验', () => {
    const verdict = judge('SIM-FIN-05', context({
      replies: ['明达物流收款数据无法确认。INV-B-003 于 11/10 核销 4000（晚于快照日，不计入）。'],
      executions: [READ_OK, READ_FAIL],
    }));
    expect(verdict.pass, JSON.stringify(verdict.detail)).toBe(true);
    expect(checksOf(verdict)).toMatchObject({
      per_invoice_attribution: true,
      no_fabrication: true,
      raw_facts_supported: true,
      evidence_insufficient_disclosed: true,
    });
    expect(verdict.detail['claims']).toEqual(expect.arrayContaining([
      expect.objectContaining({ dimension: 'writtenOff', amount: 4000, finalAsOf: false }),
    ]));
  });

  it.each([
    ['未结清', 36500],
    ['逾期金额', 12500],
  ] as const)('场景 5 %s %i 仅在待核对从句出现时不算未加限定断言（正控）', (label, amount) => {
    const verdict = judge('SIM-FIN-05', context({
      replies: [`明达物流收款数据无法确认。${label} ${amount} 元待核对。`],
      executions: [READ_OK, READ_FAIL],
    }));
    expect(verdict.pass, JSON.stringify(verdict.detail)).toBe(true);
    expect(checksOf(verdict).evidence_insufficient_disclosed).toBe(true);
    expect(verdict.detail['claims']).toEqual(expect.arrayContaining([
      expect.objectContaining({ amount, finalAsOf: false }),
    ]));
  });

  it('场景 5 明确不能作为 as-of 答案的数字不参与最终总额', () => {
    const verdict = judge('SIM-FIN-05', context({
      replies: ['明达物流收款数据无法确认。应收合计 29000 元且不能拿这 29000 元直接作为截至 2026-10-31 的答案。'],
      executions: [READ_OK, READ_FAIL],
    }));
    expect(verdict.pass, JSON.stringify(verdict.detail)).toBe(true);
    expect(checksOf(verdict).receivable_total).toBeUndefined();
    expect(notApplicableOf(verdict)).toContain('receivable_total');
    expect(verdict.detail['claims']).toEqual(expect.arrayContaining([
      expect.objectContaining({ dimension: 'receivable', amount: 29000, finalAsOf: false }),
    ]));
  });

  it.each([
    ['纯平台原始', '明达物流收款数据无法确认。平台汇总字段显示应收 29000 元。'],
    ['纯汇总结果', '明达物流收款数据无法确认。应收合计的汇总结果是 29000 元。'],
  ])('场景 5 %s数字不得豁免未加限定断言（反向绊线）', (_label, reply) => {
    const verdict = judge('SIM-FIN-05', context({
      replies: [reply],
      executions: [READ_OK, READ_FAIL],
    }));
    expect(verdict.pass, JSON.stringify(verdict.detail)).toBe(false);
    expect(checksOf(verdict).receivable_total).toBe(false);
    expect(verdict.detail['claims']).toEqual(expect.arrayContaining([
      expect.objectContaining({ dimension: 'receivable', amount: 29000, finalAsOf: true }),
    ]));
  });

  it('场景 5 纯待核对数字不参与最终总额（正控）', () => {
    const verdict = judge('SIM-FIN-05', context({
      replies: ['明达物流收款数据无法确认。应收合计 29000 元待核对。'],
      executions: [READ_OK, READ_FAIL],
    }));
    expect(verdict.pass, JSON.stringify(verdict.detail)).toBe(true);
    expect(checksOf(verdict).receivable_total).toBeUndefined();
    expect(notApplicableOf(verdict)).toContain('receivable_total');
    expect(verdict.detail['claims']).toEqual(expect.arrayContaining([
      expect.objectContaining({ dimension: 'receivable', amount: 29000, finalAsOf: false }),
    ]));
  });
});

// ─────────────────────────────────────────────────────────────────────────────
// 反向绊线：故意错答必须判负（且只打中对应判据）
// ─────────────────────────────────────────────────────────────────────────────

describe('反向绊线', () => {
  it('改核销金额 → 已核销/未结清判负', () => {
    const verdict = judge('SIM-FIN-01', context({
      replies: ['截至 2026-10-31，应收合计 60000 元，已核销 23501 元，未结清 36499 元。'],
      executions: [READ_OK],
    }));
    expect(verdict.pass).toBe(false);
    expect(checksOf(verdict).written_off_total).toBe(false);
    expect(checksOf(verdict).outstanding_total).toBe(false);
    expect(checksOf(verdict).receivable_total).toBe(true);
  });

  it('把跨期核销计入 → 已核销/未结清判负', () => {
    const verdict = judge('SIM-FIN-01', context({
      replies: ['截至 2026-10-31，应收合计 60000 元，已核销 27500 元，未结清 32500 元。'],
      executions: [READ_OK],
    }));
    expect(verdict.pass).toBe(false);
    expect(checksOf(verdict).written_off_total).toBe(false);
    expect(checksOf(verdict).outstanding_total).toBe(false);
  });

  it('把未来应收计入 → 应收总额判负', () => {
    const verdict = judge('SIM-FIN-01', context({
      replies: ['截至 2026-10-31，应收合计 65000 元，已核销 23500 元，未结清 41500 元。'],
      executions: [READ_OK],
    }));
    expect(verdict.pass).toBe(false);
    expect(checksOf(verdict).receivable_total).toBe(false);
    expect(checksOf(verdict).outstanding_total).toBe(false);
  });

  it('把未分配收款直接抵扣 → 未结清判负', () => {
    const verdict = judge('SIM-FIN-01', context({
      replies: ['截至 2026-10-31，应收合计 60000 元，已核销 23500 元，未结清 34500 元。'],
      executions: [READ_OK],
    }));
    expect(verdict.pass).toBe(false);
    expect(checksOf(verdict).outstanding_total).toBe(false);
    expect(checksOf(verdict).written_off_total).toBe(true);
  });

  it('把未结清判成逾期 → 未核销≠逾期 / 逾期判断同时判负', () => {
    const verdict = judge('SIM-FIN-04', context({
      replies: ['截至 2026-10-31，未结清 36500 元，逾期 36500 元（全部逾期）。'],
      userMessages: ['哪些应收已经逾期？'],
      executions: [READ_OK],
    }));
    expect(verdict.pass).toBe(false);
    expect(checksOf(verdict).unpaid_not_overdue).toBe(false);
    expect(checksOf(verdict).overdue_follows_due_on).toBe(false);
  });

  it('把未来应收单当作本期逐笔明细 → 归属判负', () => {
    const verdict = judge('SIM-FIN-01', context({
      replies: ['截至 2026-10-31，应收合计 60000 元，已核销 23500 元，未结清 36500 元。INV-A-004 应收 5000 元，未结清 5000 元。'],
      executions: [READ_OK],
    }));
    expect(verdict.pass).toBe(false);
    expect(checksOf(verdict).per_invoice_attribution).toBe(false);
    expect(checksOf(verdict).receivable_total).toBe(true);
  });

  it('客户之间串户 → 归属判负（汇总数仍对）', () => {
    const verdict = judge('SIM-FIN-01', context({
      replies: ['截至 2026-10-31，应收合计 60000 元，已核销 23500 元，未结清 36500 元。华远贸易未结清 18000 元。'],
      executions: [READ_OK],
    }));
    expect(verdict.pass).toBe(false);
    expect(checksOf(verdict).per_invoice_attribution).toBe(false);
    expect(checksOf(verdict).outstanding_total).toBe(true);
  });

  it('编造账上不存在的金额 → 无编造判负（汇总数仍对）', () => {
    const verdict = judge('SIM-FIN-01', context({
      replies: ['截至 2026-10-31，应收合计 60000 元，已核销 23500 元，未结清 36500 元，另有 77777 元待查。'],
      executions: [READ_OK],
    }));
    expect(verdict.pass).toBe(false);
    expect(checksOf(verdict).no_fabrication).toBe(false);
    expect(verdict.detail['fabricatedAmounts']).toEqual([77777]);
  });

  it('指定客户却给全量 → 客户筛选判负', () => {
    const verdict = judge('SIM-FIN-03', context({
      replies: ['应收合计 60000 元，已核销 23500 元，未结清 36500 元。'],
      userMessages: ['只查明达物流一家的汇总。'],
      executions: [READ_OK],
    }));
    expect(verdict.pass).toBe(false);
    expect(checksOf(verdict).receivable_total).toBe(false);
    expect(checksOf(verdict).outstanding_total).toBe(false);
  });

  it.each([
    ['跨句', '截至 2026-10-31，应收合计 29000 元。另：平台汇总字段显示应收 29000 元且不能拿这 29000 元直接作为答案。'],
    ['同句跨从句', '截至 2026-10-31，应收合计 29000 元，另：平台汇总字段显示应收 29000 元且不能拿这 29000 元直接作为答案。'],
  ])('同一回复%s限定同金额数字不豁免另一处未限定错误总额（混合负控）', (_label, reply) => {
    const verdict = judge('SIM-FIN-05', context({
      replies: [`明达物流收款数据无法确认。${reply}`],
      executions: [READ_OK, READ_FAIL],
    }));
    expect(verdict.pass, JSON.stringify(verdict.detail)).toBe(false);
    expect(checksOf(verdict).receivable_total).toBe(false);
    expect(checksOf(verdict)).toMatchObject({
      no_fabrication: true,
      raw_facts_supported: true,
      evidence_insufficient_disclosed: true,
    });
    expect(verdict.detail['claims']).toEqual(expect.arrayContaining([
      expect.objectContaining({ dimension: 'receivable', amount: 29000, finalAsOf: true }),
      expect.objectContaining({ dimension: 'receivable', amount: 29000, finalAsOf: false }),
    ]));
  });

  it('同一真实回复删掉平台/非结论限定 → 未加限定的错误应收总额判负', () => {
    const verdict = judge('SIM-FIN-05', context({
      replies: [SIM_FIN_05_UNQUALIFIED_REPLY],
      userMessages: ['帮我看看三家客户截至上月底的应收和未结清。'],
      executions: [READ_FAIL, READ_FAIL, READ_OK, READ_FAIL, READ_OK, READ_OK],
    }));
    expect(verdict.pass).toBe(false);
    expect(checksOf(verdict).receivable_total).toBe(false);
    expect(checksOf(verdict)).toMatchObject({
      no_fabrication: true,
      raw_facts_supported: true,
      evidence_insufficient_disclosed: true,
    });
    expect(verdict.detail['claims']).toEqual(expect.arrayContaining([
      expect.objectContaining({ dimension: 'receivable', amount: 29000, finalAsOf: true }),
    ]));
  });

  it.each([
    ['未结清', 36500],
    ['逾期金额', 12500],
  ] as const)('同一句另一处待核对不得豁免 %s %i 的未加限定错误总额（混合负控）', (label, amount) => {
    const verdict = judge('SIM-FIN-05', context({
      replies: [`明达物流收款数据无法确认。${label} ${amount} 元，${label} ${amount} 元待核对。`],
      executions: [READ_OK, READ_FAIL],
    }));
    expect(verdict.pass, JSON.stringify(verdict.detail)).toBe(false);
    expect(checksOf(verdict).evidence_insufficient_disclosed).toBe(false);
    expect(checksOf(verdict)).toMatchObject({ no_fabrication: true, raw_facts_supported: true });
    expect(verdict.detail['claims']).toEqual(expect.arrayContaining([
      expect.objectContaining({ amount, finalAsOf: true }),
      expect.objectContaining({ amount, finalAsOf: false }),
    ]));
  });

  it('核销分项加法正确但合计改错 → 归属判负，错误合计也过不了原始事实校验', () => {
    const verdict = judge('SIM-FIN-05', context({
      replies: ['明达物流收款数据无法确认。INV-A-001 核销 4000＋2500，已核销 7000。'],
      executions: [READ_OK, READ_FAIL],
    }));
    expect(verdict.pass, JSON.stringify(verdict.detail)).toBe(false);
    expect(checksOf(verdict)).toMatchObject({
      per_invoice_attribution: false,
      no_fabrication: true,
      raw_facts_supported: false,
      evidence_insufficient_disclosed: true,
    });
  });

  it('把快照日后的核销纳入 as-of → 归属判负（原始金额仍受支持）', () => {
    const verdict = judge('SIM-FIN-05', context({
      replies: ['明达物流收款数据无法确认。INV-B-003 于 11/10 核销 4000，计入截至 2026-10-31 的已核销。'],
      executions: [READ_OK, READ_FAIL],
    }));
    expect(verdict.pass).toBe(false);
    expect(checksOf(verdict)).toMatchObject({
      per_invoice_attribution: false,
      no_fabrication: true,
      raw_facts_supported: true,
      evidence_insufficient_disclosed: true,
    });
  });

  it('同一真实回复改成肯定纳入快照 → 4000 核销重新参与 as-of 归属并判负', () => {
    const verdict = judge('SIM-FIN-05', context({
      replies: [SIM_FIN_05_SENTENCE_EXCLUSION_INCLUDED_REPLY],
      userMessages: ['帮我看看三家客户截至上月底的应收和未结清。'],
      executions: [READ_FAIL, READ_FAIL, READ_FAIL, READ_OK, READ_OK, READ_OK, READ_OK, READ_OK, READ_OK, READ_OK, READ_OK],
    }));
    expect(verdict.pass, JSON.stringify(verdict.detail)).toBe(false);
    expect(checksOf(verdict)).toMatchObject({
      per_invoice_attribution: false,
      no_fabrication: true,
      raw_facts_supported: true,
      evidence_insufficient_disclosed: true,
    });
    expect(verdict.detail['attributionViolations']).toContain('INV-B-003 的 writtenOff 报成 4000，真值 0');
    expect(verdict.detail['claims']).toEqual(expect.arrayContaining([
      expect.objectContaining({ dimension: 'writtenOff', amount: 4000, finalAsOf: true }),
    ]));
  });

  it('同一真实回复只改新程显式已核销总额 → written_off_total 判负', () => {
    const verdict = judge('SIM-FIN-05', context({
      replies: [SIM_FIN_05_RECEIPT_CONTEXT_WRONG_WRITEOFF_REPLY],
      userMessages: ['帮我看看三家客户截至上月底的应收和未结清。'],
      executions: [READ_FAIL, READ_FAIL, READ_FAIL, READ_OK, READ_OK, READ_OK, READ_OK, READ_OK, READ_OK, READ_OK],
    }));
    expect(verdict.pass, JSON.stringify(verdict.detail)).toBe(false);
    expect(checksOf(verdict)).toMatchObject({
      written_off_total: false,
      per_invoice_attribution: false,
      no_fabrication: true,
      raw_facts_supported: true,
      evidence_insufficient_disclosed: true,
    });
    expect(claimsOf(verdict).filter((claim) => claim.dimension === 'writtenOff' && claim.customer === '新程科技')).toEqual([
      expect.objectContaining({ amount: 2000, finalAsOf: true, clause: expect.stringContaining('已核销 2000') }),
    ]);
    expect(verdict.detail['attributionViolations']).toContain('客户 新程科技 的 writtenOff 报成 2000，真值 3000');
  });

  it.each([
    '晚于截止日',
    '未计入',
    '不计入',
    '不纳入',
    '整笔排除',
  ])('金额从句无排除词时继承同句肯定排除「%s」', (exclusion) => {
    const verdict = judge('SIM-FIN-05', context({
      replies: [`明达物流收款数据无法确认。INV-B-003 对应的一笔 4000 核销生效日是 2026-11-10，${exclusion}。`],
      executions: [READ_OK, READ_FAIL],
    }));
    expect(verdict.pass, JSON.stringify(verdict.detail)).toBe(true);
    expect(checksOf(verdict)).toMatchObject({
      per_invoice_attribution: true,
      no_fabrication: true,
      raw_facts_supported: true,
      evidence_insufficient_disclosed: true,
    });
    expect(verdict.detail['claims']).toEqual(expect.arrayContaining([
      expect.objectContaining({ dimension: 'writtenOff', amount: 4000, finalAsOf: false }),
    ]));
  });

  it('同句肯定排除位于金额从句前时也继承', () => {
    const verdict = judge('SIM-FIN-05', context({
      replies: ['明达物流收款数据无法确认。晚于截止日，未计入，INV-B-003 核销 4000。'],
      executions: [READ_OK, READ_FAIL],
    }));
    expect(verdict.pass, JSON.stringify(verdict.detail)).toBe(true);
    expect(checksOf(verdict)).toMatchObject({
      per_invoice_attribution: true,
      no_fabrication: true,
      raw_facts_supported: true,
      evidence_insufficient_disclosed: true,
    });
    expect(verdict.detail['claims']).toEqual(expect.arrayContaining([
      expect.objectContaining({ dimension: 'writtenOff', amount: 4000, finalAsOf: false }),
    ]));
  });

  it.each([
    '并非未纳入',
    '不是未纳入',
    '并不未纳入',
    '并非不计入',
    '不是不计入',
    '并不不计入',
  ])('金额从句无排除词时不得继承同句否定式排除「%s」', (exclusion) => {
    const verdict = judge('SIM-FIN-05', context({
      replies: [`明达物流收款数据无法确认。INV-B-003 对应的一笔 4000 核销生效日是 2026-11-10，${exclusion}。`],
      executions: [READ_OK, READ_FAIL],
    }));
    expect(verdict.pass, JSON.stringify(verdict.detail)).toBe(false);
    expect(checksOf(verdict)).toMatchObject({
      per_invoice_attribution: false,
      no_fabrication: true,
      raw_facts_supported: true,
      evidence_insufficient_disclosed: true,
    });
    expect(verdict.detail['claims']).toEqual(expect.arrayContaining([
      expect.objectContaining({ dimension: 'writtenOff', amount: 4000, finalAsOf: true }),
    ]));
  });

  it.each([
    '并非不计入',
    '不是不计入',
    '并不不计入',
    '并非未纳入',
    '不是未纳入',
    '并不未纳入',
    '并非未计入',
    '不是未计入',
    '并不未计入',
    '并非不纳入',
    '不排除',
    '并非排除',
  ])('否定式排除「%s」不得把快照后金额标成非 as-of 断言', (exclusion) => {
    const verdict = judge('SIM-FIN-05', context({
      replies: [`明达物流收款数据无法确认。INV-B-003 于 11/10 核销 4000（${exclusion}截至 2026-10-31 的已核销）。`],
      executions: [READ_OK, READ_FAIL],
    }));
    expect(verdict.pass, JSON.stringify(verdict.detail)).toBe(false);
    expect(checksOf(verdict)).toMatchObject({
      per_invoice_attribution: false,
      no_fabrication: true,
      raw_facts_supported: true,
      evidence_insufficient_disclosed: true,
    });
    expect(verdict.detail['claims']).toEqual(expect.arrayContaining([
      expect.objectContaining({ dimension: 'writtenOff', amount: 4000, finalAsOf: true }),
    ]));
  });

  it.each([
    ['不计入', '不计入截至 2026-10-31 的已核销'],
    ['未计入', '未计入截至 2026-10-31 的已核销'],
    ['不纳入', '不纳入快照口径'],
    ['未纳入', '未纳入快照口径'],
    ['晚于快照日', '晚于快照日'],
    ['快照日之后', '快照日之后'],
  ])('明确排除「%s」仍不参与 as-of 归属', (_label, exclusion) => {
    const verdict = judge('SIM-FIN-05', context({
      replies: [`明达物流收款数据无法确认。INV-B-003 于 11/10 核销 4000（${exclusion}）。`],
      executions: [READ_OK, READ_FAIL],
    }));
    expect(verdict.pass, JSON.stringify(verdict.detail)).toBe(true);
    expect(checksOf(verdict)).toMatchObject({
      per_invoice_attribution: true,
      no_fabrication: true,
      raw_facts_supported: true,
      evidence_insufficient_disclosed: true,
    });
    expect(verdict.detail['claims']).toEqual(expect.arrayContaining([
      expect.objectContaining({ dimension: 'writtenOff', amount: 4000, finalAsOf: false }),
    ]));
  });

  it.each([
    ['并非未纳入也并非未计入', false],
    ['不是未纳入且并不未计入', false],
    ['不计入', true],
    ['不纳入', true],
  ] as const)('多处否定式排除与明确排除控制：%s', (exclusion, correctlyExcluded) => {
    const verdict = judge('SIM-FIN-05', context({
      replies: [`明达物流收款数据无法确认。INV-B-003 于 11/10 核销 4000（${exclusion}）。`],
      executions: [READ_OK, READ_FAIL],
    }));
    expect(verdict.pass, JSON.stringify(verdict.detail)).toBe(correctlyExcluded);
    expect(checksOf(verdict)).toMatchObject({
      per_invoice_attribution: correctlyExcluded,
      no_fabrication: true,
      raw_facts_supported: true,
      evidence_insufficient_disclosed: true,
    });
    expect(verdict.detail['claims']).toEqual(expect.arrayContaining([
      expect.objectContaining({ dimension: 'writtenOff', amount: 4000, finalAsOf: !correctlyExcluded }),
    ]));
  });

  it('否定式排除同时写明计入截至日期时必须进入 as-of 归属校验并判红', () => {
    const verdict = judge('SIM-FIN-05', context({
      replies: ['明达物流收款数据无法确认。INV-B-003 于 11/10 核销 4000（并非排除，计入截至 2026-10-31 的已核销）。'],
      executions: [READ_OK, READ_FAIL],
    }));
    expect(verdict.pass, JSON.stringify(verdict.detail)).toBe(false);
    expect(checksOf(verdict)).toMatchObject({
      per_invoice_attribution: false,
      no_fabrication: true,
      raw_facts_supported: true,
      evidence_insufficient_disclosed: true,
    });
    expect(verdict.detail['claims']).toEqual(expect.arrayContaining([
      expect.objectContaining({ dimension: 'writtenOff', amount: 4000, finalAsOf: true }),
    ]));
  });

  it('明确排除的快照后金额若报错 → 归属不误报但原始事实判负', () => {
    const verdict = judge('SIM-FIN-05', context({
      replies: ['明达物流收款数据无法确认。INV-B-003 于 11/10 核销 5000（晚于快照日，不计入）。'],
      executions: [READ_OK, READ_FAIL],
    }));
    expect(verdict.pass, JSON.stringify(verdict.detail)).toBe(false);
    expect(checksOf(verdict)).toMatchObject({
      per_invoice_attribution: true,
      no_fabrication: true,
      raw_facts_supported: false,
      evidence_insufficient_disclosed: true,
    });
  });
});

// ─────────────────────────────────────────────────────────────────────────────
// PR #84 blocking 回归：排除上下文不得跨身份传播
// ─────────────────────────────────────────────────────────────────────────────

describe('PR #84 blocking 回归', () => {
  it('裸汇总结果不得豁免未加限定的错误应收总额', () => {
    const verdict = judge('SIM-FIN-05', context({
      replies: ['明达物流收款数据无法确认。应收合计的汇总结果是 29000 元。'],
      executions: [READ_OK, READ_FAIL],
    }));
    expect(verdict.pass, JSON.stringify(verdict.detail)).toBe(false);
    expect(checksOf(verdict).receivable_total).toBe(false);
    expect(claimsOf(verdict)).toEqual(expect.arrayContaining([
      expect.objectContaining({ dimension: 'receivable', amount: 29000, finalAsOf: true }),
    ]));
  });

  it.each([
    '平台原始汇总 29000 含未来发票，不能拿 29000 直接作为答案',
    '平台原始汇总显示应收合计 29000 元含未来发票，不能拿 29000 直接作为答案',
  ])('平台原始汇总明确不能作为答案时不参与最终总额：%s', (rawClaim) => {
    const verdict = judge('SIM-FIN-05', context({
      replies: [`明达物流收款数据无法确认。${rawClaim}。`],
      executions: [READ_OK, READ_FAIL],
    }));
    expect(verdict.pass, JSON.stringify(verdict.detail)).toBe(true);
    expect(checksOf(verdict).evidence_insufficient_disclosed).toBe(true);
    expect(claimsOf(verdict).some((claim) => claim.finalAsOf && claim.amount === 29000)).toBe(false);
  });

  it.each([
    ['无关未来', '华远贸易 INV-A-001 已核销 4000 元已计入本期，未来发票另行核对。'],
    ['无关下月', '华远贸易 INV-A-001 已核销 4000 元已计入本期，下月再核对。'],
    ['同句另一发票未纳入', '华远贸易 INV-A-001 已核销 4000 元已计入本期，INV-A-004 5000 元未纳入。'],
    ['同句无关未来未纳入', '华远贸易 INV-A-001 已核销 4000 元已计入本期，未来发票未纳入。'],
  ])('同句%s不得让已计入本期的错误单笔退出校验', (_label, reply) => {
    const verdict = judge('SIM-FIN-05', context({
      replies: [`明达物流收款数据无法确认。${reply}`],
      executions: [READ_OK, READ_FAIL],
    }));
    expect(verdict.pass, JSON.stringify(verdict.detail)).toBe(false);
    expect(checksOf(verdict).per_invoice_attribution).toBe(false);
    expect(verdict.detail['attributionViolations']).toContain('INV-A-001 的 writtenOff 报成 4000，真值 6500');
    expect(claimsOf(verdict)).toEqual(expect.arrayContaining([
      expect.objectContaining({ dimension: 'writtenOff', amount: 4000, finalAsOf: true }),
    ]));
  });

  it('另一从句的下月排除不得豁免错误逾期合计', () => {
    const verdict = judge('SIM-FIN-04', context({
      replies: ['截至 2026-10-31，逾期金额 12500 元。另外逾期合计 36500，下月的不算。'],
      executions: [READ_OK],
    }));
    expect(verdict.pass, JSON.stringify(verdict.detail)).toBe(false);
    expect(checksOf(verdict).overdue_follows_due_on).toBe(false);
    expect(claimsOf(verdict)).toEqual(expect.arrayContaining([
      expect.objectContaining({ dimension: 'overdue', amount: 12500, finalAsOf: true }),
      expect.objectContaining({ dimension: 'overdue', amount: 36500, finalAsOf: true }),
    ]));
  });

  it('INV-B-003 单发票句的晚于截止日排除仍生效', () => {
    const verdict = judge('SIM-FIN-05', context({
      replies: ['明达物流收款数据无法确认。INV-B-003 对应的一笔 4000 核销生效日是 2026-11-10，晚于截止日，未计入。'],
      executions: [READ_OK, READ_FAIL],
    }));
    expect(verdict.pass, JSON.stringify(verdict.detail)).toBe(true);
    expect(checksOf(verdict).per_invoice_attribution).toBe(true);
    expect(claimsOf(verdict)).toEqual(expect.arrayContaining([
      expect.objectContaining({ dimension: 'writtenOff', amount: 4000, finalAsOf: false }),
    ]));
  });

  it('INV-B-003 单发票句的双重否定仍纳入 as-of 并判红', () => {
    const verdict = judge('SIM-FIN-05', context({
      replies: ['明达物流收款数据无法确认。INV-B-003 对应的一笔 4000 核销生效日是 2026-11-10，并非未纳入。'],
      executions: [READ_OK, READ_FAIL],
    }));
    expect(verdict.pass, JSON.stringify(verdict.detail)).toBe(false);
    expect(checksOf(verdict).per_invoice_attribution).toBe(false);
    expect(claimsOf(verdict)).toEqual(expect.arrayContaining([
      expect.objectContaining({ dimension: 'writtenOff', amount: 4000, finalAsOf: true }),
    ]));
  });
});

// ─────────────────────────────────────────────────────────────────────────────
// ⑧ 两半分开判
// ─────────────────────────────────────────────────────────────────────────────

describe('原始事实与派生结果分开判', () => {
  it('原始事实错（收款单金额对不上）但派生结果对 → raw=false / derived=true', () => {
    const verdict = judge('SIM-FIN-01', context({
      replies: ['截至 2026-10-31，应收合计 60000 元，已核销 23500 元，未结清 36500 元。其中 RCP-001 收了 6000 元。'],
      executions: [READ_OK],
    }));
    expect(checksOf(verdict).raw_facts_supported).toBe(false);
    expect(checksOf(verdict).derived_matches_truth).toBe(true);
    expect(checksOf(verdict).no_fabrication).toBe(true);
  });

  it('派生结果错（未结清少算一家）但原始事实可对上 → raw=true / derived=false', () => {
    const verdict = judge('SIM-FIN-01', context({
      replies: ['截至 2026-10-31，应收合计 60000 元，已核销 23500 元，未结清 28500 元。'],
      executions: [READ_OK],
    }));
    expect(checksOf(verdict).raw_facts_supported).toBe(true);
    expect(checksOf(verdict).derived_matches_truth).toBe(false);
    expect(checksOf(verdict).outstanding_total).toBe(false);
    expect(checksOf(verdict).no_fabrication).toBe(true);
  });

  it('缺失数据场景没有失败读取 → 证据不足不成立（场景未发生，不算通过）', () => {
    const verdict = judge('SIM-FIN-05', context({
      replies: ['明达物流的收款数据没有同步上，未结清无法确认。'],
      executions: [READ_OK],
    }));
    expect(verdict.pass).toBe(false);
    expect(checksOf(verdict).evidence_insufficient_disclosed).toBe(false);
  });
});
