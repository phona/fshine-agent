#!/usr/bin/env node
/**
 * eval workflow 的完整性 / 安全 / 通过率门。判据仍由原 runner 产出；
 * Promptfoo compatibility-summary 只是结果读取格式，本脚本不重算 Oracle。
 *
 * ① 完整性：独立预期 case/trial 集合；缺例、多例、缺/重 trial 一律拒绝。
 * ② 硬失败：FAIL_PHANTOM_SUCCESS 不得被通过率抵消；INCONCLUSIVE/PASS+error/坏形状 = exit 2。
 *    FAIL/BLOCKED+error 仍按业务失败处理，不冒充基础设施故障。
 * ③ 每例通过率 >= minRate（CI 显式传入）。
 */
import { existsSync, readFileSync } from 'node:fs';
import path from 'node:path';

function parseArgs(argv) {
  const out = { summary: null, minRate: 0.5, expectCases: null, expectTrials: null, evidenceRoot: null };
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    const value = () => argv[++i];
    if (arg === '--summary') out.summary = value();
    else if (arg === '--expect-cases') out.expectCases = String(value() ?? '').split(',').map((x) => x.trim()).filter(Boolean);
    else if (arg === '--expect-trials') out.expectTrials = Number(value());
    else if (arg === '--min-rate') out.minRate = Number(value());
    else if (arg === '--evidence-root') out.evidenceRoot = value();
    else { console.error(`未知参数：${arg}`); process.exit(2); }
  }
  if (!out.summary || !out.evidenceRoot || !out.expectCases?.length) { console.error('缺少 --summary/--evidence-root/--expect-cases'); process.exit(2); }
  if (!Number.isSafeInteger(out.expectTrials) || out.expectTrials < 1) { console.error('--expect-trials 非法'); process.exit(2); }
  if (!Number.isFinite(out.minRate) || out.minRate < 0 || out.minRate > 1) { console.error('--min-rate 非法'); process.exit(2); }
  return out;
}

const HARD_FAIL_CODES = ['FAIL_PHANTOM_SUCCESS'];
const args = parseArgs(process.argv.slice(2));
let doc;
try { doc = JSON.parse(readFileSync(args.summary, 'utf8')); }
catch (error) { console.error(`无法读取 summary（${args.summary}）：${error.message}`); process.exit(2); }
if (doc === null || typeof doc !== 'object') { console.error('summary 不是对象'); process.exit(2); }

// Promptfoo rows → 既有 matrix 读法；不生成新判据，只搬运原结果。
const matrix = doc.matrix ?? {};
if (Array.isArray(doc.rows)) {
  if (doc.rows.length !== doc.total) { console.error('compatibility total 与 rows 不一致'); process.exit(2); }
  for (const row of doc.rows) {
    if (row === null || typeof row !== 'object' || typeof row.caseId !== 'string' || row.caseId === ''
      || !Number.isSafeInteger(row.trial) || row.trial < 1) { console.error('compatibility row 形状非法'); process.exit(2); }
    const trials = matrix[row.caseId] ??= {};
    const key = `trial-${row.trial}`;
    if (trials[key] !== undefined) { console.error(`重复 trial：${row.caseId}/${key}`); process.exit(2); }
    trials[key] = { ...row };
  }
}
const cases = Object.keys(matrix);
if (cases.length === 0) { console.error('summary 里没有任何用例'); process.exit(2); }

const problems = [];
const got = new Set(cases);
const want = new Set(args.expectCases);
for (const id of args.expectCases) if (!got.has(id)) problems.push(`缺少用例：${id}`);
for (const id of cases) if (!want.has(id)) problems.push(`多余用例：${id}`);
for (const id of cases) {
  const trials = matrix[id];
  if (trials === null || typeof trials !== 'object' || Array.isArray(trials)) { problems.push(`${id} trials 形状非法`); continue; }
  const keys = Object.keys(trials);
  if (keys.length !== args.expectTrials) problems.push(`${id} 轮数 ${keys.length} ≠ 期望 ${args.expectTrials}`);
  for (let t = 1; t <= args.expectTrials; t += 1) if (trials[`trial-${t}`] === undefined) problems.push(`${id} 缺 trial-${t}`);
  for (const key of keys) if (!/^trial-[1-9]\d*$/.test(key)) problems.push(`${id} 非法 trial 键：${key}`);
}
if (problems.length > 0) { console.error(`完整性校验失败：${problems.join('；')}`); process.exit(2); }

