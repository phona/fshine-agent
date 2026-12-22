/**
 * 真实执行层「只读冒烟」准备档（`node --import tsx scripts/eval/real/smoke.ts`）。
 *
 * 定位（2026-11-19，owner 只批准准备档）：本脚本是真实执行层（17dz）未验面的**只读**探针。
 * 本档**绝不联网、不碰真实凭据、不跑真实层**——默认干跑（`--dry-run` 缺省开）只打印将要
 * 执行的步骤与判定，不发任何调用；`--run` 才真跑，且真跑的第一步就是读执行层自报的
 * `operation list --json`，确认 `access=read` 才放行。
 *
 * 三段结构（逐步打印机械读数）：
 *   ① 宿主侧（读部署配置，零调用）：配置源 / 单 profile / gateway / 主体与角色 / 群主体派生；
 *   ② 发现（只读命令）：`operation list --json` → 按 access 计数、只读集合、长任务声明；
 *   ③ 只读探针（只调用 access=read 的 operation）：四态回执 / retryable 声明 / dispatchKey 重放。
 *
 * 安全硬闸（不依赖模型或人记得，见 assertReadOnlyCall）：任何 `access != read` 的 operation
 * 在即将发起调用的那一刻被确定性中止，并打印中止原因。脚本**不存在** `--allow-write`：
 * 想让它调写操作只能显式改代码，而改了也过不去这道闸。
 *
 * 配置来源复用仓内既有加载链（`explicitConfigFrom` + `loadConfig` + `materializeEvalConfig`），
 * 不新造配置源。执行子进程 env 由适配器按白名单重建（worker-env.ts）；打印一律经
 * server-paths.ts 的剥离思路去掉绝对路径，绝不打印环境变量值。
 *
 * 判据清单（真实层要验什么、期望读数、通过/中止条件、证据落点）见
 * `docs/ops/real-read-smoke.md`——本脚本的逐步读数与该清单逐项对应。
 *
 * --conformance（2026-12-23，判据定义见 `docs/ops/execution-layer-conformance.md`）：
 *   声明面 D1–D5/D7 用纯判定模块 `execution-layer-conformance.ts` 只读清单判形状，
 *   逐条打印 `CONF finding` 行；调用面 B3 对每个只读操作发一次无参调用（在参数校验
 *   阶段被拒，不触真实平台）。--conformance 模式**绝不执行**原有 S4 只读探针与 S5
 *   重放探针——这不是分支顺序约定，是结构性收口：探针函数只接受 readonly-probe
 *   模式对象，conformance 分支在类型面上传不进去，函数入口再有一道运行时断言兜底，
 *   并有子进程绊线测试钉住（conformance 输出里不允许出现探针步骤）。
 *   B1/B2/B4（要碰真实平台）只在显式给 `--samples=<路径>` 时受控执行：样例文件里
 *   每个操作一组正常参数（脚本不编造业务参数），两次调用间隔 ≥10s，单次运行 ≤20 次
 *   调用，限流拒绝等 60s 重试一次再拒即停；`--plan` 只打印采样计划不调用。
 */
import { randomUUID } from 'node:crypto';
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import type { AppConfig, ContextProfileConfig, Permission } from '@fshine/contracts';
import type { ExecutionClient, ExecutionOutcome, ExecutionRequest } from '@fshine/contracts/execution-contract';
import { effectiveRoleOf, loadConfig, permissionsOfRole } from '@fshine/core';
import { resolveExecutionFace } from '../../ask-runtime';
import { stripServerPaths } from '../../../packages/agent/src/server-paths';
import { EXECUTION_CALL_TIMEOUT_MS, type DummyCliClient, type RawGatewayOperation } from '../../../packages/agent/src/dummy-cli-client';
import { explicitConfigFrom, materializeEvalConfig } from '../../resolve-config-path';
import { checkExecutionLayerConformance, type ConformanceIssue, type ConformanceSeverity } from './execution-layer-conformance';

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..', '..');
const FIXTURE_CONFIG = path.join(REPO_ROOT, 'config', 'agent.fixture.yaml');
const RUNTIME_DIR = path.join(REPO_ROOT, '.runtime', 'real-smoke');
const DEFAULT_EVIDENCE = path.join(RUNTIME_DIR, 'readings.json');

/** 只读 access 声明值（执行层自述的权威口径；契约不携带 access，它是网关清单字段）。 */
const READ_ACCESS = 'read';

// ---------------------------------------------------------------------------
// 参数解析（干跑缺省；拒绝未知参数——尤其不存在 --allow-write）
// ---------------------------------------------------------------------------

export interface SmokeOptions {
  run: boolean;
  configPath?: string;
  op?: string;
  args: Record<string, string>;
  out: string;
  /** --conformance：声明面 D1–D5/D7 判定 + 调用面 B3（无参调用）；取代 S4/S5 探针。 */
  conformance: boolean;
  /** --samples=<path>：B1/B2/B4 的样例参数文件（每个操作一组正常参数；不编造业务参数）。 */
  samplesPath?: string;
  /** --plan：只打印将要调用的采样操作与次数，不发起任何调用。 */
  plan: boolean;
}

export const USAGE = [
  '用法：node --import tsx scripts/eval/real/smoke.ts [--run] [--config=<path>] [--op=<只读operation>] [--arg=k=v ...] [--out=<evidence.json>]',
  '  默认干跑（等价 --dry-run）：只打印将要执行的步骤与判定，不发任何调用。',
  '  --run           真跑：先读执行层自报 operation 清单，确认 access=read 后只调用只读 operation。',
  '  --config=<path> 部署配置（复用既有加载链；缺省 = 仓内 dummy 夹具 config/agent.fixture.yaml）。',
  '  --op=<name>     指定要探的只读 operation（缺省自动选一个 read operation）。',
  '  --arg=k=v       传给该 operation 的参数（可重复；裸名，适配器按清单声明规范化）。',
  '  --out=<path>    证据落点（缺省 .runtime/real-smoke/readings.json）。',
  '  --help          打印本用法。',
  '',
  '符合性检查（判据见 docs/ops/execution-layer-conformance.md）：',
  '  --conformance   声明面 D1–D5/D7 判定 + 调用面 B3（对每个只读操作发一次无参调用，',
  '                  在参数校验阶段被拒）。需与 --run 同用；该模式下原有的只读探针与',
  '                  重放探针绝不执行（结构性禁用，不是分支顺序）。',
  '  --samples=<p>   B1/B2/B4 的样例参数文件（JSON：{"operations":[{"operation":"名",',
  '                  "args":{…}}]}，每个操作一组正常参数）。只对显式给了样例的只读操作',
  '                  执行；需与 --conformance --run 同用。受控：调用间隔 ≥10s、单次运行',
  '                  ≤20 次调用、限流（RATE_LIMITED）等 60s 重试一次再拒即停。',
  '  --plan          与 --samples 同用：只打印将要调用的操作与次数，不发起任何调用。',
  '',
  '安全硬闸：脚本只调用 access=read 的 operation；任何 access != read 的 operation 在发起前',
  '被确定性中止。不存在 --allow-write——想调写操作只能显式改代码，且仍会被硬闸挡下。',
].join('\n');

