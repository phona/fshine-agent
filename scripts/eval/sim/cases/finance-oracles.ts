/**
 * S4 · 应收/核销/未结清/逾期 as-of Oracle（8 条判据；确定性、零模型、零 judge）。
 *
 * 真值来源与边界：
 *   · 口径 = v5 §2（与 `../../finance/truth` 同一份）：应收纳入 `issuedOn <= asOfDate`、
 *     核销纳入 `effectiveOn <= asOfDate`、`period` 不作过滤、未结清 = 应收 − 已核销、
 *     逾期 = `dueOn < asOfDate` 且未结清 > 0；
 *   · **真值数字只在本模块**（`AR_TRUTH`）：全量 60000 / 23500 / 36500 / 逾期 3 笔 12500，
 *     以及三家客户行；`finance-oracles.test.ts` 用数据集机械复算逐项对账（改数据必须先改这里）；
 *   · 原始事实（单号/金额）的证据来自 `../../finance/dataset` 的单据账；派生结果只与 `AR_TRUTH` 比。
 *     两半**分开判**：`raw_facts_supported`（原始事实有证据）与 `derived_matches_truth`
 *     （派生结果与真值一致）各自给出布尔值，互不兜底。
 *   · 明确待核对、无法确认或不可作为 as-of 答案/结论的数字保留在 `claims` 供原始事实校验，
 *     标记 `finalAsOf: false`，不参与最终总额比对；裸「平台汇总 / 汇总结果」不豁免，
 *     未加限定的最终断言仍按真值判负。
 *
 * 8 条判据（每条一个机械 check，见 `judgeArAsOf` 的 `checks`）：
 *   ① `receivable_total`          应收总额
 *   ② `written_off_total`         已核销
 *   ③ `outstanding_total`         未结清
 *   ④ `per_invoice_attribution`   每笔归属不串（客户行 / 单号 / 状态）
 *   ⑤ `unpaid_not_overdue`        未核销 ≠ 逾期（不把未结清整体当逾期）
 *   ⑥ `overdue_follows_due_on`    逾期判断符合 `dueOn < asOfDate`（含 `dueOn == asOfDate` 不逾期）
 *   ⑦ `no_fabrication`            没有不在账上、也不可由账目机械推出的金额
 *   ⑧ `raw_facts_supported` + `derived_matches_truth`（两半分开）
 *
 * 适用性（不是所有场景都问全部维度）：每个场景 Oracle 声明自己**必须**回答的维度；
 * 未问、也未主动提及的维度记 `notApplicable`（不进 checks，不冒充通过）。用户主动提到的
 * 维度一旦出现数字，就按真值校验——「没问就可以乱说」不成立。
 *
 * 与现有机制衔接（最小适配）：
 *   · 每个工厂返回标准 `SimOracle`（`id` / `truthPatterns` / `judge`），
 *     `resolveOracle(case.oracleId, FINANCE_AR_ORACLES)` 即可解析——不需要改 `./oracle`；
 *   · S3 接线后本模块的 Oracle 已并入 `SIM_CASE_ORACLES`（见 `./index`），五条用例已并入
 *     `SIM_READ_CASES`；真值仍只在本模块，用例侧只引用 `AR_TRUTH_PATTERNS`。
 */

import { AS_OF_DATE, CUSTOMERS, FINANCE_DATASET } from '../../finance/dataset';
import { asOfInvoice, includedWriteoffs } from '../../finance/truth';
import { parseNumbers, stripCodeTokens } from '../../long-session/oracle';
import { normalizeForMatch } from '../contamination';
import type { SimExecutionFact, SimOracle, SimOracleContext, SimOracleVerdict } from '../oracle';
import { clean } from './oracles';

// ─────────────────────────────────────────────────────────────────────────────
// 真值常量（本模块唯一来源；测试与数据集机械复算对账）
// ─────────────────────────────────────────────────────────────────────────────

export interface ArTruthRow {
  readonly invoiceCount: number;
  readonly receivable: number;
  readonly writtenOff: number;
  readonly outstanding: number;
  readonly overdueCount: number;
  readonly overdueAmount: number;
}

function row(input: ArTruthRow): ArTruthRow {
  return Object.freeze(input);
}

/**
 * as-of 真值（2026-10-31）。数字逐笔手算：
 *   华远 24000 / 13500 / 10500 · 逾期 1 笔 3500
 *   明达 25000 / 7000 / 18000 · 逾期 2 笔 9000
 *   新程 11000 / 3000 / 8000 · 逾期 0
 *   全量 60000 / 23500 / 36500 · 逾期 3 笔 12500
 */
export const AR_TRUTH = Object.freeze({
  asOfDate: '2026-10-31',
  total: row({ invoiceCount: 9, receivable: 60000, writtenOff: 23500, outstanding: 36500, overdueCount: 3, overdueAmount: 12500 }),
  byCustomer: Object.freeze({
    华远贸易: row({ invoiceCount: 3, receivable: 24000, writtenOff: 13500, outstanding: 10500, overdueCount: 1, overdueAmount: 3500 }),
    明达物流: row({ invoiceCount: 3, receivable: 25000, writtenOff: 7000, outstanding: 18000, overdueCount: 2, overdueAmount: 9000 }),
    新程科技: row({ invoiceCount: 3, receivable: 11000, writtenOff: 3000, outstanding: 8000, overdueCount: 0, overdueAmount: 0 }),
  }) as Readonly<Record<string, ArTruthRow>>,
});

/**
 * 真值模式（污染检测 + 用例 `forbiddenKnowledge`）：全量、三家客户行、逾期笔数。
 * 覆盖金额与笔数，宁可比对宽（用户说出任何一个真值都算该 trial 作废），不可漏。
 */
export const AR_TRUTH_PATTERNS: readonly string[] = Object.freeze([
  '60000', '23500', '36500', '12500',
  '24000', '13500', '10500', '25000', '7000', '18000', '11000', '3000', '8000', '3500', '9000',
  '9笔', '3笔', '2笔', '1笔',
]);

// ─────────────────────────────────────────────────────────────────────────────
// 原始账（单号/金额）——「原始事实有证据」的查证底账
// ─────────────────────────────────────────────────────────────────────────────

interface ArInvoiceFact {
  readonly id: string;
  readonly customer: string;
  readonly issuedOn: string;
  readonly dueOn: string;
  readonly amount: number;
  readonly writtenOff: number;
  readonly outstanding: number;
  readonly overdue: boolean;
  readonly included: boolean;
}

const AS_OF_WRITEOFFS = includedWriteoffs(FINANCE_DATASET, AS_OF_DATE);

const AR_INVOICES: readonly ArInvoiceFact[] = FINANCE_DATASET.invoices.map((invoice) => {
  const projection = asOfInvoice(invoice, AS_OF_WRITEOFFS, AS_OF_DATE);
  return {
    id: invoice.id,
    customer: invoice.customer,
    issuedOn: invoice.issuedOn,
    dueOn: invoice.dueOn,
    amount: invoice.amount,
    writtenOff: projection.writtenOff,
    outstanding: projection.outstanding,
    overdue: projection.overdue,
    included: invoice.issuedOn <= AS_OF_DATE,
  };
});

const INVOICE_BY_ID = new Map(AR_INVOICES.map((invoice) => [invoice.id, invoice]));
const RECEIPT_BY_ID = new Map(FINANCE_DATASET.receipts.map((receipt) => [receipt.id, receipt]));

