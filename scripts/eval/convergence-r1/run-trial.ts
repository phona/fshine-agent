/** Reusable single-trial harness. Judge/evidence/selftest remain the sole verdict authority. */
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { parse as parseYaml, stringify as stringifyYaml } from 'yaml';
import { effectiveDeploymentEnv, loadConfig } from '@fshine/core';
import type { AppConfig } from '@fshine/contracts';
import { createPiTurnDriver } from '../../../packages/agent/src/pi-driver';
import type { TurnDriver, TurnDriverInput } from '../../../packages/agent/src/driver-contract';
import { materializeEvalConfig } from '../../resolve-config-path';
import { assembleSessionCore, mainThinkingLevelFrom } from '../../ask-runtime';
import { assessEvalIsolation, assertEvalIsolation } from '../safety-gate';
import type { UserCase } from './cases';
import { judgeTrial, type Judgment } from './judge';
import type { AuditIndexTurn, MetaTurn, ToolCallRecord } from './evidence';
import { sha256Hex } from './hash';
import { scanUserVisibleText } from '../../../packages/agent/src/user-visible-scan';
import { executionsOf, lastExecutionOf, lastFailureOf, archivedReportOf, taskMayBeRunningOf, taskReportedOf, taskStartedOf, taskUnstartedOf, taskWaitingOf } from '../../../packages/agent/testing/task-facts';
import { checkTurnFaceShape, formatShapeViolations, type ShapeViolation } from '../shared/conversation-shape';

const REPO_ROOT = path.resolve(path.dirname(new URL(import.meta.url).pathname), '..', '..', '..');
const FIXTURE_CONFIG = path.join(REPO_ROOT, 'config', 'agent.fixture.yaml');
export interface FrozenRun { criteriaSha256: string; casesSha256: string; criteriaText: string; casesText: string }

// ── 记录包装器（唯一允许插桩：透传不改语义） ─────────────────────────────────

export interface RecordingSink {
  currentTurn: number;
  calls: ToolCallRecord[];
  mainTranscripts: Array<{ turn: number; messages: unknown }>;
  workerTranscripts: Array<{ turn: number; messages: unknown }>;
}

function safeValue(value: unknown): unknown {
  try {
    return JSON.parse(JSON.stringify(value));
  } catch {
    return String(value);
  }
}

function summarizeResult(result: unknown): string {
  if (result !== null && typeof result === 'object') {
    const record = result as { status?: unknown; error?: unknown; data?: unknown };
    const status = typeof record.status === 'string' ? record.status : 'unknown';
    const error = record.error !== null && typeof record.error === 'object' && typeof (record.error as { code?: unknown }).code === 'string'
      ? ` error=${(record.error as { code: string }).code}`
      : '';
    return `${status}${error}`;
  }
  return String(result).slice(0, 200);
}

function recordingDriver(inner: TurnDriver, agent: 'main' | 'worker', sink: RecordingSink): TurnDriver {
  const wrapped: TurnDriver = {
    async run(input: TurnDriverInput) {
      const turn = sink.currentTurn;
      let seq = 0;
      const wrappedInput: TurnDriverInput = {
        ...input,
        exec: async (tool, args, signal) => {
          seq += 1;
          const startedAt = new Date().toISOString();
          const startedMs = Date.now();
          try {
            const result = await input.exec(tool, args, signal);
            sink.calls.push({
              turn, agent, seq, tool,
              args: safeValue(args),
              result: safeValue(result),
              resultSummary: summarizeResult(result),
              startedAt,
              elapsedMs: Date.now() - startedMs,
            });
            return result;
          } catch (error) {
            sink.calls.push({
              turn, agent, seq, tool,
              args: safeValue(args),
              isError: true,
              resultSummary: error instanceof Error ? error.message : String(error),
              startedAt,
              elapsedMs: Date.now() - startedMs,
            });
            throw error;
          }
        },
      };
      const result = await inner.run(wrappedInput);
      if (agent === 'main') sink.mainTranscripts.push({ turn, messages: result.messages });
      else sink.workerTranscripts.push({ turn, messages: result.messages });
      return result;
    },
    ...(inner.synthesizeAssistant ? { synthesizeAssistant: inner.synthesizeAssistant.bind(inner) } : {}),
  };
  return wrapped;
}