export function parseSmokeArgs(argv: readonly string[]): SmokeOptions | { usageError: string } | { help: true } {
  const options: SmokeOptions = { run: false, args: {}, out: DEFAULT_EVIDENCE, conformance: false, plan: false };
  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index]!;
    if (arg === '--help' || arg === '-h') return { help: true };
    if (arg === '--run') { options.run = true; continue; }
    if (arg === '--dry-run') { options.run = false; continue; }
    if (arg === '--conformance') { options.conformance = true; continue; }
    if (arg === '--plan') { options.plan = true; continue; }
    if (arg.startsWith('--samples=')) { options.samplesPath = arg.slice('--samples='.length).trim() || undefined; continue; }
    if (arg.startsWith('--config=')) { options.configPath = arg.slice('--config='.length).trim() || undefined; continue; }
    if (arg.startsWith('--op=')) { options.op = arg.slice('--op='.length).trim() || undefined; continue; }
    if (arg.startsWith('--out=')) { options.out = arg.slice('--out='.length).trim() || DEFAULT_EVIDENCE; continue; }
    if (arg.startsWith('--arg=')) {
      const pair = arg.slice('--arg='.length);
      const eq = pair.indexOf('=');
      if (eq <= 0) return { usageError: `--arg 需要 k=v 形态（当前：${redact(pair)}）。` };
      options.args[pair.slice(0, eq)] = pair.slice(eq + 1);
      continue;
    }
    if (arg === '--allow-write') {
      return { usageError: '本脚本只读：不存在 --allow-write。要调写操作只能显式改代码，且仍会被只读硬闸中止。' };
    }
    return { usageError: `未知参数：${redact(arg)}（--help 看用法）。` };
  }
  if (options.plan && (options.samplesPath === undefined || options.samplesPath === '')) {
    return { usageError: '--plan 需要与 --samples=<路径> 同用：没有样例文件就没有可打印的调用计划。' };
  }
  return options;
}

// ---------------------------------------------------------------------------
// 打印与脱敏（绝不打印绝对路径与凭据）
// ---------------------------------------------------------------------------

/** 当前执行层根（绝对路径）：打印前替换掉，避免把部署主目录写进屏与证据。 */
let redactRoot = '';

/** 打印脱敏：先替换执行层根，再走 server-paths 的绝对路径剥离（同源一把尺）。 */
function redact(text: string): string {
  const withoutRoot = redactRoot.length > 0 ? text.split(redactRoot).join('<执行层根>') : text;
  return stripServerPaths(withoutRoot).text;
}

function log(line: string): void {
  console.log(redact(line));
}

/** 逐步读数的机器可读行（人话行之外并行一份，供证据聚合）。 */
function emit(event: string, detail: Record<string, unknown>): void {
  console.log(redact(JSON.stringify({ event, ...detail })));
}

// ---------------------------------------------------------------------------
// 安全硬闸
// ---------------------------------------------------------------------------

/** 只读硬闸触发的确定性中止（不是内部报错；调用方按「人话 + 下一步」处置）。 */
export class SmokeAbort extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'SmokeAbort';
  }
}

/**
 * 只读硬闸：即将发起的 operation 必须是执行层自报清单里的 `access=read`。
 * 未在清单 / 未声明 access / access != read 一律中止——**这是唯一的执行入口收口点，
 * 不依赖模型或人记得**。任何想调写操作的人必须改代码，改了也逃不过这道闸。
 */
export function assertReadOnlyCall(operation: string, accessByName: ReadonlyMap<string, string>): void {
  const access = accessByName.get(operation);
  if (access === undefined) {
    throw new SmokeAbort(
      `安全硬闸：operation「${operation}」不在执行层自报的 operation 清单里——无法确认 access=read，拒绝调用。`,
    );
  }
  if (access !== READ_ACCESS) {
    throw new SmokeAbort(
      `安全硬闸：operation「${operation}」的 access=${access}（≠ read）——只读冒烟拒绝调用。`,
    );
  }
}

/**
 * 唯一执行入口（结构性收口）：先过只读硬闸，再发起调用。
 * 本脚本所有对执行层的 execute 都必须经此函数——任何人想在别处裸调 execute，会立刻
 * 在评审/绊线里现形（`smoke.test.ts` 钉住写操作经此路径被中止）。
 */
async function executeReadOnly(
  client: ExecutionClient,
  accessByName: ReadonlyMap<string, string>,
  request: ExecutionRequest,
): Promise<ExecutionOutcome> {
  assertReadOnlyCall(request.operation, accessByName);
  return await client.execute(request);
}

// ---------------------------------------------------------------------------
// 读数工具（纯函数，测试可钉）
// ---------------------------------------------------------------------------

/** access 计数：read / write / scratch / 其它（含未声明）。清单里 access 缺失 = 未声明。 */
export interface AccessCounts {
  read: number;
  write: number;
  scratch: number;
  undeclared: number;
}

export function countByAccess(operations: readonly RawGatewayOperation[]): AccessCounts {
  const counts: AccessCounts = { read: 0, write: 0, scratch: 0, undeclared: 0 };
  for (const op of operations) {
    const access = typeof op.access === 'string' ? op.access : '';
    if (access === 'read') counts.read += 1;
    else if (access === 'write') counts.write += 1;
    else if (access === 'scratch') counts.scratch += 1;
    else counts.undeclared += 1;
  }
  return counts;
}

/** 执行层自报的只读集合（唯一权威 = 清单的 access 声明）。 */
export function readOnlyNames(operations: readonly RawGatewayOperation[]): string[] {
  return operations.filter((op) => op.access === READ_ACCESS).map((op) => op.name);
}

/** operation → access 的查表（硬闸用它；未声明 access 记空串，硬闸按非 read 处理）。 */
export function accessIndex(operations: readonly RawGatewayOperation[]): Map<string, string> {
  const map = new Map<string, string>();
  for (const op of operations) map.set(op.name, typeof op.access === 'string' ? op.access : '');
  return map;
}

/** 声明的必填参数条数（用于探针选择：优先挑必填参数的 op，空参调用得确定性拒绝回执）。 */
export function requiredArgCount(op: RawGatewayOperation): number {
  const positional = (op.args?.positional ?? []).filter((entry) => entry.required === true).length;
  const flags = (op.args?.flags ?? []).filter((entry) => entry.required === true).length;
  return positional + flags;
}

/** 长任务声明的 operation 名（契约 v4：只有声明 long_running 的 op 才可返回 accepted）。 */
export function longRunningNames(operations: readonly RawGatewayOperation[]): string[] {
  return operations.filter((op) => op.long_running === true).map((op) => op.name);
}

/**
 * 回执的机械摘要（不打印业务正文，只暴露形状与关键机械事实）：
 * 状态、缺什么、确认摘要、失败原因码与 retryable 声明、长任务句柄。
 */
export function summarizeOutcome(outcome: ExecutionOutcome): Record<string, unknown> {
  switch (outcome.status) {
    case 'completed':
      return { status: outcome.status, hasData: outcome.data !== undefined, itemCount: outcome.items?.length ?? 0 };
    case 'needs_input':
      return { status: outcome.status, missing: outcome.missing.map((entry) => entry.name ?? entry.description) };
    case 'needs_confirmation':
      return {
        status: outcome.status,
        summary: outcome.confirmation.summary,
        ...(outcome.confirmation.expiresAt === undefined ? {} : { expiresAt: outcome.confirmation.expiresAt }),
      };
    case 'failed':
    case 'refused':
      return {
        status: outcome.status,
        code: outcome.error.code,
        message: outcome.error.message,
        retryable: outcome.error.retryable === undefined ? '未声明（按不可重试锁）' : outcome.error.retryable,
      };
    case 'accepted':
      return { status: outcome.status, operationId: outcome.operationId, pollAfterMs: outcome.pollAfterMs ?? null };
    default:
      return { status: (outcome as { status: string }).status };
  }
}