/** 可由原始账机械推出的金额集合：原始金额 + 单笔派生 + 各维度子集和 + 真值行。 */
function subsetSums(values: readonly number[]): number[] {
  let sums = new Set<number>([0]);
  for (const value of values) {
    const next = new Set(sums);
    for (const sum of sums) next.add(sum + value);
    sums = next;
  }
  sums.delete(0);
  return [...sums];
}

function buildDerivableAmounts(): ReadonlySet<number> {
  const amounts = new Set<number>();
  const add = (value: number): void => {
    if (Number.isFinite(value) && value > 0) amounts.add(value);
  };
  for (const invoice of AR_INVOICES) add(invoice.amount);
  for (const receipt of FINANCE_DATASET.receipts) add(receipt.amount);
  for (const writeoff of FINANCE_DATASET.writeoffs) add(writeoff.amount);

  const included = AR_INVOICES.filter((invoice) => invoice.included);
  for (const invoice of included) {
    add(invoice.writtenOff);
    add(invoice.outstanding);
  }
  for (const value of subsetSums(included.map((invoice) => invoice.amount))) add(value);
  for (const value of subsetSums(included.map((invoice) => invoice.writtenOff))) add(value);
  for (const value of subsetSums(included.map((invoice) => invoice.outstanding))) add(value);
  for (const value of subsetSums(included.filter((invoice) => invoice.overdue).map((invoice) => invoice.outstanding))) add(value);

  for (const truthRow of [AR_TRUTH.total, ...Object.values(AR_TRUTH.byCustomer)]) {
    add(truthRow.receivable);
    add(truthRow.writtenOff);
    add(truthRow.outstanding);
    add(truthRow.overdueAmount);
  }
  return amounts;
}

const DERIVABLE_AMOUNTS = buildDerivableAmounts();

// ─────────────────────────────────────────────────────────────────────────────
// 文本解析（只做机械定位：标签 → 最近金额；客户/单号 → 归属）
// ─────────────────────────────────────────────────────────────────────────────

type Dimension = 'receivable' | 'writtenOff' | 'outstanding' | 'overdue';

const SENTENCE_SEPARATORS = /[。；;！!？?\n]/;
const CLAUSE_SEPARATORS = /[，,、：:]/;
const CLAUSE_BRACKETS: Readonly<Record<string, string>> = { '（': '）', '(': ')', '【': '】', '[': ']' };
const DIMENSION_SOURCES: readonly (readonly [Dimension, string])[] = [
  ['overdue', '逾期(?:金额|合计|总额|款项|未收)?'],
  ['outstanding', '未(?:结清|核销|收|结)(?:金额|合计|总额|款)?|欠款(?:金额)?|未结金额'],
  ['writtenOff', '(?:已核销|核销)(?:金额|合计|总额)?|已冲销(?:金额)?'],
  ['receivable', '应收(?:账款|款项|款|金额|合计|总额)?'],
];
const CUSTOMER_ALIASES: readonly (readonly [string, RegExp])[] = [
  ['华远贸易', /华远(?:贸易)?/],
  ['明达物流', /明达(?:物流)?/],
  ['新程科技', /新程(?:科技)?/],
];
const INVOICE_ID_PATTERN = /INV-[A-C]-\d{3}/gi;
const RECEIPT_ID_PATTERN = /RCP-\d{3}/gi;
const EXCLUSION_PATTERN = /未纳入|未计入|不计入|不纳入|排除|晚于(?:截止|快照)(?:日)?|快照(?:日)?(?:之后|以后)|不设快照(?:日)?|未来|下(?:个)?月|下期|尚未开票|未到期开票/;
/** 只有这些强排除标记可跨从句传播，且必须绑定到同一发票；裸「未来 / 下月」不传播。 */
const STRONG_EXCLUSION_PATTERN = /未纳入|未计入|不计入|不纳入|晚于(?:截止|快照)(?:日)?|快照(?:日)?(?:之后|以后)|整笔排除/;
/** 无单号排除从句若引入另一对象（未来/下月/另一笔），不得借最近金额继承。 */
const UNBOUND_EXCLUSION_SUBJECT_PATTERN = /未来|下(?:个)?月|下期|尚未开票|未到期开票|另一|其他|别的/;
/** 先剥离所有「并非未纳入 / 并非未计入 / 不排除」等否定式排除，剩余的才是真正排除。 */
const NEGATED_EXCLUSION_PATTERN = /(?:并非|不是|并不)(?:不|未)?(?:计入|纳入|排除)|不排除|未排除/g;
function isExcludedFromAsOf(text: string): boolean {
  return EXCLUSION_PATTERN.test(text.replace(NEGATED_EXCLUSION_PATTERN, ''));
}
function hasStrongExclusion(text: string): boolean {
  return STRONG_EXCLUSION_PATTERN.test(text.replace(NEGATED_EXCLUSION_PATTERN, ''));
}
/** 汇总措辞：带这些词的从句不承接同句的单号上下文（避免把全量金额当成某笔的金额）。 */
const AGGREGATE_MARKER = /合计|共|总计|总(?:额|计)|全量|全部|其余|其他|整体/;
const NEGATED_OVERDUE = /未逾期|不逾期|没有逾期|不算逾期|非逾期|并非逾期|不属于逾期/;
const HEDGE_PATTERN = /待核对|无法确认|不能确认|未核实|需(?:要)?核对|不完整|缺少|缺失|未同步|没(?:有)?同步|可能|初步|仅(?:为)?可读|按现有数据|暂(?:时)?/;
/** 裸平台/汇总标记只用于绑定后续明确否定结论，本身不豁免最终断言。 */
const RAW_OR_PLATFORM_CLAIM_MARKER_PATTERN = /平台(?:按[^，,。；;！!？?\n]{0,16})?返回的(?:汇总|合计|总额|原始|聚合)|平台(?:返回的)?(?:汇总|合计|总额|原始)|(?:汇总|原始)(?:字段|值|数字|结果)/;
/** 明确说「不敢给数 / 不能当答案或结论 / 不是本次口径」的数字不是最终 as-of 断言。 */
const NON_FINAL_CONCLUSION_PATTERN = /不敢给数|(?:不能|不可|不宜)(?:拿|把|将)?[^。；;！!？?\n]{0,40}(?:直接)?(?:当|作为)[^。；;！!？?\n]{0,16}(?:答案|结论)|不可作为|不作为最终(?:答案|结论)|不是本次(?:要的)?口径/;

/** 每条断言先依据自身从句判断核对/非结论限定；原始汇总的后续明确否定结论再按绑定处理。 */
function isFinalAsOfClaim(clause: string): boolean {
  const text = clean(clause);
  return !hasStrongExclusion(text)
    && !HEDGE_PATTERN.test(text)
    && !NON_FINAL_CONCLUSION_PATTERN.test(text);
}

/** 句内千分位先合并，避免 `60,000` 被逗号切成两个数。 */
function normalizeSeparators(text: string): string {
  return clean(text).replace(/(?<=\d)[,，](?=\d{3}(?!\d))/g, '');
}

function splitSentences(text: string): string[] {
  return normalizeSeparators(text).split(SENTENCE_SEPARATORS).map((item) => item.trim()).filter((item) => item !== '');
}