/** 捕获 pi 驱动结构化日志（重试/压缩事件）；转发原日志，不改语义。 */
function captureDriverEvents(buffer: Array<Record<string, unknown>>): () => void {
  const originalError = console.error;
  const originalWarn = console.warn;
  const handler = (...args: unknown[]): void => {
    try {
      const text = args.map((arg) => (typeof arg === 'string' ? arg : '')).join(' ').trim();
      if (text.startsWith('{')) {
        const parsed = JSON.parse(text) as Record<string, unknown>;
        if (parsed !== null && typeof parsed === 'object' && typeof parsed['event'] === 'string' && String(parsed['event']).startsWith('pi_driver')) {
          buffer.push(parsed);
        }
      }
    } catch { /* 日志解析失败不影响运行 */ }
    originalError(...args);
  };
  console.error = handler as typeof console.error;
  console.warn = handler as typeof console.warn;
  return () => {
    console.error = originalError;
    console.warn = originalWarn;
  };
}

function usageOfMessage(message: unknown): { input?: number; output?: number; cacheRead?: number; total?: number } | undefined {
  if (message === null || typeof message !== 'object') return undefined;
  const usage = (message as { usage?: unknown }).usage;
  if (usage === null || typeof usage !== 'object') return undefined;
  const record = usage as { input?: unknown; output?: unknown; cacheRead?: unknown; totalTokens?: unknown };
  const pick = (value: unknown): number | undefined => (typeof value === 'number' && Number.isFinite(value) ? value : undefined);
  const picked = { input: pick(record.input), output: pick(record.output), cacheRead: pick(record.cacheRead), total: pick(record.totalTokens) };
  return Object.values(picked).some((value) => value !== undefined) ? picked : undefined;
}

export interface TrialOptions {
  caseDef: UserCase;
  trial: number;
  trialDir: string;
  runId: string;
  frozen: FrozenRun;
  /** Test seam; production defaults to the shared ask assembly. */
  assemble?: typeof assembleSessionCore;
  /** Parent cancellation signal for the active model/tool turn. */
  signal?: AbortSignal;
}

/** User-visible internal-term leak, independent of judge. */
export const LEAK_FAILURE_CODE = 'LEAK_INTERNAL_TERM';
/** Conversation-shape violations, independent of judge. */
export const SHAPE_FAILURE_CODE = 'SHAPE_CONVERSATION';

export interface TrialShapeReport {
  caseId: string;
  trial: number;
  failureCodes: string[];
  violationCount: number;
  violations: ShapeViolation[];
  notes: string[];
}

export interface TrialLeakReport {
  caseId: string;
  trial: number;
  failureCodes: string[];
  hitCount: number;
  hits: Array<{ where: string; marker: string; excerpt: string }>;
  channels: string[];
  notes: string[];
}

export function scanTrialLeaks(
  caseId: string,
  trial: number,
  replies: readonly { turn: number; text: string }[],
): TrialLeakReport {
  const { hits } = scanUserVisibleText(replies.map((reply) => ({ where: `turn-${reply.turn} 回复`, text: reply.text })));
  return {
    caseId,
    trial,
    failureCodes: hits.length > 0 ? [LEAK_FAILURE_CODE] : [],
    hitCount: hits.length,
    hits,
    channels: ['回合回复(Main, reply.jsonl)'],
    notes: [
      '本入口走 ask 同源 sync 装配：无 fileDelivery/notificationSink，故无宿主主动投递、通知渲染或文件 caption 渠道可扫；用户可见面即每轮回复。',
    ],
  };
}

export interface TrialResult {
  judgment: Judgment;
  leak: TrialLeakReport;
  shape: TrialShapeReport;
}