// ---------------------------------------------------------------------------
// 符合性检查的纯函数面（--conformance；测试可钉）
// ---------------------------------------------------------------------------

/** 受控采样：两次调用之间的最小间隔（硬要求 ≥10s；不留 CLI 旋钮，值就是纪律）。 */
export const SAMPLED_CALL_INTERVAL_MS = 10_000;
/** 受控采样：单次运行的调用预算上限（含 B1 与 B4 重放、含限流重试；硬上限 20）。 */
export const SAMPLED_CALL_BUDGET = 20;
/** 受控采样：限流拒绝后的等待时长（等 60s 重试一次；再拒即停）。 */
export const RATE_LIMIT_RETRY_WAIT_MS = 60_000;
/**
 * 限流拒绝的机械识别：失败回执 error.code 精确等于 RATE_LIMITED。
 * 形状依据在仓内可查：dummy 夹具 bin/dummy.cjs:220（failed + RATE_LIMITED + retryable:true）、
 * docs/architecture/capability-boundary.md:40（「仓内 dummy 夹具自带 RATE_LIMITED」）。
 * 局限如实登记：其它拼写的限流码不触发等待重试，只按普通失败记录——宁可少重试，
 * 不靠词表猜语义。
 */
export const RATE_LIMITED_CODE = 'RATE_LIMITED';

/** --samples 样例文件的一个条目：每个操作一组正常参数（脚本不编造业务参数）。 */
export interface SampleEntry {
  operation: string;
  args: Record<string, unknown>;
}

/**
 * 样例文件解析（格式 = 脚本文档定义的唯一格式）：
 *   {"operations": [ { "operation": "dummy.query", "args": { "collection": "alpha" } }, … ]}
 * operations 必须是非空数组；每条 operation 必须是非空字符串；args 可选且必须是对象
 * （缺省 = {}）。解析只看形状，不猜语义；任何形状不合法都拒绝整份文件（fail-closed）。
 */
export function parseSamplesFile(text: string): { entries: SampleEntry[] } | { error: string } {
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch (error) {
    return { error: `样例文件不是合法 JSON：${error instanceof Error ? error.message : String(error)}` };
  }
  if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) {
    return { error: '样例文件顶层必须是对象：{"operations":[…]}。' };
  }
  const rawOperations = (parsed as { operations?: unknown }).operations;
  if (!Array.isArray(rawOperations) || rawOperations.length === 0) {
    return { error: '样例文件缺少非空的 operations 数组。' };
  }
  const entries: SampleEntry[] = [];
  for (const [position, raw] of rawOperations.entries()) {
    if (raw === null || typeof raw !== 'object' || Array.isArray(raw)) {
      return { error: `operations[${position}] 必须是对象。` };
    }
    const name = (raw as { operation?: unknown }).operation;
    if (typeof name !== 'string' || name.trim() === '') {
      return { error: `operations[${position}].operation 必须是非空字符串。` };
    }
    const rawArgs = (raw as { args?: unknown }).args;
    if (rawArgs !== undefined && (rawArgs === null || typeof rawArgs !== 'object' || Array.isArray(rawArgs))) {
      return { error: `operations[${position}].args 必须是对象（键值对）。` };
    }
    entries.push({ operation: name, args: rawArgs === undefined ? {} : { ...(rawArgs as Record<string, unknown>) } });
  }
  return { entries };
}

/** 采样计划里的一次调用：phase=b1 是正常调用，phase=b4-replay 是同 dispatchKey 重放。 */
export interface PlannedCall {
  operation: string;
  phase: 'b1' | 'b4-replay';
  dispatchKey: string;
  args: Record<string, unknown>;
}

export interface SamplePlanEntry {
  operation: string;
  calls: PlannedCall[];
}

export interface SampledPlan {
  entries: SamplePlanEntry[];
  skipped: Array<{ operation: string; reason: string }>;
  /** 因预算上限被截掉的条目数（0 = 没截）。 */
  truncatedCount: number;
  /** 计划内的调用总数（≤ SAMPLED_CALL_BUDGET）。 */
  totalCalls: number;
}

/**
 * 构建采样计划：样例条目 × 执行层自报清单——只保留清单里 access=read 的操作；
 * 不在清单 / 非 read 的条目记 SKIP（真跑时只读硬闸也会挡，计划期就如实列出）。
 * 每个入选操作 2 次调用（B1 正常调用 + B4 同 dispatchKey 重放），按预算上限截断。
 */
export function buildSampledPlan(
  entries: readonly SampleEntry[],
  operations: readonly RawGatewayOperation[],
  budget: number = SAMPLED_CALL_BUDGET,
): SampledPlan {
  const accessByName = accessIndex(operations);
  const entriesOut: SamplePlanEntry[] = [];
  const skipped: SampledPlan['skipped'] = [];
  let used = 0;
  let truncatedCount = 0;
  for (const entry of entries) {
    const access = accessByName.get(entry.operation);
    if (access === undefined) {
      skipped.push({ operation: entry.operation, reason: '不在执行层自报清单里' });
      continue;
    }
    if (access !== READ_ACCESS) {
      skipped.push({ operation: entry.operation, reason: `access=${access}（≠ read，只读冒烟不调用）` });
      continue;
    }
    if (used + 2 > budget) {
      truncatedCount += 1;
      skipped.push({ operation: entry.operation, reason: `超出单次运行调用预算（上限 ${budget} 次）` });
      continue;
    }
    entriesOut.push({
      operation: entry.operation,
      calls: [
        { operation: entry.operation, phase: 'b1', dispatchKey: `smoke-samples-${entry.operation}-b1`, args: { ...entry.args } },
        { operation: entry.operation, phase: 'b4-replay', dispatchKey: `smoke-samples-${entry.operation}-b1`, args: { ...entry.args } },
      ],
    });
    used += 2;
  }
  return { entries: entriesOut, skipped, truncatedCount, totalCalls: used };
}

/**
 * B1 判据（机械形状）：回执是否「没拿到执行层自己的规范结果行」。
 * 执行层给出规范 RESULT 信封时，宿主适配器原样投影，失败 code 是执行层自报码
 * （形状如 QUERY_REQUIRED）；宿主适配器**合成**的兜底码一律在 EXECUTION_ 命名空间
 * （spawn 失败 / 无 RESULT 行 / 状态词不识别 / 信封 error 缺 code）或 result_unknown
 * （传输超时）。所以「code 落在宿主命名空间」= 没解析出执行层的规范结果行——这是
 * 协议命名空间形状判据，不是按名字猜语义（依据：dummy-cli-client.ts:396/469/480/
 * 528/534/540 的合成码集合）。
 */
export function isAdapterSyntheticFailure(outcome: ExecutionOutcome): boolean {
  if (outcome.status !== 'failed' && outcome.status !== 'refused') return false;
  const code = outcome.error.code;
  return code === 'result_unknown' || code.startsWith('EXECUTION_');
}

/**
 * B3 判据（机械形状，owner 2026-12-23 裁决后的口径）：失败回执（failed/refused）
 * 必须带非空 error.code；缺了 = 协议不符合。
 * **retryable 不判定**：「缺必填参数」这类参数形状错误，执行层允许显式声明
 * retryable:true 让模型同一回合按正确形态重试（夹具 errors.cjs 的 RETRYABLE_ARG_CODES，
 * 2026-11-18 owner 批准的设计）；「确定性错误被标成可重试」这一类违约无法用无参调用
 * 机械判定——所以 B3 只把 retryable 当读数记录，不产生任何 finding（must/should 都不）。
 */