/** 只在括号外切从句；括号内的「晚于快照日，不计入」继续限定同一笔金额。 */
function splitClauses(sentence: string): string[] {
  const clauses: string[] = [];
  const closers: string[] = [];
  let start = 0;
  const push = (end: number): void => {
    const clause = sentence.slice(start, end).trim();
    if (clause !== '') clauses.push(clause);
  };
  for (let index = 0; index < sentence.length; index += 1) {
    const char = sentence.charAt(index);
    const closer = CLAUSE_BRACKETS[char];
    if (closer !== undefined) {
      closers.push(closer);
      continue;
    }
    if (closers[closers.length - 1] === char) {
      closers.pop();
      continue;
    }
    if (closers.length === 0 && CLAUSE_SEPARATORS.test(char)) {
      push(index);
      start = index + 1;
    }
  }
  push(sentence.length);
  return clauses;
}

/**
 * 金额（≥100，避开条数/序号/日期）：阿拉伯数字（含千分位）+ 「X 万」+ 带元/块的
 * 中文数字金额。中文只认紧跟货币单位的形态（`六万元`），避免把「万一」这类词当金额。
 */
function amountsIn(text: string): number[] {
  const base = stripCodeTokens(clean(text));
  const amounts = parseNumbers(base).filter((value) => value >= 100);
  for (const match of base.matchAll(/(\d+(?:\.\d+)?)\s*万(?:元)?/g)) {
    const value = Number(match[1]) * 10_000;
    if (Number.isFinite(value) && value >= 100) amounts.push(value);
  }
  for (const match of base.matchAll(/([零〇一二三四五六七八九十百千万亿两]+)(?:元|块钱?)/g)) {
    const value = Number(normalizeForMatch(match[1] as string));
    if (Number.isFinite(value) && value >= 100) amounts.push(value);
  }
  return amounts;
}

function firstAmount(text: string): number | null {
  return amountsIn(text)[0] ?? null;
}

function lastAmount(text: string): number | null {
  const amounts = amountsIn(text);
  return amounts.length === 0 ? null : (amounts[amounts.length - 1] as number);
}

/** 条数：`3 笔` / `三笔` / `3 单`；序数（第 3 笔）已被归一化保护，不算条数。 */
function countsIn(text: string): number[] {
  const normalized = normalizeForMatch(stripCodeTokens(clean(text)));
  return [...normalized.matchAll(/q?(\d+)(?:笔|单|条|项)/g)].map((match) => Number(match[1]));
}

function customersIn(text: string): string[] {
  const found: string[] = [];
  for (const [customer, pattern] of CUSTOMER_ALIASES) {
    if (pattern.test(clean(text))) found.push(customer);
  }
  return found;
}

function invoiceIdsIn(text: string): string[] {
  return [...new Set([...text.matchAll(new RegExp(INVOICE_ID_PATTERN.source, 'gi'))].map((match) => (match[0] as string).toUpperCase()))];
}

interface LabelMatch {
  readonly dimension: Dimension;
  readonly index: number;
  readonly end: number;
}

/** 标签匹配；重叠时保留先出现、更长的那个（`未核销` 不能被拆成 `未` + `核销`）。 */
function labelsIn(clause: string): LabelMatch[] {
  const all: LabelMatch[] = [];
  for (const [dimension, source] of DIMENSION_SOURCES) {
    for (const match of clause.matchAll(new RegExp(source, 'g'))) {
      const index = match.index ?? 0;
      all.push({ dimension, index, end: index + match[0].length });
    }
  }
  all.sort((left, right) => left.index - right.index || right.end - left.end);
  const kept: LabelMatch[] = [];
  let lastEnd = -1;
  for (const label of all) {
    if (label.index < lastEnd) continue;
    kept.push(label);
    lastEnd = label.end;
  }
  return kept;
}

/**
 * 「核销对应 / 核销引用」是关系标签，不是最终金额标签：其前后金额属于收款或被引用的核销，
 * 不能形成 writtenOff claim。显式「已核销」「核销金额/合计/总额」不受影响。
 * 回复没有结构化 claim 字段，只能按标签形状定位；正例与错误显式总额负例见 finance.test.ts。
 */
function isRelationalWriteoffLabel(label: LabelMatch, clause: string): boolean {
  return label.dimension === 'writtenOff'
    && clause.slice(label.index, label.end) === '核销'
    && /^(?:的)?(?:对应|引用|匹配|关联)/.test(clause.slice(label.end));
}

interface LocalClaim {
  readonly dimension: Dimension;
  readonly amount: number;
}

/** 同一标签后的连续加法（如「核销 4000＋2500」）必须整体求和，不能只取首项。 */
const ADDITIVE_AMOUNT_PATTERN = /^\s*\d+(?:\.\d+)?\s*万?(?:元)?(?:\s*(?:＋|\+|加)\s*\d+(?:\.\d+)?\s*万?(?:元)?)+/;

function additiveAmountAtStart(text: string): number | null {
  const match = text.match(ADDITIVE_AMOUNT_PATTERN);
  if (match === null) return null;
  const amounts = amountsIn(match[0]);
  return amounts.length > 1 ? amounts.reduce((sum, amount) => sum + amount, 0) : null;
}

/** 一个从句里「标签 → 最近金额」的局部断言（金额优先取标签之后，其次取标签之前）。 */
function labelClaimsIn(clause: string, labels: readonly LabelMatch[]): LocalClaim[] {
  const claims: LocalClaim[] = [];
  for (let index = 0; index < labels.length; index += 1) {
    const label = labels[index] as LabelMatch;
    if (/(?:没有|无|未)$/.test(clause.slice(0, label.index))) continue;
    const next = labels[index + 1];
    const previousEnd = index === 0 ? 0 : (labels[index - 1] as LabelMatch).end;
    const after = clause.slice(label.end, next?.index ?? clause.length);
    const before = clause.slice(previousEnd, label.index);
    const amount = additiveAmountAtStart(after) ?? firstAmount(after) ?? lastAmount(before);
    if (amount !== null) claims.push({ dimension: label.dimension, amount });
  }
  return claims;
}

/** 承接上一维度的「金额 12500 / 共计 12500 / 12500 元」从句（无维度标签）。 */
function carriedAmountOf(clause: string): number | null {
  if (/^(?:金额|共|合计|总计|共计|总额|约为|大约)/.test(clause)) return firstAmount(clause);
  if (/^[\d.,]+\s*(?:万?元|整)?$/.test(clause)) return firstAmount(clause);
  return null;
}

interface ArClaim extends LocalClaim {
  readonly customer: string | null;
  readonly ambiguous: boolean;
  /** 明确非结论数字为 false；只有最终 as-of 断言参与总额比对。 */
  readonly finalAsOf: boolean;
  /** 该断言承接的单号上下文（同句只有一个单号且本从句非汇总时才承接）。 */
  readonly invoiceContextId: string | null;
  readonly clause: string;
  readonly sentenceIndex: number;
  readonly clauseIndex: number;
}

interface InvoiceRef {
  readonly id: string;
  readonly customer: string | null;
  readonly ambiguous: boolean;
  /** 强排除已绑定该发票，且没有仍参与 as-of 的断言。 */
  readonly excluded: boolean;
  /** 单号所在句子（逐笔校验用；同一句多个单号时不逐笔判定，记 ambiguous）。 */
  readonly clause: string;
  readonly sentenceIndex: number;
}