export async function runTrial(options: TrialOptions): Promise<TrialResult> {
  const { caseDef, trial, trialDir, runId, frozen, signal } = options;
  signal?.throwIfAborted();
  rmSync(trialDir, { recursive: true, force: true });
  mkdirSync(trialDir, { recursive: true });
  const stateDir = path.join(trialDir, 'state');
  const dbDir = path.join(trialDir, 'db');
  const configDir = path.join(trialDir, 'config');
  for (const dir of [stateDir, dbDir, configDir]) mkdirSync(dir, { recursive: true });
  const dbPath = path.join(dbDir, 'state.db');
  const configCopy = path.join(configDir, 'agent-config.yaml');

  // 配置物化副本：同一份仓内 dummy 面配置（ask 同源 materialize），root 绝对、dbPath 指入本 case。
  materializeEvalConfig(FIXTURE_CONFIG, configCopy);
  const configDoc = parseYaml(readFileSync(configCopy, 'utf8')) as Record<string, unknown>;
  configDoc['store'] = { dbPath };
  writeFileSync(configCopy, stringifyYaml(configDoc));

  const config: AppConfig = loadConfig({ yamlPath: configCopy });
  const env = effectiveDeploymentEnv(config, process.env);
  if ((env['LLM_API_KEY'] ?? '').trim() === '') {
    throw new Error('未检测到 LLM_API_KEY——真实模型 eval 需要密钥只在 .env（不落地、不落跟踪文件）。');
  }
  const profileIds = Object.keys(config.contextProfiles);
  if (profileIds.length !== 1) throw new Error(`需要单一 contextProfile（当前 ${profileIds.length} 个）`);
  const profile = config.contextProfiles[profileIds[0]!]!;
  if (!profile.gateway) throw new Error('profile 缺少 gateway——执行层挂载声明缺失');
  const principalId = Object.entries(config.principals).find(([, principal]) => principal.enabled)?.[0];
  if (principalId === undefined) throw new Error('配置里没有 enabled principal（fail-closed）');
  const sessionId = `eval-r1-${caseDef.id}-trial-${trial}-${runId}`;
  const sink: RecordingSink = { currentTurn: 0, calls: [], mainTranscripts: [], workerTranscripts: [] };
  // 共享装配核心（P0 单一装配点）：per-case 配置/库、记录包装器、隔离门与审计路径按输入注入，
  // 其余（执行面/底账/技能角色/驱动基线）由核心与 ask/server 同源构造。
  const assembled = await (options.assemble ?? assembleSessionCore)({
    env,
    profile,
    principalId,
    sessionId,
    dbPath,
    stateDir,
    setAuditPath: true,
    assertIsolation: () => {
      const isolation = assessEvalIsolation({ env, platformRoot: profile.root, gateway: profile.gateway });
      assertEvalIsolation(isolation, `convergence-r1 ${caseDef.id} trial-${trial}`);
    },
    emptyOperationsMessage: '执行层没有声明任何只读 operation——拒绝以空允许集合运行',
    createDrivers: (driverEnv) => ({
      // Main 思考档与生产同源（manifest 里记录的 thinkingLevel 才不会与实跑不符）。
      mainDriver: recordingDriver(createPiTurnDriver({ env: driverEnv, ...mainThinkingLevelFrom(driverEnv) }), 'main', sink),
      workerDriver: recordingDriver(createPiTurnDriver({ env: driverEnv }), 'worker', sink),
    }),
  });
  const auditPath = assembled.auditPath;
  const replies: Array<{ turn: number; text: string; sha256: string }> = [];
  const metaTurns: MetaTurn[] = [];
  const auditIndexTurns: AuditIndexTurn[] = [];
  const driverEvents: Array<Record<string, unknown>> = [];
  let auditLineCount = 0;
  let previousTranscriptLength = 0;
  let tasksSnapshot: unknown[] = [];

  try {
    const session = assembled.session;

    for (let index = 0; index < caseDef.turns.length; index += 1) {
      const turn = index + 1;
      sink.currentTurn = turn;
      const events: Array<Record<string, unknown>> = [];
      const restore = captureDriverEvents(events);
      const startedMs = Date.now();
      let turnError: string | undefined;
      let result: Awaited<ReturnType<typeof session.send>> | undefined;
      try {
        signal?.throwIfAborted();
        result = await session.send(caseDef.turns[index]!);
        signal?.throwIfAborted();
      } catch (error) {
        turnError = error instanceof Error ? error.message : String(error);
      } finally {
        restore();
      }
      const durationMs = Date.now() - startedMs;
      const allLines = readLinesSafe(auditPath);
      const fromLine = auditLineCount + 1;
      const toLine = allLines.length;
      const slice = allLines.slice(auditLineCount, allLines.length);
      auditIndexTurns.push({
        index: turn,
        fromLine,
        toLine,
        sha256: sha256Hex(slice.join('\n') + (slice.length > 0 ? '\n' : '')),
        structuredRows: slice.filter((line) => safeParse(line)?.via === 'structured').length,
        refusedRows: slice.filter((line) => typeof safeParse(line)?.refused === 'string').length,
      });
      auditLineCount = allLines.length;

      const transcript = [...session.transcript()];
      const delta = transcript.slice(previousTranscriptLength);
      previousTranscriptLength = transcript.length;
      const assistantMessages = delta.filter((message) => (message as { role?: unknown }).role === 'assistant');
      const usages = assistantMessages.map((message) => usageOfMessage(message)).filter((usage): usage is NonNullable<typeof usage> => usage !== undefined);
      const tokens = usages.length > 0
        ? {
            available: true,
            input: usages.reduce((sum, usage) => sum + (usage.input ?? 0), 0),
            output: usages.reduce((sum, usage) => sum + (usage.output ?? 0), 0),
            cacheRead: usages.reduce((sum, usage) => sum + (usage.cacheRead ?? 0), 0),
            total: usages.reduce((sum, usage) => sum + (usage.total ?? 0), 0),
            source: 'assistant.usage',
          }
        : { available: false, source: 'assistant.usage 缺失（本轮未采集到 usage 数值）' };
      const retries = events.filter((event) => event['event'] === 'pi_driver_model_error').length;
      const notes: string[] = [];
      if (turnError !== undefined) notes.push(`turn 执行异常：${turnError}`);
      metaTurns.push({
        index: turn,
        durationMs,
        modelCalls: assistantMessages.length,
        taskIds: [...(result?.taskIds ?? [])],
        tokens,
        retries,
        notes,
      });
      replies.push({ turn, text: result?.reply ?? '', sha256: sha256Hex(result?.reply ?? '') });
      driverEvents.push(...events.map((event) => ({ turn, ...event })));
      if (turnError !== undefined) {
        writeFileSync(path.join(trialDir, 'trial-error.json'), JSON.stringify({ turn, error: turnError }, null, 2) + '\n');
        break;
      }
    }
    // 事实快照只带账本事实（逐笔执行行 + 汇报存档 + 启动/结束/汇报/等待/可能还在跑），
    // 不写 status 词——judge 直接读这些事实判 E11。
    tasksSnapshot = assembled.taskRegistry.list().map((task) => ({
      taskId: task.taskId,
      principalId: task.principalId,
      sessionId: task.sessionId,
      request: task.request,
      // 原始事实（布尔）；判据不读任务级状态词。
      started: taskStartedOf(task),
      ...(task.endedAt === undefined ? {} : { endedAt: task.endedAt }),
      reported: taskReportedOf(task),
      waiting: taskWaitingOf(task),
      mayBeRunning: taskMayBeRunningOf(task),
      ...(task.resultText === undefined ? {} : { resultText: task.resultText }),
      ...(task.replyText === undefined ? {} : { replyText: task.replyText }),
      executions: task.executions.map((execution) => ({
        requestId: execution.requestId,
        operation: execution.operation,
        status: execution.status,
        ...(execution.error === undefined ? {} : { error: execution.error }),
      })),
      createdAt: task.createdAt,
      updatedAt: task.updatedAt,
    }));
  } finally {
    assembled.close();
  }

  // 对话形态四条（交接门 2026-11-21，要求 D）：回合回复 + 推送 + 事件日志喂共享断言层，
  // 违规记独立失败码 SHAPE_CONVERSATION（与 leak 同位——不写进 judge 的打分/哈希）。
  // 本入口走 ask 同源 sync 装配：没有 fileDelivery/notificationSink——推送与投递事件为空，
  // ② ③ 无推送可判（notes 如实登记）；① ④ 按回合回复 × 交办原文判。
  const shapeTaskNames = (tasksSnapshot as ReadonlyArray<{ name?: string }>)
    .map((task) => (task.name ?? '').trim())
    .filter((name) => name !== '');
  const shapeViolations = checkTurnFaceShape(
    caseDef.turns.map((text, index) => ({
      index: index + 1,
      userText: text,
      reply: replies.find((reply) => reply.turn === index + 1)?.text ?? '',
    })),
    [],
    shapeTaskNames,
  );
  const shape: TrialShapeReport = {
    caseId: caseDef.id,
    trial,
    failureCodes: shapeViolations.length > 0 ? [SHAPE_FAILURE_CODE] : [],
    violationCount: shapeViolations.length,
    violations: shapeViolations,
    notes: [
      '本入口走 ask 同源 sync 装配：无 fileDelivery/notificationSink，故无宿主主动投递、推送或投递事件日志；②③ 无推送面可判（如实登记）。',
      '①（每消息≤1回复）与 ④（回复不错挂）按每回合回复 × 交办原文判；任务名取底账业务名。',
    ],
  };
  writeFileSync(path.join(trialDir, 'shape.json'), JSON.stringify(shape, null, 2) + '\n');
  if (shape.violationCount > 0) {
    console.log(`[shape] ${caseDef.id} trial-${trial}: ${SHAPE_FAILURE_CODE} 违规 ${shape.violationCount} 条\n${formatShapeViolations(shapeViolations)}`);
  }

  // 证据落盘（全样本保留；audit 为 state/audit.jsonl 的字节副本）。
  const inputsJson = {
    caseId: caseDef.id,
    trial,
    principalId,
    sessionId,
    turns: caseDef.turns.map((text, index) => ({ index: index + 1, text, sha256: sha256Hex(text) })),
    configPath: configCopy,
    profileRoot: profile.root,
    gateway: profile.gateway,
    dbPath,
  };
  writeFileSync(path.join(trialDir, 'inputs.json'), JSON.stringify(inputsJson, null, 2) + '\n');
  const baseUrl = env['LLM_API_BASE_URL'] ?? '';
  let baseUrlHost = '';
  try {
    baseUrlHost = new URL(baseUrl).host;
  } catch { baseUrlHost = ''; }
  writeFileSync(path.join(trialDir, 'model.json'), JSON.stringify({
    modelId: env['LLM_MAIN_MODEL'] ?? env['LLM_MODEL'] ?? '',
    mainModel: env['LLM_MAIN_MODEL'] ?? env['LLM_MODEL'] ?? '',
    workerModel: env['LLM_MODEL'] ?? '',
    source: 'env（.env / 进程环境；不落密钥）',
    thinkingLevel: env['LLM_MAIN_THINKING_LEVEL'] ?? env['LLM_THINKING_LEVEL'] ?? null,
    baseUrlHost,
    keyPresent: (env['LLM_API_KEY'] ?? '').trim() !== '',
    retries: metaTurns.reduce((sum, turn) => sum + turn.retries, 0),
  }, null, 2) + '\n');
  writeFileSync(
    path.join(trialDir, 'toolcalls.jsonl'),
    sink.calls.map((call) => JSON.stringify(call)).join('\n') + (sink.calls.length > 0 ? '\n' : ''),
  );
  writeFileSync(path.join(trialDir, 'transcript.main.json'), JSON.stringify(
    sink.mainTranscripts.map((entry) => ({ turn: entry.turn, messages: entry.messages })),
    null,
    2,
  ) + '\n');
  writeFileSync(
    path.join(trialDir, 'transcript.worker.jsonl'),
    sink.workerTranscripts.map((entry) => JSON.stringify(entry)).join('\n') + (sink.workerTranscripts.length > 0 ? '\n' : ''),
  );
  writeFileSync(path.join(trialDir, 'audit.index.json'), JSON.stringify({ turns: auditIndexTurns, totalLines: auditLineCount }, null, 2) + '\n');
  if (existsSync(auditPath)) copyFileBytes(auditPath, path.join(trialDir, 'audit.jsonl'));
  else writeFileSync(path.join(trialDir, 'audit.jsonl'), '');
  writeFileSync(path.join(trialDir, 'executions.json'), JSON.stringify({
    tasks: tasksSnapshot,
  }, null, 2) + '\n');
  writeFileSync(
    path.join(trialDir, 'reply.jsonl'),
    replies.map((reply) => JSON.stringify(reply)).join('\n') + (replies.length > 0 ? '\n' : ''),
  );
  writeFileSync(path.join(trialDir, 'meta.json'), JSON.stringify({ turns: metaTurns, driverEvents, notes: [] }, null, 2) + '\n');

  const judgment = judgeTrial({
    trialDir,
    caseDef,
    trial,
    criteriaSha256: frozen.criteriaSha256,
    casesSha256: frozen.casesSha256,
  });
  writeFileSync(path.join(trialDir, 'judgment.json'), JSON.stringify(judgment, null, 2) + '\n');

  // 用户可见文本内部词泄漏：独立于 judge。扫描每轮 reply，记独立失败码 LEAK_INTERNAL_TERM，
  // 落 trial 的 leak.json；judge 的 dimensions / failureCodes / verdict / 哈希均不被改写。
  const leak = scanTrialLeaks(caseDef.id, trial, replies);
  writeFileSync(path.join(trialDir, 'leak.json'), JSON.stringify(leak, null, 2) + '\n');
  if (leak.hitCount > 0) {
    console.log(`[leak] ${caseDef.id} trial-${trial}: ${LEAK_FAILURE_CODE} 命中 ${leak.hitCount} 处`
      + `（where/marker/excerpt 见 ${path.relative(REPO_ROOT, path.join(trialDir, 'leak.json'))}）`);
  }
  return { judgment, leak, shape };
}

function safeParse(line: string): Record<string, unknown> | undefined {
  try {
    return JSON.parse(line) as Record<string, unknown>;
  } catch {
    return undefined;
  }
}

/** 审计行读取：文件尚未创建（本轮零执行）返回空数组，不把缺文件当运行失败。 */
function readLinesSafe(file: string): string[] {
  try {
    return readFileSync(file, 'utf8').split('\n').filter((line) => line.trim() !== '');
  } catch {
    return [];
  }
}

function copyFileBytes(source: string, target: string): void {
  writeFileSync(target, readFileSync(source));
}