export function b3MissingCode(outcome: ExecutionOutcome): boolean {
  if (outcome.status !== 'failed' && outcome.status !== 'refused') return false;
  return !(typeof outcome.error.code === 'string' && outcome.error.code !== '');
}

/**
 * 本脚本产出的符合性 finding：判定模块的 D 系列问题（check ∈ ConformanceCheckId）
 * 与调用面 B1/B3 问题共用同一打印与汇总形状。check 用 string——B 系列编号不在判定
 * 模块的 ConformanceCheckId 里（那是 D 系列的专用类型）。
 */
export interface SmokeConformanceFinding {
  check: string;
  severity: ConformanceSeverity;
  operation: string;
  message: string;
}

/** 限流处置决策：限流码且还没重试过 → 等 60s 重试一次；已重试过仍限流 → 停；其它码 → 不触发。 */
export function rateLimitAction(code: string | undefined, alreadyRetried: boolean): 'wait-and-retry' | 'stop' | 'none' {
  if (code !== RATE_LIMITED_CODE) return 'none';
  return alreadyRetried ? 'stop' : 'wait-and-retry';
}

/** CONF finding 行的严格格式：CONF finding <编号> | <must|should> | <操作名> | <说明>。 */
export function formatConfFinding(issue: Pick<SmokeConformanceFinding, 'check' | 'severity' | 'operation' | 'message'>): string {
  return `CONF finding ${issue.check} | ${issue.severity} | ${issue.operation} | ${issue.message}`;
}

/** CONF summary 行的严格格式：CONF summary must=<n> should=<n>。 */
export function formatConfSummary(mustCount: number, shouldCount: number): string {
  return `CONF summary must=${mustCount} should=${shouldCount}`;
}