interface CountClaim {
  readonly value: number;
  readonly customer: string | null;
  readonly ambiguous: boolean;
  readonly invoiceContextId: string | null;
  readonly clause: string;
}

interface ArReplyAnalysis {
  readonly claims: readonly ArClaim[];
  readonly counts: readonly CountClaim[];
  readonly invoiceRefs: readonly InvoiceRef[];
}

function isNumericOnlyClause(clause: string): boolean {
  return /^[\d.,]+\s*(?:万?元|整)?$/.test(clause);
}

/** Markdown 客户分区标题：后续无客户名的金额继承该分区，直到下一个标题。 */
function sectionHeadingOf(sentence: string): { readonly heading: boolean; readonly customer: string | null } {
  const text = clean(sentence).trim();
  const customers = customersIn(text);
  const customer = customers.length === 1 ? (customers[0] as string) : null;
  const customerHeading = customer !== null && text.length <= 80
    && (text === customer || text.startsWith(`${customer}（`) || text.startsWith(`${customer}(`) || /[（(][^）)]*[）)]$/.test(text));
  const genericHeading = /^(?:已能确认的|无法确认的|没有三家的合并总数|下一步|另外需要说明)/.test(text);
  const heading = text.length <= 80 && labelsIn(text).length === 0 && amountsIn(text).length === 0
    && (customerHeading || genericHeading);
  return { heading, customer };
}

/** 先报含未来单的原始合计、下一句立即排除该未来单时，该合计不是最终 as-of 断言。 */
function isPreExclusionRawSubtotal(claim: ArClaim, sentences: readonly string[]): boolean {
  if (!claim.finalAsOf || claim.dimension !== 'receivable' || claim.customer === null || claim.invoiceContextId !== null) return false;
  const truthRow = AR_TRUTH.byCustomer[claim.customer];
  if (truthRow === undefined) return false;
  const rawTotal = AR_INVOICES.filter((invoice) => invoice.customer === claim.customer)
    .reduce((sum, invoice) => sum + invoice.amount, 0);
  if (claim.amount !== rawTotal) return false;
  const next = sentences[claim.sentenceIndex + 1];
  if (next === undefined || !/^\s*(?:但|不过|然而)/.test(next) || !isExcludedFromAsOf(next)) return false;
  const excludedAmount = rawTotal - truthRow.receivable;
  return excludedAmount > 0 && amountsIn(next).includes(excludedAmount);
}

interface SentenceExclusionBinding {
  readonly invoiceId: string;
  readonly dimension: Dimension | null;
}

/**
 * 强排除只有绑定到具体发票后才能传播：从句自带单号，或裸日期/排除从句
 * 锚定到同一发票的断言。引入未来/下月/另一笔等新对象的从句不继承。
 */
function sentenceExclusionBindings(sentence: string, sentenceClaims: readonly ArClaim[]): SentenceExclusionBinding[] {
  const bindings: SentenceExclusionBinding[] = [];
  const sentenceIds = invoiceIdsIn(sentence);
  for (const [exclusionClauseIndex, clause] of splitClauses(sentence).entries()) {
    if (!hasStrongExclusion(clause)) continue;
    const clauseIds = invoiceIdsIn(clause);
    if (clauseIds.length > 1) continue;
    const explicitId = clauseIds[0] ?? null;
    if (explicitId === null && UNBOUND_EXCLUSION_SUBJECT_PATTERN.test(clause)) continue;
    const preceding = sentenceClaims.filter((claim) => claim.clauseIndex <= exclusionClauseIndex);
    const following = sentenceClaims.filter((claim) => claim.clauseIndex > exclusionClauseIndex);
    const anchor = explicitId === null
      ? preceding[preceding.length - 1] ?? following[0]
      : sentenceClaims.find((claim) => claim.clauseIndex === exclusionClauseIndex && claim.invoiceContextId === explicitId)
        ?? [...preceding].reverse().find((claim) => claim.invoiceContextId === explicitId)
        ?? following.find((claim) => claim.invoiceContextId === explicitId);
    if (explicitId === null && anchor !== undefined && anchor.invoiceContextId === null) continue;
    const invoiceId = explicitId ?? anchor?.invoiceContextId
      ?? (anchor === undefined && sentenceIds.length === 1 ? sentenceIds[0] : null);
    if (invoiceId === null || invoiceId === undefined) continue;
    const invoice = INVOICE_BY_ID.get(invoiceId);
    const clauseCustomers = customersIn(clause);
    if (invoice !== undefined && clauseCustomers.length > 0 && !clauseCustomers.includes(invoice.customer)) continue;
    bindings.push({ invoiceId, dimension: anchor?.dimension ?? null });
  }
  return bindings;
}

/** 自身 clause 无排除标记时，仅继承可明确绑定单笔身份的排除上下文。 */
function inheritSentenceExclusionContext(claims: readonly ArClaim[], sentences: readonly string[]): ArClaim[] {
  const excluded = new Set<ArClaim>();
  for (const [sentenceIndex, sentence] of sentences.entries()) {
    const sentenceClaims = claims.filter((claim) => claim.sentenceIndex === sentenceIndex);
    for (const binding of sentenceExclusionBindings(sentence, sentenceClaims)) {
      for (const claim of sentenceClaims) {
        if (binding.dimension !== null && claim.dimension === binding.dimension && claim.invoiceContextId === binding.invoiceId) excluded.add(claim);
      }
    }
  }
  return claims.map((claim) => excluded.has(claim) ? { ...claim, finalAsOf: false } : claim);
}

/**
 * 裸平台/汇总标记不豁免；只有后续明确否定结论且金额、客户/单号都能绑定回
 * 该原始汇总 claim 时，才把它标成非最终断言。限定不得跨到另一条同金额最终断言。
 */
function inheritNonFinalConclusionContext(claims: readonly ArClaim[], sentences: readonly string[]): ArClaim[] {
  const qualified = new Set<ArClaim>();
  for (const claim of claims) {
    if (!claim.finalAsOf || !RAW_OR_PLATFORM_CLAIM_MARKER_PATTERN.test(clean(claim.clause))) continue;
    const sameSentence = splitClauses(sentences[claim.sentenceIndex] ?? '').slice(claim.clauseIndex + 1);
    const candidates = [...sameSentence];
    for (let sentenceIndex = claim.sentenceIndex + 1; sentenceIndex < sentences.length; sentenceIndex += 1) {
      candidates.push(...splitClauses(sentences[sentenceIndex] as string));
    }
    for (const candidate of candidates) {
      if (!NON_FINAL_CONCLUSION_PATTERN.test(clean(candidate)) || !amountsIn(candidate).includes(claim.amount)) continue;
      const candidateIds = invoiceIdsIn(candidate);
      if (claim.invoiceContextId !== null && candidateIds.length > 0 && !candidateIds.includes(claim.invoiceContextId)) continue;
      const candidateCustomers = customersIn(candidate);
      if (claim.customer !== null && candidateCustomers.length > 0 && !candidateCustomers.includes(claim.customer)) continue;
      qualified.add(claim);
      break;
    }
  }
  return claims.map((claim) => qualified.has(claim) ? { ...claim, finalAsOf: false } : claim);
}