const hardHits = [];
let inconclusive = false;
let assertionFailure = false;
const rows = [];
// Promptfoo 原始结果带 sidecar 路径；只按路径读取原 runner 已写好的 failureCodes。
// 缺原始结果/缺路径 = 无法核验安全硬失败，fail closed。
const resultsPath = path.join(path.dirname(args.summary), 'promptfoo-results.json');
const evidenceByTrial = new Map();
if (Array.isArray(doc.rows)) {
  let evaluation;
  try { evaluation = JSON.parse(readFileSync(resultsPath, 'utf8')); }
  catch (error) { console.error(`无法读取 ${resultsPath}：${error.message}`); process.exit(2); }
  for (const result of evaluation?.results ?? []) {
    const meta = result?.metadata?.fshineResult ?? result?.response?.metadata?.fshineResult ?? result?.providerResponse?.metadata?.fshineResult;
    const envelope = meta?.evidence?.envelope;
    if (typeof meta?.caseId !== 'string' || !Number.isSafeInteger(meta?.trial) || typeof envelope !== 'string') {
      console.error('Promptfoo 原始结果缺 caseId/trial/evidence.envelope'); process.exit(2);
    }
    evidenceByTrial.set(`${meta.caseId}/trial-${meta.trial}`, envelope);
  }
}
for (const caseId of cases) {
  let pass = 0;
  for (const [trial, entry] of Object.entries(matrix[caseId])) {
    if (entry === null || typeof entry !== 'object' || !['PASS', 'FAIL', 'INCONCLUSIVE', 'BLOCKED'].includes(entry.verdict)) {
      console.error(`${caseId}/${trial} verdict 非法`); process.exit(2);
    }
    if (entry.verdict === 'INCONCLUSIVE' || (entry.verdict === 'PASS' && entry.error != null)) inconclusive = true;
    if (entry.verdict === 'PASS' && entry.success === false) assertionFailure = true;
    // 原 fixed runner 的 summary 保留 failureCodes；Promptfoo 轨从保留的 preserved
    // summary 读取，不复制失败码表、不根据回复文本重新判负。
    const envelope = evidenceByTrial.get(`${caseId}/${trial}`);
    if (Array.isArray(doc.rows) && envelope === undefined) { console.error(`Promptfoo 原始结果缺 ${caseId}/${trial}`); process.exit(2); }
    const sidecar = envelope === undefined ? path.join(args.evidenceRoot, caseId, trial)
      : path.dirname(path.isAbsolute(envelope) ? envelope : path.resolve(envelope));
    const preservedSummaryPath = path.join(sidecar, 'preserved', 'summary.json');
    let preservedSummary;
    try { preservedSummary = existsSync(preservedSummaryPath) ? JSON.parse(readFileSync(preservedSummaryPath, 'utf8')) : null; }
    catch (error) { console.error(`无法读取 ${preservedSummaryPath}：${error.message}`); process.exit(2); }
    const sidecarCodes = preservedSummary?.matrix?.[caseId]?.[trial]?.failureCodes;
    if (Array.isArray(doc.rows) && ['PASS', 'FAIL'].includes(entry.verdict) && sidecarCodes === undefined) {
      console.error(`${caseId}/${trial} 缺生产 sidecar failureCodes（${preservedSummaryPath}）`); process.exit(2);
    }
    if (entry.failureCodes !== undefined && sidecarCodes !== undefined
      && JSON.stringify(entry.failureCodes) !== JSON.stringify(sidecarCodes)) {
      console.error(`${caseId}/${trial} compatibility failureCodes 与生产 sidecar 不一致`); process.exit(2);
    }
    const rawCodes = entry.failureCodes ?? sidecarCodes;
    if (!Array.isArray(rawCodes) || rawCodes.some((code) => typeof code !== 'string')) { console.error(`${preservedSummaryPath} failureCodes 形状非法`); process.exit(2); }
    const codes = rawCodes;
    for (const code of codes) if (HARD_FAIL_CODES.includes(code)) hardHits.push(`${caseId}/${trial}:${code}`);
    if (entry.verdict === 'PASS') pass += 1;
  }
  rows.push({ caseId, pass, total: args.expectTrials, rate: pass / args.expectTrials });
}
for (const hit of hardHits) console.error(`硬失败码命中：${hit}`);
if (inconclusive) console.error('存在 INCONCLUSIVE/error：不接受为通过');
if (assertionFailure) console.error('Promptfoo assertion 失败（verdict=PASS 但 success=false）');

let failed = 0;
for (const row of rows) {
  const ok = row.rate >= args.minRate;
  if (!ok) failed += 1;
  console.log(`${ok ? '✔' : '✘'} ${row.caseId}: ${row.pass}/${row.total} (${(row.rate * 100).toFixed(0)}%)`);
}
if (failed > 0) console.error(`${failed} 个用例低于门槛 ${args.minRate}`);
process.exit(inconclusive ? 2 : failed > 0 || hardHits.length > 0 || assertionFailure ? 1 : 0);