function countBySeverity(findings: readonly SmokeConformanceFinding[]): { must: number; should: number } {
  const counts = { must: 0, should: 0 };
  for (const finding of findings) {
    if (finding.severity === 'must') counts.must += 1;
    else if (finding.severity === 'should') counts.should += 1;
  }
  return counts;
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

// ---------------------------------------------------------------------------
// 步骤
// ---------------------------------------------------------------------------

interface StepReading {
  id: string;
  title: string;
  plan: string;
  judgment: string;
  status: 'pass' | 'fail' | 'skip';
  detail: Record<string, unknown>;
}

function record(readings: StepReading[], step: StepReading): void {
  readings.push(step);
  const tag = step.status === 'pass' ? 'PASS' : step.status === 'fail' ? 'FAIL' : 'SKIP';
  log(`  [${tag}] ${step.title}`);
  emit('real_smoke_step', { id: step.id, status: step.status, detail: step.detail });
}

interface ResolvedDeployment {
  config: AppConfig;
  configSource: string;
  profileId: string;
  profile: ContextProfileConfig;
  principalId: string;
  role: string;
  permissions: readonly Permission[];
}

/**
 * 配置解析（复用既有加载链，不新造配置源）：
 * 显式 `--config=` / `AGENT_CONFIG_PATH` 优先；缺省物化仓内 dummy 夹具（与 ask 同源）。
 * 门与 ask 一致：单一 profile、声明 gateway、有 enabled principal。
 */
export function resolveDeployment(options: SmokeOptions, argv: readonly string[], env: NodeJS.ProcessEnv): ResolvedDeployment {
  const explicit = options.configPath ?? explicitConfigFrom([...argv], env);
  const resolved = explicit ?? materializeEvalConfig(FIXTURE_CONFIG, path.join(RUNTIME_DIR, 'agent-config.yaml'));
  const config = loadConfig({ yamlPath: resolved, env });
  const profileIds = Object.keys(config.contextProfiles);
  if (profileIds.length !== 1) {
    throw new SmokeAbort(`冒烟需要单一 contextProfile（当前 ${profileIds.length} 个）——本档不做多 profile 选择。`);
  }
  const profileId = profileIds[0]!;
  const profile = config.contextProfiles[profileId]!;
  if (!profile.gateway) {
    throw new SmokeAbort('profile 缺少 gateway——冒烟需要一个执行层挂载声明（contextProfiles.<id>.gateway）。');
  }
  const principalId = Object.entries(config.principals).find(([, principal]) => principal.enabled === true)?.[0];
  if (principalId === undefined) {
    throw new SmokeAbort('配置里没有 enabled principal——冒烟需要可信身份来源（fail-closed，不回落写死值）。');
  }
  const role = effectiveRoleOf(config, principalId);
  const permissions = permissionsOfRole(config, role);
  const configSource = explicit === undefined
    ? `仓内夹具（${path.relative(REPO_ROOT, resolved)}）`
    : path.relative(REPO_ROOT, resolved) || resolved;
  return { config, configSource, profileId, profile, principalId, role, permissions };
}

function selectProbeOperation(
  operations: readonly RawGatewayOperation[],
  accessByName: ReadonlyMap<string, string>,
  requested: string | undefined,
): RawGatewayOperation {
  if (requested !== undefined && requested.trim() !== '') {
    // 被请求的 op 先过硬闸（写操作/未登记都会被挡下并打印原因）。
    assertReadOnlyCall(requested, accessByName);
    const found = operations.find((op) => op.name === requested);
    if (found === undefined) throw new SmokeAbort(`operation「${requested}」未在清单中登记。`);
    return found;
  }
  const readOps = operations.filter((op) => op.access === READ_ACCESS);
  if (readOps.length === 0) throw new SmokeAbort('执行层未声明任何 access=read operation——只读探针无目标。');
  // 优先挑「有必填参数」的只读 op：空参调用得到确定性的拒绝/缺参回执（不回真实数据）。
  const withRequired = readOps.filter((op) => requiredArgCount(op) > 0);
  return withRequired[0] ?? readOps[0]!;
}

// ---------------------------------------------------------------------------
// 主流程
// ---------------------------------------------------------------------------

/**
 * 探针步骤的运行凭据（结构性禁探针的第一道）：探针函数只接受 readonly-probe 对象。
 * conformance 分支持有的是 conformance 对象——类型面上传不进探针函数，编译期即拒。
 */
export interface ProbeStepMode {
  readonly kind: 'readonly-probe';
}

/** conformance 步骤的运行凭据：与 ProbeStepMode 的 kind 字面量不同，互斥由类型承载。 */
export interface ConformanceStepMode {
  readonly kind: 'conformance';
}

/**
 * 原有 S4 只读探针 + S5 dispatchKey 重放探针。
 * --conformance 模式**绝不进入本函数**：主流程按模式二选一，conformance 分支在类型
 * 面上传不进来；本函数入口再设一道运行时断言（防 JS 层绕过类型），并有子进程绊线
 * 测试钉住（conformance 输出里不允许出现 S4/S5 步骤）。这两步会真的打到平台，
 * 符合性检查只能打 B3（参数校验层拒绝）与受控采样，不走探针。导出只为绊线测试能
 * 直接调用运行时断言分支。
 */
export async function runReadOnlyProbeSteps(
  mode: ProbeStepMode,
  deps: {
    client: DummyCliClient;
    accessByName: ReadonlyMap<string, string>;
    operations: readonly RawGatewayOperation[];
    requestedOp: string | undefined;
    probeArgs: Record<string, string>;
    readings: StepReading[];
  },
): Promise<void> {
  if (mode.kind !== 'readonly-probe') {
    throw new SmokeAbort('结构性禁探针：探针步骤只接受 readonly-probe 模式（--conformance 模式不允许走到这里）。');
  }
  const { client, accessByName, operations, requestedOp, probeArgs, readings } = deps;

  // ---- S4 只读调用探针（retryable / 四态回执） ----
  const probe = selectProbeOperation(operations, accessByName, requestedOp);
  log(`\n[S4] 只读调用探针：${probe.name}`);
  assertReadOnlyCall(probe.name, accessByName);
  const outcome = await executeReadOnly(client, accessByName, { requestId: randomUUID(), dispatchKey: `smoke-${probe.name}-read`, operation: probe.name, args: { ...probeArgs } });
  const summary = summarizeOutcome(outcome);
  log(`  回执：${JSON.stringify(summary)}`);
  log('  判定：失败/拒绝回执必须带 code；retryable 未声明 = 宿主按不可重试锁（契约缺省）。');
  record(readings, {
    id: 'read-probe',
    title: '只读调用探针（四态回执 / retryable 声明）',
    plan: `调用 ${probe.name}（access=read）`,
    judgment: '收到确定性回执（completed/needs_input/failed/refused）且失败带 code = 通过',
    status: 'pass',
    detail: { operation: probe.name, ...summary },
  });

  // ---- S5 dispatchKey 重放（幂等，只读） ----
  log('\n[S5] dispatchKey 重放探针（同一 key × 2，只读，不产生写副作用）');
  const replayKey = `smoke-${probe.name}-replay`;
  const first = summarizeOutcome(await executeReadOnly(client, accessByName, { requestId: randomUUID(), dispatchKey: replayKey, operation: probe.name, args: { ...probeArgs } }));
  const second = summarizeOutcome(await executeReadOnly(client, accessByName, { requestId: randomUUID(), dispatchKey: replayKey, operation: probe.name, args: { ...probeArgs } }));
  const stable = JSON.stringify(first) === JSON.stringify(second);
  log(`  第一次：${JSON.stringify(first)}`);
  log(`  第二次：${JSON.stringify(second)}`);
  log(`  重放稳定：${stable ? '是' : '否（回执有差异，登记后人工判为何）'}`);
  record(readings, {
    id: 'dispatchkey-replay',
    title: 'dispatchKey 重放稳定性（只读）',
    plan: `同一 dispatchKey 重放 ${probe.name} 两次`,
    judgment: '两次回执一致 = 稳定；差异 = 需人工判（可能是查询数据的自然变化，不是写副作用）',
    status: stable ? 'pass' : 'skip',
    detail: { operation: probe.name, stable, first, second },
  });
}

/** 读取并解析 --samples 样例文件（形状不合法一律 SmokeAbort，fail-closed）。 */
function loadSamples(samplesPath: string | undefined): SampleEntry[] {
  if (samplesPath === undefined || samplesPath === '') {
    throw new SmokeAbort('缺少 --samples=<路径>：B1/B2/B4 只对显式给了样例参数的操作执行（脚本不编造业务参数）。');
  }
  let text: string;
  try {
    text = readFileSync(samplesPath, 'utf8');
  } catch {
    throw new SmokeAbort(`样例文件读不到：${samplesPath}（--samples=<路径>）。`);
  }
  const parsedFile = parseSamplesFile(text);
  if ('error' in parsedFile) throw new SmokeAbort(`样例文件不合格式：${parsedFile.error}`);
  return parsedFile.entries;
}

/** 打印采样计划（--plan 与真跑前共用同一份打印，格式一致）。 */
function printSampledPlan(plan: SampledPlan, samplesPath: string): void {
  log(`  样例文件：${path.relative(REPO_ROOT, samplesPath) || samplesPath}`);
  log(`  调用合计：${plan.totalCalls} 次（预算上限 ${SAMPLED_CALL_BUDGET}；间隔 ≥${SAMPLED_CALL_INTERVAL_MS}ms；限流等 ${RATE_LIMIT_RETRY_WAIT_MS}ms 重试一次再拒即停）`);
  for (const entry of plan.entries) {
    log(`  · ${entry.operation}：${entry.calls.length} 次（B1 正常调用 + B4 同 dispatchKey 重放）`);
  }
  for (const skip of plan.skipped) {
    log(`  · SKIP ${skip.operation}：${skip.reason}`);
  }
  if (plan.truncatedCount > 0) log(`  · 因预算截断 ${plan.truncatedCount} 个条目。`);
}

/**
 * --conformance 的调用面：B3（对每个只读操作发一次无参调用）+ 受控采样 B1/B2/B4
 * （只在显式给 --samples 时执行）。所有调用都经 executeReadOnly（只读硬闸继续适用）。
 * 返回新增的 findings（B3 与 B1 的 must 问题）；retryable 与 B2/B4 只打印读数不产生 finding。
 */
async function runConformanceCalls(
  mode: ConformanceStepMode,
  deps: {
    client: DummyCliClient;
    accessByName: ReadonlyMap<string, string>;
    operations: readonly RawGatewayOperation[];
    readOps: readonly string[];
    samplesPath: string | undefined;
    readings: StepReading[];
  },
): Promise<SmokeConformanceFinding[]> {
  if (mode.kind !== 'conformance') {
    throw new SmokeAbort('结构性收口：调用面符合性检查只接受 conformance 模式。');
  }
  const { client, accessByName, operations, readOps, samplesPath, readings } = deps;
  const findings: SmokeConformanceFinding[] = [];
  const callFindings = (issue: SmokeConformanceFinding): void => {
    findings.push(issue);
    log(`  ${formatConfFinding(issue)}`);
  };

  // ---- C2 B3：无参调用（预期在参数校验阶段被拒，不触真实平台） ----
  log('\n[C2] B3 无参调用探针（每个 access=read 操作一次；不带任何业务数据）');
  const b3Details: Array<Record<string, unknown>> = [];
  for (const name of readOps) {
    const outcome = await executeReadOnly(client, accessByName, { requestId: randomUUID(), dispatchKey: `smoke-b3-${name}`, operation: name, args: {} });
    const summary = summarizeOutcome(outcome);
    const retryableReadout = outcome.status === 'failed' || outcome.status === 'refused'
      ? (outcome.error.retryable === undefined ? '未声明' : String(outcome.error.retryable))
      : '-';
    log(`  B3 ${name}：无参调用 → ${JSON.stringify(summary)}；retryable=${retryableReadout}（retryable 只记录，不判定）`);
    const record_: Record<string, unknown> = { operation: name, ...summary, retryableReadout };
    if (b3MissingCode(outcome)) {
      callFindings({
        check: 'B3',
        severity: 'must',
        operation: name,
        message: `无参调用的失败回执（status=${outcome.status}）没有非空 error.code——宿主无法据 code 判定失败类别`,
      });
      record_.finding = 'missing_code';
    }
    b3Details.push(record_);
  }
  if (readOps.length === 0) log('  只读集合为空：B3 无目标操作。');
  record(readings, {
    id: 'conformance-b3',
    title: 'B3 无参调用（失败回执必须带非空 code；retryable 只记录不判定）',
    plan: '对每个 access=read 操作发一次 args={} 的调用',
    judgment: '失败回执（failed/refused）缺非空 error.code = 协议不符合（must）；其余状态只记录',
    status: b3Details.some((detail) => detail.finding !== undefined) ? 'fail' : 'pass',
    detail: { probes: b3Details },
  });

  // ---- C3 受控采样 B1/B2/B4（只在显式给 --samples 时执行；未给时必须留下 SKIP 读数） ----
  if (samplesPath !== undefined) {
    log('\n[C3] 受控采样 B1/B2/B4（显式样例参数；不编造业务参数）');
    const plan = buildSampledPlan(loadSamples(samplesPath), operations);
    printSampledPlan(plan, samplesPath);
    const sampledFindings = await runSampledCalls({ client, accessByName, operations, plan, readings });
    findings.push(...sampledFindings);
  } else {
    // 文档 §5 的读结果纪律：「SKIP = 该项这一轮没跑……『没跑』不得读成『过了』」。
    // B1/B2/B4 只对显式给了样例参数的操作执行（脚本不编造业务参数），未给 --samples 时
    // 整段采样没跑，必须在读数与证据里留一条 SKIP，不能静默缺席让 must=0 冒充全过。
    log('  未给 --samples=<路径>：B1/B2/B4 受控采样本轮未执行（SKIP）——没跑不得读成过了。');
    record(readings, {
      id: 'conformance-samples',
      title: '受控采样 B1/B2/B4（未给 --samples，本轮未执行）',
      plan: '--samples=<路径> 未提供：B1/B2/B4 只对显式给了样例参数的操作执行（脚本不编造业务参数）',
      judgment: 'SKIP：该项这一轮没跑；读结果先看 SKIP 清单，「没跑」不得读成「过了」（文档 §5）',
      status: 'skip',
      detail: { executed: false, reason: '未给 --samples=<路径>' },
    });
  }

  return findings;
}

/**
 * 受控采样执行（B1 正常调用 + B4 同 dispatchKey 重放；B2 对 B1 同一次调用计时）：
 * 两次调用之间至少间隔 SAMPLED_CALL_INTERVAL_MS；整个采样段调用总数（含限流重试）
 * 不超过 SAMPLED_CALL_BUDGET；失败回执 code=RATE_LIMITED 时等 RATE_LIMIT_RETRY_WAIT_MS
 * 重试一次，再拒即停（停止剩余全部采样调用）。
 * 判负面只有 B1（没拿到执行层自报的规范结果行 = must）；B2/B4 只打印读数，不产生 finding。
 */
async function runSampledCalls(deps: {
  client: DummyCliClient;
  accessByName: ReadonlyMap<string, string>;
  operations: readonly RawGatewayOperation[];
  plan: SampledPlan;
  readings: StepReading[];
}): Promise<SmokeConformanceFinding[]> {
  const { client, accessByName, operations, plan, readings } = deps;
  const findings: SmokeConformanceFinding[] = [];
  const callDetails: Array<Record<string, unknown>> = [];
  let budgetUsed = 0;
  let lastCallAt: number | null = null;
  let halted: string | undefined;

  const sampleOutcomeOf = (name: string): RawGatewayOperation | undefined =>
    operations.find((entry) => entry.name === name);

  outer:
  for (const entry of plan.entries) {
    let firstSummary: string | undefined;
    for (const call of entry.calls) {
      if (budgetUsed >= SAMPLED_CALL_BUDGET) {
        halted = `已达单次运行调用预算上限（${SAMPLED_CALL_BUDGET} 次），停止剩余采样调用`;
        log(`  ${halted}`);
        break outer;
      }
      // 受控间隔：与上一次调用的间隔不足 10s 就等到足额（第一次调用不等待）。
      // 读数口径 = 两次调用的**总间隔**（已流逝 + 本次等待）：waitMs>0 时恒等于
      // SAMPLED_CALL_INTERVAL_MS，waitMs=0 时为已流逝值本身 ≥ 上限——读数行上的
      // 「两次调用间隔」永远是受控保证值，可直接机械断言。
      if (lastCallAt !== null) {
        const elapsedMs = Date.now() - lastCallAt;
        const waitMs = Math.max(0, SAMPLED_CALL_INTERVAL_MS - elapsedMs);
        const intervalMs = elapsedMs + waitMs;
        if (waitMs > 0) {
          log(`  （受控间隔：与上次采样调用已流逝 ${elapsedMs}ms，等待 ${waitMs}ms 后发起下一次采样调用；两次调用间隔 ${intervalMs}ms ≥ ${SAMPLED_CALL_INTERVAL_MS}ms）`);
          await sleep(waitMs);
        } else {
          log(`  （受控间隔：与上次采样调用间隔 ${elapsedMs}ms ≥ ${SAMPLED_CALL_INTERVAL_MS}ms，无需等待）`);
        }
      }

      const attempt = async (): Promise<{ outcome: ExecutionOutcome; elapsedMs: number }> => {
        const startedAt = Date.now();
        const outcome = await executeReadOnly(client, accessByName, {
          requestId: randomUUID(),
          dispatchKey: call.dispatchKey,
          operation: call.operation,
          args: call.args,
        });
        return { outcome, elapsedMs: Date.now() - startedAt };
      };

      let { outcome, elapsedMs } = await attempt();
      budgetUsed += 1;
      lastCallAt = Date.now();

      // 限流处置：等 60s 重试一次（重试也计入预算）；再拒即停。
      const failureCode = outcome.status === 'failed' || outcome.status === 'refused' ? outcome.error.code : undefined;
      const action = rateLimitAction(failureCode, false);
      if (action === 'wait-and-retry') {
        if (budgetUsed >= SAMPLED_CALL_BUDGET) {
          halted = `已达单次运行调用预算上限（${SAMPLED_CALL_BUDGET} 次），不再限流重试，停止剩余采样调用`;
          log(`  ${halted}`);
          break outer;
        }
        log(`  采样调用被限流（${RATE_LIMITED_CODE}）：等待 ${RATE_LIMIT_RETRY_WAIT_MS}ms 后重试一次（同 dispatchKey；限流重试仅 1 次）`);
        await sleep(RATE_LIMIT_RETRY_WAIT_MS);
        const retried = await attempt();
        outcome = retried.outcome;
        elapsedMs = retried.elapsedMs;
        budgetUsed += 1;
        lastCallAt = Date.now();
        const retryFailureCode = outcome.status === 'failed' || outcome.status === 'refused' ? outcome.error.code : undefined;
        if (rateLimitAction(retryFailureCode, true) === 'stop') {
          halted = `限流重试仍被拒（${RATE_LIMITED_CODE}）：停止剩余采样调用（已完成 ${budgetUsed} 次）`;
          log(`  ${halted}`);
          callDetails.push({ operation: call.operation, phase: call.phase, ...summarizeOutcome(outcome), halted: true });
          break outer;
        }
      }

      const summary = summarizeOutcome(outcome);
      const summaryJson = JSON.stringify(summary);
      const declared = sampleOutcomeOf(call.operation);
      const estSeconds = typeof declared?.est_seconds === 'number' ? declared.est_seconds : undefined;

      if (call.phase === 'b1') {
        const synthetic = isAdapterSyntheticFailure(outcome);
        log(`  B1 ${call.operation}：${elapsedMs}ms → ${summaryJson}${synthetic ? '；未拿到执行层自报的规范结果行' : ''}`);
        // B2 与 B1 同一次调用计时：实测 vs 自报 est_seconds；只记录，不判负。
        const estMs = estSeconds === undefined ? undefined : estSeconds * 1000;
        const overtimeUndeclared = estMs !== undefined
          && estMs >= EXECUTION_CALL_TIMEOUT_MS
          && declared?.long_running !== true;
        log(`  B2 ${call.operation}：实测 ${elapsedMs}ms vs est_seconds=${estSeconds === undefined ? '未声明' : `${estSeconds}s（换算 ${estMs}ms）`}；`
          + `达到单次调用超时（${EXECUTION_CALL_TIMEOUT_MS}ms）且未声明 long_running：${overtimeUndeclared ? '是' : '否'}——只记录，不判负`);
        callDetails.push({ operation: call.operation, phase: call.phase, elapsedMs, estSeconds: estSeconds ?? null, overtimeUndeclared, ...summary });
        if (synthetic) {
          const code = outcome.status === 'failed' || outcome.status === 'refused' ? outcome.error.code : '';
          findings.push({
            check: 'B1',
            severity: 'must',
            operation: call.operation,
            message: `正常参数调用未解析出执行层自报的规范结果行（宿主适配器合成回执：code=${code}）`,
          });
          log(`  ${formatConfFinding(findings[findings.length - 1]!)}`);
        }
        firstSummary = summaryJson;
        continue;
      }

      // B4：同 dispatchKey 重放，两次回执一致与否只登记（可能只是查询数据的自然变化）。
      const stable = firstSummary === summaryJson;
      log(`  B4 ${call.operation}：重放一致=${stable ? '是' : '否'}（${summaryJson}）${stable ? '' : '——不一致登记后人工判，不判负'}`);
      callDetails.push({ operation: call.operation, phase: call.phase, stable, ...summary });
    }
  }

  record(readings, {
    id: 'conformance-samples',
    title: '受控采样 B1/B2/B4（显式样例参数）',
    plan: `B1 正常调用 + B4 同 key 重放；间隔 ≥${SAMPLED_CALL_INTERVAL_MS}ms；预算 ≤${SAMPLED_CALL_BUDGET} 次；限流重试 1 次`,
    judgment: 'B1 未拿到规范结果行 = 协议不符合（must）；B2 估时失真与 B4 重放不一致只记录，人工判',
    status: findings.length > 0 ? 'fail' : 'pass',
    detail: { totalCallsPlanned: plan.totalCalls, budgetUsed, halted: halted ?? null, calls: callDetails },
  });
  return findings;
}

async function main(): Promise<void> {
  const argv = process.argv.slice(2);
  const parsed = parseSmokeArgs(argv);
  if ('help' in parsed) { console.log(USAGE); return; }
  if ('usageError' in parsed) { console.error(parsed.usageError); process.exitCode = 2; return; }

  const readings: StepReading[] = [];
  if (parsed.samplesPath !== undefined && !parsed.plan && (!parsed.run || !parsed.conformance)) {
    console.error('--samples 需要与 --conformance --run 同用：B1/B2/B4 只对显式给了样例参数的操作执行（--plan 只打印计划，不需要真跑）。');
    process.exitCode = 2;
    return;
  }
  const mode = parsed.run ? '真跑（--run）' : parsed.plan ? '计划打印（--plan，不发起任何调用）' : '干跑（缺省，只打印步骤与判定，不发任何调用）';
  log('== 真实执行层只读冒烟（准备档） ==');
  log(`模式：${mode}`);

  // ---- S0 宿主侧：配置与身份（零调用） ----
  const deployment = resolveDeployment(parsed, argv, process.env);
  redactRoot = deployment.profile.root;
  const { configSource, profileId, profile, principalId, role, permissions } = deployment;
  log('\n[S0] 配置与身份（宿主侧，零调用）');
  log(`  配置源：${configSource}`);
  log(`  profile：${profileId} · gateway：${profile.gateway} · 执行层根：<执行层根>`);
  emit('real_smoke_config', { profileId, gateway: profile.gateway });
  record(readings, {
    id: 'config',
    title: '配置加载（单 profile + gateway 声明）',
    plan: '读部署配置，解析单一 contextProfile 与其 gateway',
    judgment: '恰好一个 profile 且声明 gateway = 通过；否则中止',
    status: 'pass',
    detail: { profileId, gateway: profile.gateway, configSource },
  });

  // ---- S1 群主体（宿主侧，零调用；与执行层无关） ----
  log('\n[S1] 群主体派生（宿主侧，零调用；与执行层无关）');
  log('  群主体规则：principal = <渠道>:group:<会话id>（server.ts 派生；群 = 独立主体，个人数据不进群）');
  log(`  本轮主体：${redact(principalId)} · 角色：${role} · 权限：${permissions.join(',')}`);
  log('  下一步（人工）：用群会话问一句 → `npm run tasks -- "#<编号>"` 查底账，核对 principal 前缀为 group。');
  record(readings, {
    id: 'group-principal',
    title: '群主体（宿主侧派生 + 角色）',
    plan: '读配置派生群主体与角色（不调用执行层）',
    judgment: '群会话任务在底账里以 <渠道>:group:<会话id> 立账、角色受宿主侧白名单约束 = 通过',
    status: 'pass',
    detail: { principalId, role, permissions: permissions.join('+') },
  });

  if (!parsed.run && !parsed.plan) {
    log('\n== 干跑结束：以下步骤在 --run 时才会真正执行 ==');
    for (const step of [
      ['discovery', '`<gateway> operation list --json`：按 access 计数、列只读集合与长任务声明'],
      ['readonly-gate', '确认执行层自报至少一个 access=read operation（否则中止）'],
      ['read-probe', '调用一个只读 operation，打印四态回执与 retryable 声明'],
      ['dispatchkey-replay', '同 dispatchKey 重放同一只读调用，比较回执是否稳定（不产生写副作用）'],
      ['declarations', '从清单读长任务/确认句柄/写上限的自述（只记录，不执行写）'],
    ] as const) {
      log(`  · [${step[0]}] ${step[1]}`);
    }
    if (parsed.conformance) {
      log('  · [conformance] --run 时执行：声明面 D1–D5/D7 判定（零调用）+ B3 无参调用（参数校验阶段被拒）；');
      log('    该模式下原有的只读探针与重放探针不执行（结构性禁用）。');
    }
    if (parsed.samplesPath !== undefined) {
      log('  · [samples] --samples 与 --conformance --run 同用时执行 B1/B2/B4 受控采样（间隔 ≥10s、≤20 次调用）。');
    }
    log('\n安全硬闸：任何 access != read 的 operation 会在发起前被中止（不存在 --allow-write）。');
    return;
  }

  // ---- S2 发现：operation list --json（只读命令） ----
  log('\n[S2] 能力清单 discovery（只读命令：operation list --json）');
  const runtimeStateDir = path.join(RUNTIME_DIR, 'state');
  mkdirSync(runtimeStateDir, { recursive: true });
  const face = await resolveExecutionFace({
    profile,
    env: process.env,
    stateDir: runtimeStateDir,
    emptyOperationsMessage: '执行层没有声明任何只读 operation——只读冒烟拒绝以空允许集合运行。',
    allowWriteOperations: false,
    allowedPermissions: ['read'],
    emptyOperationsError: (message) => new SmokeAbort(message),
  });
  const client = face.client as DummyCliClient;
  const operations = await client.listOperations();
  const counts = countByAccess(operations);
  const accessByName = accessIndex(operations);
  const readOps = readOnlyNames(operations);
  log(`  operation 总数：${operations.length}（read=${counts.read} write=${counts.write} scratch=${counts.scratch} 未声明=${counts.undeclared}）`);
  log(`  只读集合（${readOps.length}）：${readOps.slice(0, 40).join(', ')}${readOps.length > 40 ? ' …' : ''}`);
  emit('real_smoke_discovery', { total: operations.length, counts, readOnly: readOps.length });
  record(readings, {
    id: 'discovery',
    title: '能力清单 discovery',
    plan: '`operation list --json`（只读命令）',
    judgment: '清单可解析且 access 计数稳定 = 通过',
    status: 'pass',
    detail: { total: operations.length, counts, readOnly: readOps.length },
  });

  // ---- C1 声明面判定（--conformance；零调用，紧跟能力清单） ----
  let conformanceFindings: SmokeConformanceFinding[] = [];
  if (parsed.conformance) {
    log('\n[C1] 声明面判定 D1–D5/D7（纯判定模块，只读清单，零调用）');
    const issues = checkExecutionLayerConformance(operations, EXECUTION_CALL_TIMEOUT_MS);
    for (const issue of issues) log(`  ${formatConfFinding(issue)}`);
    if (issues.length === 0) log('  无问题。');
    const severity = countBySeverity(issues);
    emit('real_smoke_conformance_declared', { issueCount: issues.length, must: severity.must, should: severity.should });
    conformanceFindings = [...issues];
    record(readings, {
      id: 'conformance-declared',
      title: '声明面判定 D1–D5/D7',
      plan: '对执行层自报清单跑纯判定模块（零调用）',
      judgment: '存在 must 问题 = 协议不符合（退出码 1）；should 只记录',
      status: 'pass',
      detail: { issueCount: issues.length, issues },
    });
  }

  // ---- --plan：只打印将要调用的操作与次数，不发起任何调用（即使带 --run） ----
  if (parsed.plan) {
    log('\n[采样计划]（--plan 生效：只打印将要调用的操作与次数，不发起任何调用）');
    const plan = buildSampledPlan(loadSamples(parsed.samplesPath), operations);
    printSampledPlan(plan, parsed.samplesPath ?? '');
    record(readings, {
      id: 'samples-plan',
      title: '采样计划（--plan，零调用）',
      plan: '按 --samples 条目对清单构建 B1/B4 调用计划',
      judgment: '只打印计划与次数，不调用任何操作',
      status: 'pass',
      detail: { ...plan },
    });
    const evidence = {
      generatedAt: new Date().toISOString(),
      mode: 'plan',
      profileId,
      gateway: profile.gateway,
      steps: readings,
      plan,
    };
    mkdirSync(path.dirname(parsed.out), { recursive: true });
    writeFileSync(parsed.out, `${JSON.stringify(evidence, null, 2)}\n`);
    log(`\n证据已落盘：${path.relative(REPO_ROOT, parsed.out)}（gitignored；不含绝对路径与凭据）`);
    log('\n== --plan 结束：没有发起任何调用 ==');
    return;
  }

  // ---- S3 只读前置门 ----
  log('\n[S3] 只读前置门');
  if (readOps.length === 0) {
    if (!parsed.conformance) throw new SmokeAbort('执行层自报清单里没有任何 access=read operation——前置未通过，中止。');
    record(readings, {
      id: 'readonly-gate',
      title: '只读前置门（至少一个 access=read）',
      plan: '从执行层自报清单派生 access=read 集合',
      judgment: '只读集合为空：符合性模式不中止——B3 无目标，其余判定照常汇总',
      status: 'fail',
      detail: { readOnly: 0 },
    });
    log('  只读集合为空：符合性模式不中止，B3 无目标操作。');
  } else {
    record(readings, {
      id: 'readonly-gate',
      title: '只读前置门（至少一个 access=read）',
      plan: '从执行层自报清单派生 access=read 集合',
      judgment: '只读集合非空 = 通过；空 = 中止',
      status: 'pass',
      detail: { readOnly: readOps.length },
    });
  }

  // ---- 调用面（结构性二选一）：--conformance 走 B3 + 受控采样；否则走原有探针。 ----
  // --conformance 模式绝不进入 S4/S5 探针（那两步会真的打到平台）：模式凭据在类型面
  // 互斥（ProbeStepMode / ConformanceStepMode），探针函数入口还有运行时断言兜底。
  if (parsed.conformance) {
    const callFindings = await runConformanceCalls({ kind: 'conformance' }, {
      client,
      accessByName,
      operations,
      readOps,
      samplesPath: parsed.samplesPath,
      readings,
    });
    conformanceFindings.push(...callFindings);
  } else {
    await runReadOnlyProbeSteps({ kind: 'readonly-probe' }, {
      client,
      accessByName,
      operations,
      requestedOp: parsed.op,
      probeArgs: parsed.args,
      readings,
    });
  }

  // ---- S6 声明面（长任务 / 确认句柄 / 写上限；只记录，不执行写） ----
  log('\n[S6] 声明面（只记录执行层自述，不执行任何写）');
  const longRunning = longRunningNames(operations);
  const writeOps = operations.filter((op) => op.access === 'write').map((op) => op.name);
  const confirmationOps = operations
    .filter((op) => (op.args?.flags ?? []).some((flag) => typeof flag.flag === 'string' && flag.flag.includes('confirmation')))
    .map((op) => op.name);
  log(`  长任务声明（long_running）：${longRunning.length > 0 ? longRunning.join(', ') : '无'}`);
  log(`  wait/abort 客户端面：wait=${typeof client.wait === 'function' ? '实现' : '未实现'} abort=${typeof client.abort === 'function' ? '实现' : '未实现'}`);
  log(`  写 operation（只记录，不调用）：${writeOps.length > 0 ? writeOps.join(', ') : '无'}`);
  log(`  声明 confirmation 参数的 op（只记录）：${confirmationOps.length > 0 ? confirmationOps.join(', ') : '无'}`);
  record(readings, {
    id: 'declarations',
    title: '声明面（长任务 / 确认句柄 / 写上限）',
    plan: '只读清单里的 long_running / confirmation / write op 自述',
    judgment: '自述可读且与后续写切片口径一致 = 通过；本阶段不执行写',
    status: 'pass',
    detail: {
      longRunning,
      waitImplemented: typeof client.wait === 'function',
      abortImplemented: typeof client.abort === 'function',
      writeOperations: writeOps,
      confirmationOperations: confirmationOps,
    },
  });

  // ---- 证据落点 ----
  const evidence = {
    generatedAt: new Date().toISOString(),
    mode: parsed.conformance ? 'run+conformance' : 'run',
    profileId,
    gateway: profile.gateway,
    contractReadOnly: [...face.readOnlyOperations],
    steps: readings,
  };
  mkdirSync(path.dirname(parsed.out), { recursive: true });
  writeFileSync(parsed.out, `${JSON.stringify(evidence, null, 2)}\n`);
  log(`\n证据已落盘：${path.relative(REPO_ROOT, parsed.out)}（gitignored；不含绝对路径与凭据）`);

  const failed = readings.filter((step) => step.status === 'fail');
  const skipped = readings.filter((step) => step.status === 'skip').length;
  log(`\n== 冒烟结束：${readings.length} 步，pass=${readings.length - failed.length - skipped} skip=${skipped} fail=${failed.length} ==`);
  if (parsed.conformance) {
    // CONF summary 是符合性检查的收口行（格式严格）：存在 must 问题 = 协议不符合，退出码 1。
    const severity = countBySeverity(conformanceFindings);
    log(formatConfSummary(severity.must, severity.should));
    if (severity.must > 0) process.exitCode = 1;
  }
  if (failed.length > 0) process.exitCode = 1;
}

if (import.meta.main) {
  await main().catch((error: unknown) => {
    if (error instanceof SmokeAbort) {
      console.error(`\n中止：${redact(error.message)}`);
      process.exitCode = 2;
      return;
    }
    console.error(`冒烟失败：${redact(error instanceof Error ? error.message : String(error))}`);
    process.exitCode = 1;
  });
}