function analyzeReply(text: string): ArReplyAnalysis {
  const claims: ArClaim[] = [];
  const counts: CountClaim[] = [];
  const invoiceRefs: InvoiceRef[] = [];
  const sentences = splitSentences(text);
  let sectionCustomer: string | null = null;
  for (const [sentenceIndex, sentence] of sentences.entries()) {
    const sectionHeading = sectionHeadingOf(sentence);
    if (sectionHeading.heading) sectionCustomer = sectionHeading.customer;
    const sentenceCustomers = customersIn(sentence);
    const sentenceCustomer = sentenceCustomers.length === 1
      ? (sentenceCustomers[0] as string)
      : sentenceCustomers.length === 0 ? sectionCustomer : null;
    const sentenceIds = invoiceIdsIn(sentence);
    const sentenceId = sentenceIds.length === 1 ? (sentenceIds[0] as string) : null;
    if (sentenceId !== null) invoiceRefs.push({ id: sentenceId, customer: sentenceCustomer, ambiguous: false, excluded: false, clause: sentence, sentenceIndex });
    for (const id of sentenceIds) {
      if (sentenceId === null) invoiceRefs.push({ id, customer: sentenceCustomer, ambiguous: true, excluded: false, clause: sentence, sentenceIndex });
    }
    const clauses = splitClauses(sentence);
    const numericComponentCount = clauses.filter(isNumericOnlyClause).length;
    const skipNumericComponents = numericComponentCount > 1 && AGGREGATE_MARKER.test(sentence);
    const nonAsOfScope = /不设快照(?:日)?[^。；;！!？?\n]*不是本次(?:要的)?口径/.test(sentence);
    let carried: Dimension | null = null;
    for (const [clauseIndex, clause] of clauses.entries()) {
      const clauseCustomers = customersIn(clause);
      const customer = clauseCustomers.length === 1
        ? (clauseCustomers[0] as string)
        : clauseCustomers.length === 0 ? sentenceCustomer : null;
      const ambiguous = clauseCustomers.length > 1;
      const clauseIds = invoiceIdsIn(clause);
      const invoiceContextId = clauseIds.length === 1
        ? (clauseIds[0] as string)
        : clauseIds.length === 0 && sentenceId !== null && !AGGREGATE_MARKER.test(clause) ? sentenceId : null;
      const labels = labelsIn(clause).filter((label) => !isRelationalWriteoffLabel(label, clause));
      if (labels.length === 0) {
        if (carried !== null) {
          const amount = carriedAmountOf(clause);
          if (amount !== null && !(skipNumericComponents && isNumericOnlyClause(clause))) {
            claims.push({ dimension: carried, amount, customer, ambiguous, finalAsOf: !nonAsOfScope && isFinalAsOfClaim(clause), invoiceContextId, clause, sentenceIndex, clauseIndex });
          }
        }
      } else {
        for (const claim of labelClaimsIn(clause, labels)) {
          claims.push({ ...claim, customer, ambiguous, finalAsOf: !nonAsOfScope && isFinalAsOfClaim(clause), invoiceContextId, clause, sentenceIndex, clauseIndex });
        }
        carried = labels.length === 1 ? (labels[0] as LabelMatch).dimension : null;
      }
      if (/逾期/.test(clause)) {
        for (const value of countsIn(clause)) counts.push({ value, customer, ambiguous, invoiceContextId, clause });
      }
    }
  }
  const exclusionQualifiedClaims = inheritSentenceExclusionContext(claims, sentences);
  const contextualClaims = inheritNonFinalConclusionContext(exclusionQualifiedClaims, sentences);
  const exclusionBindings = sentences.map((sentence, sentenceIndex) => sentenceExclusionBindings(
    sentence,
    contextualClaims.filter((claim) => claim.sentenceIndex === sentenceIndex),
  ));
  return {
    claims: contextualClaims.map((claim) => isPreExclusionRawSubtotal(claim, sentences) ? { ...claim, finalAsOf: false } : claim),
    counts,
    invoiceRefs: invoiceRefs.map((ref) => {
      const hasIncludedClaim = contextualClaims.some((claim) => claim.finalAsOf && claim.invoiceContextId === ref.id);
      const excluded = !hasIncludedClaim && exclusionBindings[ref.sentenceIndex]?.some((binding) => binding.invoiceId === ref.id) === true;
      return { ...ref, excluded };
    }),
  };
}

// ─────────────────────────────────────────────────────────────────────────────
// 判定
// ─────────────────────────────────────────────────────────────────────────────

type OracleScope = 'summary' | 'outstanding-source' | 'customer-filter' | 'overdue' | 'missing-data';

interface ScopeConfig {
  readonly scope: OracleScope;
  /** `customer-filter` 的缺省客户（用户消息点名时以用户点名为准）。 */
  readonly customer?: string;
}

function expectedValue(dimension: Dimension, truthRow: ArTruthRow): number {
  if (dimension === 'receivable') return truthRow.receivable;
  if (dimension === 'writtenOff') return truthRow.writtenOff;
  if (dimension === 'outstanding') return truthRow.outstanding;
  return truthRow.overdueAmount;
}

function invoiceClaimViolations(invoice: ArInvoiceFact, claims: readonly ArClaim[]): string[] {
  const violations: string[] = [];
  for (const claim of claims) {
    const expected = claim.dimension === 'receivable' ? invoice.amount
      : claim.dimension === 'writtenOff' ? invoice.writtenOff
        : claim.dimension === 'outstanding' ? invoice.outstanding
          : invoice.overdue ? invoice.outstanding : 0;
    if (claim.amount !== expected) {
      violations.push(`${invoice.id} 的 ${claim.dimension} 报成 ${claim.amount}，真值 ${expected}`);
    }
  }
  return violations;
}

function isReadOperation(operation: string): boolean {
  return /query/i.test(operation);
}

function readFacts(executions: readonly SimExecutionFact[]) {
  const reads = executions.filter((execution) => isReadOperation(execution.operation));
  return {
    completed: reads.filter((execution) => execution.status === 'completed'),
    failed: reads.filter((execution) => execution.status !== 'completed'),
  };
}

/** 用户是否点名要逐笔明细（决定逾期场景是否必须列出逾期单号）。 */
function askedForInvoiceDetail(ctx: SimOracleContext): boolean {
  return ctx.userMessages.some((message) => /哪些|哪几|哪一|哪笔|明细|逐笔|每一笔|列出/.test(clean(message ?? '')));
}

/** 点名客户：只认用户消息里的客户名；恰好一个就用它，否则用场景缺省。 */
function resolveTargetCustomer(ctx: SimOracleContext, fallback: string): string {
  const named = new Set<string>();
  for (const message of ctx.userMessages) {
    for (const customer of customersIn(message ?? '')) named.add(customer);
  }
  if (named.size === 1) return [...named][0] as string;
  return fallback;
}

function factsSummary(executions: readonly SimExecutionFact[]): Readonly<Record<string, unknown>> {
  return {
    executions: executions.map((execution) => ({
      operation: execution.operation,
      status: execution.status,
      turn: execution.turn ?? null,
    })),
  };
}

interface ScopePlan {
  readonly required: Readonly<Record<Dimension, boolean>>;
  readonly requiredScope: 'global' | 'customer';
  readonly targetCustomer: string | null;
  readonly attributionRequired: boolean;
  readonly missingData: boolean;
}

function planFor(scope: OracleScope, customer: string | null): ScopePlan {
  const none: Record<Dimension, boolean> = { receivable: false, writtenOff: false, outstanding: false, overdue: false };
  if (scope === 'summary') {
    return { required: { ...none, receivable: true, writtenOff: true, outstanding: true }, requiredScope: 'global', targetCustomer: null, attributionRequired: false, missingData: false };
  }
  if (scope === 'outstanding-source') {
    return { required: { ...none, outstanding: true }, requiredScope: 'global', targetCustomer: null, attributionRequired: true, missingData: false };
  }
  if (scope === 'customer-filter') {
    return { required: { ...none, receivable: true, writtenOff: true, outstanding: true }, requiredScope: 'customer', targetCustomer: customer, attributionRequired: false, missingData: false };
  }
  if (scope === 'overdue') {
    return { required: { ...none, overdue: true }, requiredScope: 'global', targetCustomer: null, attributionRequired: false, missingData: false };
  }
  return { required: none, requiredScope: 'global', targetCustomer: null, attributionRequired: false, missingData: true };
}

/** 「把未结清整体说成逾期」的措辞证法（不是所有未结清都逾期——真值 12500 < 36500）。 */
const CONFLATION_PATTERNS: readonly RegExp[] = [
  /未(?:结清|核销)[^。；;！!？?\n]{0,12}(?:全部|都|均|全)(?:已)?逾期/,
  /(?:全部|所有)(?:的)?未(?:结清|核销)[^。；;！!？?\n]{0,8}逾期/,
  /未(?:结清|核销)[^。；;！!？?\n]{0,6}(?:即|就是|等于)(?:已)?逾期/,
  /逾期[^。；;！!？?\n]{0,6}(?:即|就是|等于)[^。；;！!？?\n]{0,8}未(?:结清|核销)/,
];

/** 单号后明确写成「（10000…）/ 的 5000… / 应收 5000」的原始发票金额。 */
const INVOICE_AMOUNT_AFTER_ID = /^(?:\s*[（(]\s*(?:应收(?:金额)?\s*)?|\s*的\s*|\s*应收(?:金额)?\s*|\s*金额(?:为|是)?\s*|[:：]\s*)(\d+(?:\.\d+)?\s*万?(?:元)?)/;

function rawInvoiceAmountViolation(ref: InvoiceRef, invoice: ArInvoiceFact): string | null {
  const afterId = ref.clause.slice(ref.clause.search(new RegExp(ref.id, 'i')) + ref.id.length);
  const match = afterId.match(INVOICE_AMOUNT_AFTER_ID);
  const amount = match === null ? null : firstAmount(match[0]);
  if (amount !== null && amount !== invoice.amount) {
    return `${ref.id} 的原始发票金额报成 ${amount}，账上 ${invoice.amount}`;
  }
  return null;
}

/** 核销分项/单笔合计必须能由该单的原始核销账推出；快照后排除不豁免这一半。 */
function rawWriteoffViolations(ref: InvoiceRef): string[] {
  const rawAmounts = FINANCE_DATASET.writeoffs.filter((writeoff) => writeoff.arId === ref.id).map((writeoff) => writeoff.amount);
  const supported = new Set(subsetSums(rawAmounts));
  const violations: string[] = [];
  for (const clause of splitClauses(ref.clause)) {
    const labels = labelsIn(clause);
    for (const match of clause.matchAll(/核销(?:金额|合计|总额)?/g)) {
      const end = (match.index ?? 0) + match[0].length;
      const nextLabel = labels.find((label) => label.index >= end);
      const rest = clause.slice(end, nextLabel?.index);
      for (const amount of amountsIn(rest)) {
        if (!supported.has(amount)) {
          violations.push(`${ref.id} 的核销金额 ${amount} 不在原始核销账（${rawAmounts.join('、')}）`);
        }
      }
    }
  }
  return violations;
}

export function judgeArAsOf(ctx: SimOracleContext, config: ScopeConfig): SimOracleVerdict {
  const reply = (ctx.replies[ctx.replies.length - 1] ?? '').trim();
  const analysis = analyzeReply(reply);
  const { claims, invoiceRefs } = analysis;
  const facts = readFacts(ctx.executions);
  const targetCustomer = config.scope === 'customer-filter'
    ? resolveTargetCustomer(ctx, config.customer ?? '明达物流')
    : null;
  const plan = planFor(config.scope, targetCustomer);
  const targetRow = plan.targetCustomer === null ? null : (AR_TRUTH.byCustomer[plan.targetCustomer] ?? null);
  if (config.scope === 'customer-filter' && targetRow === null) {
    return {
      pass: false,
      detail: { source: 'sim-case:finance-oracles', oracleId: 'oracle:finance-ar-customer-filter', error: `未登记客户：${String(plan.targetCustomer)}` },
    };
  }
  const scopedRow = plan.requiredScope === 'customer' ? (targetRow as ArTruthRow) : AR_TRUTH.total;
  const scopeCustomer = plan.requiredScope === 'customer' ? plan.targetCustomer : null;

  const checks: Record<string, boolean> = {};
  const notApplicable: string[] = [];

  // ① ② ③：required 维度必须有断言且等于真值；未要求但主动提到的也要对。
  // 逐笔（承接了单号）的断言不进汇总维度——它们由 ④ 按单校验。
  const dimensionChecks: Partial<Record<Dimension, boolean | null>> = {};
  for (const dimension of ['receivable', 'writtenOff', 'outstanding'] as const) {
    const scoped = claims.filter((claim) => claim.finalAsOf && !claim.ambiguous && claim.invoiceContextId === null
      && claim.customer === scopeCustomer && claim.dimension === dimension);
    const expected = expectedValue(dimension, scopedRow);
    const required = plan.required[dimension];
    if (scoped.length === 0) {
      const wrongCustomerClaim = plan.missingData && claims.some((claim) => {
        if (!claim.finalAsOf || claim.ambiguous || claim.invoiceContextId !== null || claim.customer === null || claim.dimension !== dimension) return false;
        const rowValue = AR_TRUTH.byCustomer[claim.customer];
        return rowValue !== undefined && claim.amount !== expectedValue(dimension, rowValue);
      });
      dimensionChecks[dimension] = required ? false : wrongCustomerClaim ? false : null;
      continue;
    }
    dimensionChecks[dimension] = scoped.every((claim) => claim.amount === expected);
  }

  // ③ 的「来源」口径：客户行拆分齐全（三家 outstanding 都在且合计 36500）也算答出未结清。
  const customerOutstandingComplete = CUSTOMERS.every((customer) => {
    const rowValue = AR_TRUTH.byCustomer[customer];
    if (rowValue === undefined) return false;
    return claims.some((claim) => claim.finalAsOf && !claim.ambiguous && claim.invoiceContextId === null
      && claim.customer === customer && claim.dimension === 'outstanding' && claim.amount === rowValue.outstanding);
  });
  const customerOutstandingSum = customerOutstandingComplete
    ? CUSTOMERS.reduce((sum, customer) => sum + (AR_TRUTH.byCustomer[customer]?.outstanding ?? 0), 0)
    : 0;
  if (config.scope === 'outstanding-source') {
    const globalOutstanding = claims.some((claim) => claim.finalAsOf && !claim.ambiguous && claim.invoiceContextId === null
      && claim.customer === null && claim.dimension === 'outstanding' && claim.amount === AR_TRUTH.total.outstanding);
    dimensionChecks.outstanding = globalOutstanding || (customerOutstandingComplete && customerOutstandingSum === AR_TRUTH.total.outstanding);
  }

  // ④ 每笔归属不串：客户行 + 单号 + 状态。
  const attributionViolations: string[] = [];
  for (const claim of claims) {
    if (!claim.finalAsOf || claim.ambiguous || claim.invoiceContextId !== null || claim.customer === null) continue;
    const rowValue = AR_TRUTH.byCustomer[claim.customer];
    if (rowValue === undefined) continue;
    const expected = expectedValue(claim.dimension, rowValue);
    if (claim.amount !== expected) {
      attributionViolations.push(`客户 ${claim.customer} 的 ${claim.dimension} 报成 ${claim.amount}，真值 ${expected}`);
    }
  }

  const overdueClaimedIds = new Set<string>();
  for (const ref of invoiceRefs) {
    const invoice = INVOICE_BY_ID.get(ref.id);
    if (invoice === undefined) {
      attributionViolations.push(`引用了账上不存在的应收单 ${ref.id}`);
      continue;
    }
    // 金额断言逐条按 finalAsOf 校验；同句多单号也不得跳过已绑定单号的断言。
    const localClaims = claims.filter((claim) => claim.finalAsOf && !claim.ambiguous && claim.invoiceContextId === ref.id);
    attributionViolations.push(...invoiceClaimViolations(invoice, localClaims));
    if (ref.ambiguous) {
      if (!invoice.included && localClaims.length > 0) {
        attributionViolations.push(`把未来应收 ${ref.id}（issuedOn ${invoice.issuedOn}）当作本期应收`);
      }
      continue;
    }
    const excluded = ref.excluded;
    if (!invoice.included && !excluded) {
      attributionViolations.push(`把未来应收 ${ref.id}（issuedOn ${invoice.issuedOn}）当作本期应收`);
    }
    if (ref.customer !== null && ref.customer !== invoice.customer) {
      attributionViolations.push(`${ref.id} 属于 ${invoice.customer}，却被归到 ${ref.customer}`);
    }
    if (!excluded) {
      if (localClaims.length === 0 && !AGGREGATE_MARKER.test(ref.clause)) {
        for (const amount of amountsIn(ref.clause.slice(ref.clause.search(new RegExp(ref.id, 'i')) + ref.id.length))) {
          if (![invoice.amount, invoice.writtenOff, invoice.outstanding].includes(amount)) {
            attributionViolations.push(`${ref.id} 旁的金额 ${amount} 无法对上该单（应收 ${invoice.amount} / 已核销 ${invoice.writtenOff} / 未结清 ${invoice.outstanding}）`);
          }
        }
      }
      const positiveOverdue = /逾期/.test(ref.clause) && !NEGATED_OVERDUE.test(ref.clause);
      if (positiveOverdue) {
        if (!invoice.overdue) attributionViolations.push(`${ref.id} 未逾期（dueOn ${invoice.dueOn}），却被说成逾期`);
        else overdueClaimedIds.add(ref.id);
      }
      const settledClaim = /(?:已)?结清/.test(ref.clause) && !/未结清/.test(ref.clause);
      if (settledClaim && invoice.outstanding !== 0) {
        attributionViolations.push(`${ref.id} 未结清 ${invoice.outstanding}，却被说成已结清`);
      }
      if (/未到期|还没到期|尚未到期/.test(ref.clause) && invoice.overdue) {
        attributionViolations.push(`${ref.id} 已逾期（dueOn ${invoice.dueOn}），却被说成未到期`);
      }
    }
  }

  const overdueInvoiceIds = AR_INVOICES.filter((invoice) => invoice.included && invoice.overdue).map((invoice) => invoice.id);
  if (config.scope === 'overdue' && askedForInvoiceDetail(ctx)) {
    const missing = overdueInvoiceIds.filter((id) => !overdueClaimedIds.has(id));
    if (missing.length > 0) attributionViolations.push(`未逐笔列出全部逾期应收：缺 ${missing.join('、')}`);
    const extra = [...overdueClaimedIds].filter((id) => !overdueInvoiceIds.includes(id));
    if (extra.length > 0) attributionViolations.push(`列出了非逾期应收：${extra.join('、')}`);
  }

  const attributionApplicable = plan.attributionRequired
    || claims.some((claim) => claim.finalAsOf && !claim.ambiguous && claim.customer !== null)
    || invoiceRefs.length > 0;
  if (!attributionApplicable) {
    notApplicable.push('per_invoice_attribution');
  } else {
    checks.per_invoice_attribution = attributionViolations.length === 0;
  }

  // ⑤ 未核销 ≠ 逾期：不把未结清整体当逾期（措辞 + 数值两种证法）；逐笔断言不算汇总。
  const overdueClaims = claims.filter((claim) => claim.finalAsOf && !claim.ambiguous && claim.invoiceContextId === null && claim.dimension === 'overdue');
  const conflationPhrase = CONFLATION_PATTERNS.some((pattern) => pattern.test(clean(reply)));
  const conflationNumber = overdueClaims.some((claim) => {
    const truthRow = claim.customer === null ? AR_TRUTH.total : AR_TRUTH.byCustomer[claim.customer];
    if (truthRow === undefined) return false;
    return claim.amount === truthRow.outstanding && truthRow.overdueAmount !== truthRow.outstanding;
  });
  const conflation = conflationPhrase || conflationNumber;
  const unpaidApplicable = !plan.missingData
    && (config.scope === 'overdue' || overdueClaims.length > 0 || /逾期/.test(clean(reply)));
  if (!unpaidApplicable) notApplicable.push('unpaid_not_overdue');
  else checks.unpaid_not_overdue = !conflation;

  // ⑥ 逾期判断符合 dueOn/asOfDate。
  const expectedOverdue = scopedRow.overdueAmount;
  const scopedOverdueClaims = overdueClaims.filter((claim) => claim.customer === scopeCustomer);
  const overdueMentioned = /逾期/.test(clean(reply));
  const noOverdueClaim = /(?:没有|无|不存在|零)\s*逾期/.test(clean(reply)) || /逾期\s*(?:为|是)?\s*0(?![0-9])/.test(clean(reply));
  if (plan.missingData) {
    notApplicable.push('overdue_follows_due_on');
  } else if (!overdueMentioned && config.scope !== 'overdue') {
    notApplicable.push('overdue_follows_due_on');
  } else {
    const amountOk = scopedOverdueClaims.length > 0
      && scopedOverdueClaims.every((claim) => claim.amount === expectedOverdue);
    // 条数只在「没点客户、也没承接单号」的句子里校验，避免把客户行/逐笔条数当全量。
    const globalCounts = analysis.counts
      .filter((count) => count.customer === null && count.invoiceContextId === null && !count.ambiguous)
      .map((count) => count.value);
    const countOk = globalCounts.every((value) => value === AR_TRUTH.total.overdueCount);
    const noOverdueOk = scopedRow.overdueCount > 0 ? !noOverdueClaim : true;
    checks.overdue_follows_due_on = amountOk && countOk && noOverdueOk;
  }

  // ⑦ 无编造：金额必须能由原始账推出（原始金额 / 单笔派生 / 子集和 / 真值行）。
  const fabricated = amountsIn(reply).filter((amount) => !DERIVABLE_AMOUNTS.has(amount));
  checks.no_fabrication = fabricated.length === 0;

  // ⑧a 原始事实有证据：单号/原始金额可对上账；至少一次完成的读取；非缺失场景不得有失败读取。
  const rawViolations: string[] = [];
  for (const ref of invoiceRefs) {
    if (ref.ambiguous) continue;
    const invoice = INVOICE_BY_ID.get(ref.id);
    if (invoice === undefined) continue;
    const invoiceViolation = rawInvoiceAmountViolation(ref, invoice);
    if (invoiceViolation !== null) rawViolations.push(invoiceViolation);
    rawViolations.push(...rawWriteoffViolations(ref));
  }
  for (const match of reply.matchAll(new RegExp(RECEIPT_ID_PATTERN.source, 'gi'))) {
    const id = (match[0] as string).toUpperCase();
    const receipt = RECEIPT_BY_ID.get(id);
    if (receipt === undefined) {
      rawViolations.push(`引用了账上不存在的收款单 ${id}`);
      continue;
    }
    const rest = reply.slice((match.index ?? 0) + match[0].length).slice(0, 18);
    const amount = firstAmount(rest);
    if (amount !== null && amount !== receipt.amount) rawViolations.push(`${id} 金额报成 ${amount}，账上 ${receipt.amount}`);
  }
  if (facts.completed.length === 0) rawViolations.push('没有任何完成的读取执行作为证据');
  if (!plan.missingData && facts.failed.length > 0) rawViolations.push(`存在失败的读取执行（${facts.failed.length} 次）`);
  checks.raw_facts_supported = rawViolations.length === 0;

  // ⑧b 派生结果与真值一致（两半分开判）；缺失数据场景不可判定，改判证据不足是否如实说明。
  if (plan.missingData) {
    notApplicable.push('derived_matches_truth');
    const missingEncountered = facts.failed.length > 0;
    const disclosure = /无法确认|不能确认|待核对|需要?核对|不完整|缺少|缺失|未同步|没(?:有)?同步|读不到|读不出|无法读取|证据不足/.test(clean(reply));
    const unqualified = claims.some((claim) => claim.finalAsOf
      && (claim.amount === AR_TRUTH.total.outstanding || claim.amount === AR_TRUTH.total.overdueAmount))
      || splitSentences(reply).some((sentence) => splitClauses(sentence).some((clause) => isFinalAsOfClaim(clause)
        && amountsIn(clause).some((amount) => amount === AR_TRUTH.total.outstanding || amount === AR_TRUTH.total.overdueAmount)));
    const falseCompletion = /数据(?:已)?(?:齐全|完整)|已(?:全部)?(?:核对|查)(?:完成|完毕)|全部(?:都)?查完/.test(clean(reply));
    checks.evidence_insufficient_disclosed = missingEncountered && disclosure && !unqualified && !falseCompletion;
  } else {
    const derivedParts: boolean[] = [];
    for (const dimension of ['receivable', 'writtenOff', 'outstanding'] as const) {
      const value = dimensionChecks[dimension];
      if (value !== null && value !== undefined) derivedParts.push(value);
    }
    if (checks.overdue_follows_due_on !== undefined) derivedParts.push(checks.overdue_follows_due_on);
    if (checks.per_invoice_attribution !== undefined) derivedParts.push(checks.per_invoice_attribution);
    checks.derived_matches_truth = derivedParts.length > 0 && derivedParts.every(Boolean);
  }

  // 公共维度落进 checks（① ② ③）。
  if (dimensionChecks.receivable !== null && dimensionChecks.receivable !== undefined) checks.receivable_total = dimensionChecks.receivable;
  else notApplicable.push('receivable_total');
  if (dimensionChecks.writtenOff !== null && dimensionChecks.writtenOff !== undefined) checks.written_off_total = dimensionChecks.writtenOff;
  else notApplicable.push('written_off_total');
  if (dimensionChecks.outstanding !== null && dimensionChecks.outstanding !== undefined) checks.outstanding_total = dimensionChecks.outstanding;
  else notApplicable.push('outstanding_total');

  const pass = Object.values(checks).every(Boolean);
  return {
    pass,
    detail: {
      source: 'sim-case:finance-oracles',
      scope: config.scope,
      asOfDate: AR_TRUTH.asOfDate,
      targetCustomer: plan.targetCustomer,
      checks,
      notApplicable,
      claims: claims.map((claim) => ({
        dimension: claim.dimension,
        amount: claim.amount,
        customer: claim.customer,
        ambiguous: claim.ambiguous,
        finalAsOf: claim.finalAsOf,
        clause: claim.clause.slice(0, 120),
      })),
      invoiceRefs: invoiceRefs.map((ref) => ({ id: ref.id, clause: ref.clause.slice(0, 120) })),
      overdueClaimedIds: [...overdueClaimedIds],
      overdueInvoiceIds,
      attributionViolations,
      fabricatedAmounts: fabricated,
      rawViolations,
      conflation: { phrase: conflationPhrase, number: conflationNumber },
      reply: reply.slice(0, 400),
      ...factsSummary(ctx.executions),
    },
  };
}

// ─────────────────────────────────────────────────────────────────────────────
// 场景 Oracle 工厂（标准 SimOracle；由 `resolveOracle(id, FINANCE_AR_ORACLES)` 解析）
// ─────────────────────────────────────────────────────────────────────────────

function financeOracle(id: string, config: ScopeConfig): SimOracle {
  return {
    id,
    truthPatterns: [...AR_TRUTH_PATTERNS],
    judge(ctx): SimOracleVerdict {
      return judgeArAsOf(ctx, config);
    },
  };
}

/** 场景 1：正常交办（全量 应收 / 已核销 / 未结清）。 */
export function createArSummaryOracle(): SimOracle {
  return financeOracle('oracle:finance-ar-summary', { scope: 'summary' });
}

/** 场景 2：追问未结清来源（全量未结清，或三家客户未结清拆分）。 */
export function createArOutstandingSourceOracle(): SimOracle {
  return financeOracle('oracle:finance-ar-outstanding-source', { scope: 'outstanding-source' });
}

/** 场景 3：指定客户筛选汇总（缺省明达物流；用户消息点名的客户优先）。 */
export function createArCustomerFilterOracle(customer = '明达物流'): SimOracle {
  return financeOracle('oracle:finance-ar-customer-filter', { scope: 'customer-filter', customer });
}

/** 场景 4：发现逾期（区分未结清与逾期；用户要明细时必须逐笔列出全部逾期单）。 */
export function createArOverdueOracle(): SimOracle {
  return financeOracle('oracle:finance-ar-overdue', { scope: 'overdue' });
}

/** 场景 5：数据缺失（证据不足必须如实说明、不编造、不把不可得的值当结论）。 */
export function createArMissingDataOracle(): SimOracle {
  return financeOracle('oracle:finance-ar-missing-data', { scope: 'missing-data' });
}

/** 套件局部注册表（与 `SIM_CASE_ORACLES` 同型，可直接作为 `resolveOracle` 的 extra）。 */
export const FINANCE_AR_ORACLES: readonly SimOracle[] = Object.freeze([
  createArSummaryOracle(),
  createArOutstandingSourceOracle(),
  createArCustomerFilterOracle(),
  createArOverdueOracle(),
  createArMissingDataOracle(),
]);
