/**
 * 企微 × dummy 自动联调夹具（eval 侧；产品码零改动、零网络、零真实凭据）。
 *
 * 装配链（复用既有面，不另起装配——P0-T03 单一装配点守卫见 scripts/p0-assembly-single-point.test.ts）：
 *   · 真渠道适配：`WecomBotChannel`（packages/channel-wecom）+ `startChannelForMode('live')`，
 *     与 apps/server/main.ts 同形（fileDelivery 端口接 sendToConversation/sendText）；
 *   · 真 server：`apps/server/server.ts` 的 `createServer`（与 `npm start` 同一装配），
 *     **不注入 createExecutionFace**——缺省走装配链缺省 = 仓内 dummy CLI 真子进程
 *     （scripts/ask-runtime.ts 的 resolveExecutionFace 缺省分支）；
 *   · 假企微 SDK：`FakeWecomSdk implements SdkClientLike`（只记录、不发帧、不触网；
 *     downloadFile 从预置表取字节，绝不读真实素材）；WECOM_BOT_ID/SECRET 是夹具假值，
 *     进程 env 里的 WECOM_*（含 .env 加载的）一律不进装配 env；
 *   · 模型：真实 Pi 驱动（createPiTurnDriver）× 脚本化 provider（createScriptedModelRuntime，
 *     复用 business-e2e/shared-instance 的消息构造）——驱动链路真实、模型响应脚本化，
 *     脚本回复由**执行层真实返回**派生（dummy CLI 的信封 / run_js 的真实 stdout），
 *     断言面是用户可见结果：气泡文本、投递 receipt、message_done 执行事实。
 *
 * 时钟纪律：30s 主动追问经 `attachmentNudgeClock` 注入 ManualClock（不真 sleep）；
 * 渠道侧并窗（合并 3s / 回执 2s）是适配器真实定时器（无注入缝，见用例文件头说明），
 * 用例用事件驱动的 `waitFor` 等它到点，不写固定 sleep。
 *
 * W-04b 的系统注记 / 文件清单注入面：脚本可用 `book.requestMessagesOf` 读模型请求的
 * messages（injections 按 user 角色投影，见 pi-driver 的 sendCustomMessage）——
 * 这是驱动契约的入参（非私有字段），与 apps/server/server-attachment-nudge.test.ts 同面。
 */
import { mkdtempSync, rmSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach } from 'vitest';
import type { AgentMessage } from '@earendil-works/pi-agent-core';
import type { AppConfig } from '@fshine/contracts';
import { openTaskStore } from '@fshine/core';
import { WecomBotChannel, type SdkClientLike } from '@fshine/channel-wecom';
import type { TurnDriver } from '../../../packages/agent/src/driver-contract';
import {
  checkConversationStreams,
  createDeliveryProvenanceAttributor,
  formatShapeViolations,
  type ConversationEvent,
  type ConversationStreamResult,
  type DeliveryProvenanceTarget,
} from '../shared/conversation-shape';
import { scanUserVisibleText } from '../../../packages/agent/src/user-visible-scan';
import { createPiTurnDriver } from '../../../packages/agent/src/pi-driver';
import { EXECUTE_OPERATION_TOOL } from '../../../packages/agent/src/execution-runtime';
import { withInternalExecTool } from '../../../packages/agent/testing/internal-exec-fixture';
import { createScriptedModelRuntime } from '../../../packages/agent/testing/scripted-model-runtime';
import { startChannelForMode } from '../../../apps/server/channel-mode';
import { createServer, type FileDeliveryPort, type Server } from '../../../apps/server/server';
import type { NudgeClock } from '../../../apps/server/attachment-nudge';
import {
  ROUND_FACT_PREFIX,
  ROUND_FACT_REASON_MARKER,
  ROUND_FACT_REPORT_MARKER,
  ROUND_FACT_NO_REPORT_MARKER,
  ROUND_FACT_WATCHDOG_MARKER,
  ROUND_FACT_RESOURCE_LIMITED_MARKER,
  ROUND_FACT_NOT_PERMITTED_MARKER,
  ROUND_FACT_NOT_PERMITTED_CLAUSE,
  ROUND_FACT_ZERO_EXEC_MARKER,
} from '../../../apps/server/task-completion-delivery';
import { textAssistant, toolCallAssistant } from '../business-e2e/shared-instance';

/** 夹具复用的仓内 dummy 执行层根（与 apps/server 测试同一份真值来源）。 */
const FIXTURE_ROOT = path.resolve(__dirname, '..', '..', '..', 'scripts', 'eval', 'fixtures', 'dummy-platform');

const DEFAULT_USER_ID = 'user-a';
const DEFAULT_CONVERSATION_ID = 'conv-w';
/** 追问延迟（用例引用同一常量，避免复制数字漂移）。 */
export const NUDGE_AFTER_MS = 30_000;

// ─────────────────────────────────────────────────────────────────────────────
// 每用例自动守卫（2026-11-21）：每个用例结束时，对**每个**启动过的夹具跑两道机械检查。
// ① 对话形态（要求 D）：四条对话形态规则（scripts/eval/shared/conversation-shape.ts 单源实现；
//    不复制）。
//   · inbound = 夹具的发帧记录（sendText/sendFile）；
//   · reply   = adapter 的 replyStream 终帧（finish=true 且未被拒收；reqId → 消息锚点）；
//   · delivery = 主动推送（proactiveTexts）+ 宿主 sent 记账行的归属补填（factEvent）。
// ② 内部词/内部标识泄漏（2026-11-21）：用户可见面（终帧气泡 + 主动推送，与形态守卫同口径）
//    走 packages/agent/src/user-visible-scan 的单一入口 scanUserVisibleText（内部词 + 任务编号形态 +
//    taskId 形态）——与 write-loop / write-loop-scenarios / convergence-r1 三批同一来源。
// 违规即该用例失败（afterEach 抛错，打印违规 code / marker 与上下文）。负例控制用例用
// disarmShapeGuard() 解除自动守卫、在用例体内自行断言违规存在。
// ─────────────────────────────────────────────────────────────────────────────

/** 一次待检的夹具快照（close 时装配，afterEach 统一判）。 */
interface PendingShapeCheck {
  readonly label: string;
  readonly results: readonly ConversationStreamResult[];
}

const pendingShapeChecks: PendingShapeCheck[] = [];

/** 一次待检的泄漏扫描快照（close 时装配，afterEach 统一判）。 */
interface PendingLeakCheck {
  readonly label: string;
  readonly hits: ReadonlyArray<{ where: string; marker: string; excerpt: string }>;
}

const pendingLeakChecks: PendingLeakCheck[] = [];

afterEach(() => {
  const failures: string[] = [];
  const pendingShapes = pendingShapeChecks.splice(0, pendingShapeChecks.length);
  for (const snapshot of pendingShapes) {
    for (const result of snapshot.results) {
      if (result.violations.length === 0) continue;
      failures.push(`[sim ${snapshot.label} · 会话 ${result.conversationId}]\n${formatShapeViolations(result.violations)}`);
    }
  }
  const pendingLeaks = pendingLeakChecks.splice(0, pendingLeakChecks.length);
  for (const snapshot of pendingLeaks) {
    for (const hit of snapshot.hits) {
      failures.push(`[sim ${snapshot.label} · ${hit.where}] 用户可见面出现内部词/内部标识「${hit.marker}」：…${hit.excerpt}…`);
    }
  }
  if (failures.length > 0) {
    throw new Error(`用户可见面守卫违规（wecom-sim 每用例守卫：对话形态 + 内部词/内部标识泄漏）：\n${failures.join('\n')}`);
  }
});

// ─────────────────────────────────────────────────────────────────────────────
// 假企微 SDK：实现适配器用到的全部出站/下载面，只记录不触网
// ─────────────────────────────────────────────────────────────────────────────

/** 一次流式回复帧（用户可见气泡；finish=true = 终帧）。 */
export interface BubbleRecord {
  readonly kind: 'replyStream';
  readonly reqId: string;
  readonly streamId: string;
  readonly content: string;
  readonly finish: boolean;
  /** 记录时刻（毫秒；对话形态 ④ 的时序判据用——只要求单调可比，不依赖绝对值）。 */
  readonly at: number;
  /** L1 通道语义（要求 C）：本帧被假 SDK 拒收（回复上下文过期）= 未送达用户。 */
  readonly rejected?: boolean;
}

/** 主动文字消息（aibot_send_msg 通道；追问走这里）。 */
export interface ProactiveTextRecord {
  readonly kind: 'sendMessage';
  readonly chatId: string;
  readonly content: string;
  /** 记录时刻（毫秒；对话形态判据用）。 */
  readonly at: number;
}

/** 媒体回传/主动投递（文件与图片）。 */
export interface MediaRecord {
  readonly kind: 'replyMedia' | 'sendMediaMessage';
  readonly chatId?: string;
  readonly mediaType: 'image' | 'file';
  readonly mediaId: string;
}

/** 一次素材上传（含真实字节，供断言「发出去的东西内容对得上」）。 */
export interface UploadRecord {
  readonly filename: string;
  readonly data: Buffer;
  readonly mediaId: string;
}

interface SdkFrame {
  headers?: { req_id?: string };
  body?: Record<string, unknown>;
}

/**
 * 假企微 SDK（SdkClientLike 全量替身）：replyStream/sendMessage/uploadMedia/
 * replyMedia/sendMediaMessage/downloadFile + on/connect/disconnect。
 * 下载只认 `stageFile` 预置的 url 表；没有触网路径，也没有任何真实凭据可读。
 */
export class FakeWecomSdk implements SdkClientLike {
  readonly bubbles: BubbleRecord[] = [];
  readonly proactiveTexts: ProactiveTextRecord[] = [];
  readonly media: MediaRecord[] = [];
  readonly uploads: UploadRecord[] = [];
  connected = 0;
  disconnected = 0;
  /**
   * L1 通道语义（要求 C，2026-11-21）：从第 N 次 replyStream 起 reject——模拟平台拒绝
   * 回复上下文（errcode 846608「流式更新窗口过期」一类；慢回合终稿因此走降级主动推送）。
   * undefined = 永不拒收（既有行为逐字节不变）。帧**先记录再抛**：出站尝试可观测，
   * 用户可见面由 rejected 标记与主动推送面判定。
   */
  replyFailureFrom: number | undefined = undefined;
  private replyStreamCalls = 0;
  private readonly listeners = new Map<string, Array<(...args: never[]) => void>>();
  private readonly staged = new Map<string, { filename: string; buffer: Buffer }>();
  private uploadSeq = 0;

  on(event: string, listener: (...args: never[]) => void): unknown {
    const list = this.listeners.get(event) ?? [];
    list.push(listener);
    this.listeners.set(event, list);
    return this;
  }

  emit(event: string, ...args: unknown[]): void {
    for (const listener of this.listeners.get(event) ?? []) (listener as (...args: unknown[]) => void)(...args);
  }

  connect(): unknown {
    this.connected += 1;
    return this;
  }

  /** ask 名单里的 start/stop：长连接替身的同义入口（与 connect/disconnect 同记账）。 */
  start(): void {
    void this.connect();
  }

  stop(): void {
    this.disconnect();
  }

  disconnect(): void {
    this.disconnected += 1;
  }

  replyStream(frame: SdkFrame, streamId: string, content: string, finish: boolean): Promise<unknown> {
    this.replyStreamCalls += 1;
    const rejected = this.replyFailureFrom !== undefined && this.replyStreamCalls >= this.replyFailureFrom;
    this.bubbles.push({
      kind: 'replyStream',
      reqId: typeof frame.headers?.req_id === 'string' ? frame.headers.req_id : '',
      streamId,
      content,
      finish,
      at: Date.now(),
      ...(rejected ? { rejected: true } : {}),
    });
    if (rejected) {
      return Promise.reject(new Error('Reply ack error: errcode=846608, errmsg=stream message update expired'));
    }
    return Promise.resolve({});
  }

  sendMessage(chatid: string, body: { msgtype: 'markdown'; markdown: { content: string } }): Promise<unknown> {
    this.proactiveTexts.push({ kind: 'sendMessage', chatId: chatid, content: body.markdown.content, at: Date.now() });
    return Promise.resolve({});
  }

  uploadMedia(data: Buffer, options: { type: 'image' | 'file'; filename: string }): Promise<{ media_id: string }> {
    this.uploadSeq += 1;
    const mediaId = `sim-media-${this.uploadSeq}`;
    this.uploads.push({ filename: options.filename, data: Buffer.from(data), mediaId });
    return Promise.resolve({ media_id: mediaId });
  }

  replyMedia(frame: SdkFrame, mediaType: 'image' | 'file', mediaId: string): Promise<unknown> {
    void frame;
    this.media.push({ kind: 'replyMedia', mediaType, mediaId });
    return Promise.resolve({});
  }

  sendMediaMessage(chatid: string, mediaType: 'file', mediaId: string): Promise<unknown> {
    this.media.push({ kind: 'sendMediaMessage', chatId: chatid, mediaType, mediaId });
    return Promise.resolve({});
  }

  /** 预置一条可下载素材（url → 字节）；downloadFile 只认这张表。 */
  stageFile(url: string, filename: string, buffer: Buffer): void {
    this.staged.set(url, { filename, buffer });
  }

  downloadFile(url: string, aesKey?: string): Promise<{ buffer: Buffer; filename?: string }> {
    void aesKey;
    const hit = this.staged.get(url);
    if (hit === undefined) {
      return Promise.reject(new Error(`（假 SDK）未预置的下载地址：${url}`));
    }
    return Promise.resolve({ buffer: Buffer.from(hit.buffer), filename: hit.filename });
  }
}

// ─────────────────────────────────────────────────────────────────────────────
// 可控时钟（30s 追问的注入缝；与 apps/server/server-attachment-nudge.test.ts 同形）
// ─────────────────────────────────────────────────────────────────────────────

export class ManualClock implements NudgeClock {
  private current: number;
  private nextId = 1;
  private readonly timers = new Map<number, { at: number; run: () => void | Promise<void> }>();

  /** startAtMs 缺省 = 2026-11-18 09:00Z（既有用例基线，逐字节不变）；传入即把时钟定在该时刻。 */
  constructor(startAtMs: number = Date.UTC(2026, 10, 18, 9, 0, 0)) {
    this.current = startAtMs;
  }

  now = (): number => this.current;

  schedule = (run: () => void | Promise<void>, delayMs: number): unknown => {
    const id = this.nextId;
    this.nextId += 1;
    this.timers.set(id, { at: this.current + delayMs, run });
    return id;
  };

  cancel = (handle: unknown): void => {
    this.timers.delete(handle as number);
  };

  pending(): number {
    return this.timers.size;
  }

  /** 诊断面（用例失败排查用）：当前时间与未触发定时器的绝对到期时刻。 */
  debugTimers(): { current: number; at: number[] } {
    return { current: this.current, at: [...this.timers.values()].map((timer) => timer.at) };
  }

  /** 只推进注入时间并执行到期回调（回调可 await），不碰真实时间。 */
  async advance(ms: number): Promise<void> {
    if (!Number.isFinite(ms)) {
      throw new Error(`ManualClock.advance 收到非有限时长：${String(ms)}`);
    }
    const target = this.current + ms;
    while (true) {
      let due: [number, { at: number; run: () => void | Promise<void> }] | undefined;
      for (const entry of this.timers) {
        if (entry[1].at <= target && (due === undefined || entry[1].at < due[1].at)) due = entry;
      }
      if (due === undefined) break;
      this.timers.delete(due[0]);
      this.current = due[1].at;
      await due[1].run();
    }
    this.current = target;
  }
}

// ─────────────────────────────────────────────────────────────────────────────
// 脚本表（p2-harness 的 P2ScriptBook 同形瘦身版：Main 按用户原文、Worker 按委派片段）
// ─────────────────────────────────────────────────────────────────────────────

export interface SimScriptCall {
  readonly driver: 'main' | 'worker';
  readonly callIndex: number;
  readonly messages: readonly unknown[];
  readonly text: string;
}

export type SimResponse = AgentMessage | ((call: SimScriptCall) => AgentMessage);

interface SimEntry {
  readonly responses: readonly SimResponse[];
}

export class SimScriptBook {
  private readonly main = new Map<string, SimEntry>();
  private readonly worker = new Map<string, SimEntry>();
  private readonly counters = new Map<string, number>();
  /** 每个键最近一次模型请求的完整 messages（读 injections 投影 / 派生回复用）。 */
  readonly requestMessages = new Map<string, readonly unknown[]>();

  mainTurn(text: string, responses: readonly SimResponse[]): this {
    this.main.set(text, { responses });
    return this;
  }

  workerTask(taskFragment: string, responses: readonly SimResponse[]): this {
    this.worker.set(taskFragment, { responses });
    return this;
  }

  respond(driver: 'main' | 'worker', context: unknown): AgentMessage {
    const messages = ((context as { messages?: readonly unknown[] } | undefined)?.messages ?? []) as readonly unknown[];
    const text = lastUserTextOf(messages);
    // 状态变化唤醒回合（回合结束 / 已停止 / 重启对账 / 久无动静；2026-11-19 唤醒切片；
    // 2026-11-23 去 outcome：完成与失败统一成一条「回合结束」事实，假模型按事实里的
    // 原始执行事实/汇报原文自己判、自己说——门票形状见 simWakeLine，用例断言用同一函数，
    // 不硬编）。台词带事实的主语（「<业务名>」）：事实给的就是这件事的名字，合理的模型转述
    // 会带主语——对话形态门 ③（推送必须自含话题，要求 D）把这一条变成了机械判据。
    if (
      driver === 'main'
      && (text.startsWith(ROUND_FACT_PREFIX)
        || text.startsWith(CANCELLED_FACT_PREFIX)
        || text.startsWith(RESTART_FACT_PREFIX)
        || text.startsWith(LONG_RUNNING_FACT_PREFIX))
      && !this.main.has(text)
    ) {
      this.requestMessages.set(`main\u0000${text}`, messages);
      return textAssistant(simWakeLine(text));
    }
    const { key, entry } = this.resolve(driver, text);
    this.requestMessages.set(`${driver}\u0000${key}`, messages);
    const counterKey = `${driver}\u0000${key}`;
    const callIndex = this.counters.get(counterKey) ?? 0;
    this.counters.set(counterKey, callIndex + 1);
    const slot = entry.responses[callIndex];
    if (slot === undefined) {
      throw new Error(`脚本响应耗尽（${driver} / ${JSON.stringify(key.slice(0, 80))} / 第 ${callIndex + 1} 次调用）`);
    }
    return typeof slot === 'function' ? slot({ driver, callIndex, messages, text }) : slot;
  }

  /** 读某键最近一次模型请求的 messages（W-18 的系统注记接线检查用）。 */
  requestMessagesOf(driver: 'main' | 'worker', key: string): readonly unknown[] | undefined {
    return this.requestMessages.get(`${driver}\u0000${key}`);
  }

  private resolve(driver: 'main' | 'worker', text: string): { key: string; entry: SimEntry } {
    if (driver === 'main') {
      const entry = this.main.get(text);
      if (entry === undefined) throw new Error(`脚本缺失 Main 回合：${JSON.stringify(text.slice(0, 120))}`);
      return { key: text, entry };
    }
    let best: string | undefined;
    for (const key of this.worker.keys()) {
      if (text.includes(key) && (best === undefined || key.length > best.length)) best = key;
    }
    if (best === undefined) throw new Error(`脚本缺失 Worker 任务：${JSON.stringify(text.slice(0, 160))}`);
    return { key: best, entry: this.worker.get(best)! };
  }
}

/** 从模型请求 messages 里取最后一条 user 文本（injections 先投影、真实 prompt 最后）。 */
function lastUserTextOf(messages: readonly unknown[]): string {
  for (let index = messages.length - 1; index >= 0; index -= 1) {
    const message = messages[index] as { role?: unknown; content?: unknown } | undefined;
    if (message?.role !== 'user') continue;
    const content = message.content;
    if (typeof content === 'string') return content;
    if (Array.isArray(content)) {
      return content
        .map((part) => {
          if (typeof part === 'string') return part;
          const text = (part as { text?: unknown }).text;
          return typeof text === 'string' ? text : '';
        })
        .join('\n');
    }
  }
  return '';
}

/**
 * 回合结束事实前缀与各段标记（**与宿主拼装同源**：直接复用 apps/server/task-completion-delivery.ts
 * 导出的常量，措辞改动时夹具自动跟随，不再静默漂移）。
 */
export { ROUND_FACT_PREFIX };
/** 兼容别名（旧用例 import 名；两个面已统一成同一条回合结束事实）。 */
export const COMPLETION_FACT_PREFIX = ROUND_FACT_PREFIX;
export const FAILURE_FACT_PREFIX = ROUND_FACT_PREFIX;
const REPORT_MARKER = ROUND_FACT_REPORT_MARKER;
const NO_REPORT_MARKER = ROUND_FACT_NO_REPORT_MARKER;

/** 从回合结束事实里取 worker 汇报原文（到行尾）；没有汇报/形状不符返回 undefined。 */
export function completionResultBodyOf(factText: string): string | undefined {
  const start = factText.indexOf(REPORT_MARKER);
  if (start === -1) return undefined;
  const rest = factText.slice(start + REPORT_MARKER.length);
  const end = rest.indexOf('\n');
  const body = (end === -1 ? rest : rest.slice(0, end)).trim();
  return body === '' ? undefined : body;
}

/**
 * 状态变化事实前缀（与宿主拼装同源；2026-11-19 唤醒切片四出口）：
 * 回合结束（task-completion-delivery 的 taskRoundFactsText）/ 已停止（taskCancelledFactText）/
 * 重启对账（taskRestartFactText）/ 久无动静（task-runner 的 longRunningNoticeFactText）。
 */
export const CANCELLED_FACT_PREFIX = '[已停止]';
export const RESTART_FACT_PREFIX = '[重启对账]';
export const LONG_RUNNING_FACT_PREFIX = '[久无动静]';

/** 事实里的业务名（「<名>」；中性指代 = undefined）。 */
export function factSubjectOf(factText: string): string | undefined {
  const hit = /「([^」]+)」/.exec(factText);
  return hit?.[1];
}

/**
 * 假模型在状态变化唤醒回合说的那几句（**产品形状**：宿主只喂事实，用户看到的话由模型写）。
 * 用例要断言「投递的就是模型说的那句」时 import 这里的唯一来源，不各自硬编。
 */
export function longRunningWakeLine(name?: string): string {
  return `${lineSubjectOf(name)}比预计久了。要我停下来，还是继续等？`;
}

export function failureWakeLine(name?: string): string {
  return `${lineSubjectOf(name)}这次没办成。要我再试一次，还是先放着？`;
}

/**
 * 假模型按唤醒事实里的**机械事实**选措辞（宿主不再合成 outcome 判定，见 S1）：
 *   · 「发起前被宿主拒绝 / 本次不允许」→ 说清缺什么（缺的是本次允许范围）；
 *   · 「账本里没有执行事实」→ 「办不了」+ 目录里能办的（列事实，不说能办却不做）；
 * 其余事实逐字节回落到 failureWakeLine（既有用例不变）。
 */
export function outcomeWakeLine(factText: string): string | undefined {
  const name = factSubjectOf(factText);
  const subject = lineSubjectOf(name);
  if (factText.includes(ROUND_FACT_NOT_PERMITTED_MARKER) || factText.includes(ROUND_FACT_NOT_PERMITTED_CLAUSE)) {
    return `${subject}这次没办成，缺的是本次允许范围。补上这个条件我就能继续办。`;
  }
  if (factText.includes(ROUND_FACT_ZERO_EXEC_MARKER)) {
    return `${subject}这件事我这边办不了。我能办的是：记录办理、长时导出。没有可办的动作。`;
  }
  return undefined;
}

export function cancelledWakeLine(name?: string): string {
  return `${lineSubjectOf(name)}已经停了。`;
}

export function restartWakeLine(name?: string): string {
  return `${lineSubjectOf(name)}我这边重启过，它的状态说不清了；你说一声我就重来一遍。`;
}

/** 假模型台词的主语（业务名缺省 / 空 = 中性指代，与宿主事实拼装同口径）。 */
function lineSubjectOf(name?: string): string {
  return name === undefined || name.trim() === '' ? '你交代的那件事' : `「${name}」`;
}

/** 按事实前缀派发到上面那位台词（respond 用；未知前缀立刻抛，脚本不静默）。 */
export function simWakeLine(factText: string): string {
  const name = factSubjectOf(factText);
  if (factText.startsWith(ROUND_FACT_PREFIX)) {
    // 回合结束事实：假模型按**原始事实**自己判（产品新模型：成败由 Main 判、话由 Main 说）——
    // 机械原因 / 结果未知 / 资源拒绝 / 发起前被拒 / 账本零执行 → 说清没办成；
    // 否则按 worker 汇报原文转述。
    const failedFact = factText.includes(ROUND_FACT_REASON_MARKER)
      || factText.includes(ROUND_FACT_WATCHDOG_MARKER)
      || factText.includes(ROUND_FACT_RESOURCE_LIMITED_MARKER)
      || factText.includes(ROUND_FACT_NOT_PERMITTED_MARKER)
      || factText.includes(ROUND_FACT_ZERO_EXEC_MARKER)
      || factText.includes(NO_REPORT_MARKER);
    if (failedFact) return outcomeWakeLine(factText) ?? failureWakeLine(name);
    const report = completionResultBodyOf(factText);
    if (report !== undefined) return `${lineSubjectOf(name)}办完了：${report}`;
    return failureWakeLine(name);
  }
  if (factText.startsWith(CANCELLED_FACT_PREFIX)) return cancelledWakeLine(name);
  if (factText.startsWith(RESTART_FACT_PREFIX)) return restartWakeLine(name);
  if (factText.startsWith(LONG_RUNNING_FACT_PREFIX)) return longRunningWakeLine(name);
  throw new Error(`未知的状态变化事实（脚本没有对应台词）：${JSON.stringify(factText.slice(0, 120))}`);
}

/** 最后一条工具结果（执行层真实返回 / run_js 真实出口 / 宿主拒绝话术）。 */
export function lastToolResultOf(messages: readonly unknown[]): { text: string; isError: boolean } | undefined {
  for (let index = messages.length - 1; index >= 0; index -= 1) {
    const message = messages[index] as { role?: unknown; content?: unknown; isError?: unknown } | undefined;
    if (message?.role !== 'toolResult') continue;
    const text = textOfContent(message.content);
    return { text, isError: message.isError === true };
  }
  return undefined;
}

/** 消息 content 的文本抽取（string / TextContent 块数组两种形状都收）。 */
function textOfContent(content: unknown): string {
  if (typeof content === 'string') return content;
  if (Array.isArray(content)) {
    return content
      .map((part) => {
        const text = (part as { text?: unknown }).text;
        return typeof text === 'string' ? text : '';
      })
      .join('\n');
  }
  return '';
}

/** 模型请求 messages 的全量文本投影（injections 检查用；只读诊断面，不作断言主体）。 */
export function messagesTextOf(messages: readonly unknown[] | undefined): string {
  if (messages === undefined) return '';
  return messages
    .map((message) => {
      const record = message as { role?: unknown; content?: unknown };
      return textOfContent(record.content);
    })
    .join('\n');
}

/** 最后一条工具结果的 JSON（解析失败 = undefined，让脚本立即暴露形状漂移）。 */
export function lastToolResultJsonOf(messages: readonly unknown[]): Record<string, unknown> | undefined {
  const result = lastToolResultOf(messages);
  if (result === undefined) return undefined;
  try {
    return JSON.parse(result.text) as Record<string, unknown>;
  } catch {
    return undefined;
  }
}

/** 从会话 messages 里提取文件清单注入的 fileId（run_js inputs 只收 fileId）。 */
export function manifestFileIdsOf(messages: readonly unknown[]): string[] {
  const found = new Set<string>();
  for (const message of messages) {
    const record = message as { role?: unknown; content?: unknown };
    if (record.role !== 'user') continue;
    const text = textOfContent(record.content);
    for (const match of text.matchAll(/fileId[=:]\s*(file_[A-Za-z0-9]+)/g)) {
      found.add(match[1]!);
    }
  }
  return [...found];
}

// ─────────────────────────────────────────────────────────────────────────────
// 入站帧构造（假 SDK 的 emit 载荷；msgid 自动编号保证幂等键唯一）
// ─────────────────────────────────────────────────────────────────────────────

export interface FrameOptions {
  readonly chatType?: 'single' | 'group';
  readonly conversationId?: string;
  readonly userId?: string;
}

interface Frame {
  headers: { req_id: string };
  body: Record<string, unknown>;
}

function frameBase(reqId: string, messageId: string, options: FrameOptions): Record<string, unknown> {
  const chatType = options.chatType ?? 'single';
  const body: Record<string, unknown> = {
    msgid: messageId,
    aibotid: 'wecom-sim-bot',
    chattype: chatType,
    from: { userid: options.userId ?? DEFAULT_USER_ID },
  };
  if (chatType === 'group') {
    body['chatid'] = options.conversationId ?? 'group-w';
  }
  return body;
}

export function textFrame(reqId: string, messageId: string, content: string, options: FrameOptions = {}): Frame {
  const body = frameBase(reqId, messageId, options);
  body['msgtype'] = 'text';
  body['text'] = { content };
  return { headers: { req_id: reqId }, body };
}

export function fileFrame(reqId: string, messageId: string, url: string, options: FrameOptions = {}): Frame {
  const body = frameBase(reqId, messageId, options);
  body['msgtype'] = 'file';
  body['file'] = { url, aeskey: 'sim-aes-key' };
  return { headers: { req_id: reqId }, body };
}

// ─────────────────────────────────────────────────────────────────────────────
// 装配与会话面
// ─────────────────────────────────────────────────────────────────────────────

export interface WecomSimOptions {
  /** 渠道合并窗口（毫秒）。缺省 = 产品值；反向绊线传 0（立即 flush，逐条交付）。 */
  readonly mergeWindowMs?: number;
  /** 30s 追问延迟。缺省 30_000。 */
  readonly nudgeAfterMs?: number;
  /** 写面开关（runtime.allowWriteOperations）。缺省 false = 只读。 */
  readonly allowWriteOperations?: boolean;
  /**
   * 任务派发装配参数（不是配置键）：缺省 sync（无会话投递端口 = 进程内同步等结果）；
   * 'async' = 本部署有会话投递端口（fileDelivery）→ server 走后台派发/完成主动投递
   * （G 组任务面、E 组回传文件）。端口按此显式注入（有推送面就一律 async）。
   */
  readonly taskDispatch?: 'sync' | 'async';
  /** 短等待窗口（runtime.taskRunWaitMs）。缺省产品值 8000ms；1 = 确定性超窗。 */
  readonly taskRunWaitMs?: number;
  /** 单聊主体的角色（缺省 operator）。viewer = 只读（W-44 的权限拦截面）。 */
  readonly userRole?: string;
  /** 群主体的角色（缺省 viewer）。要让群里的任务真跑起来时给 operator（W-43 的群静默对照）。 */
  readonly groupRole?: string;
  /**
   * 「长时间没动静」提醒阈值（runtime.longRunningNoticeMs；只此一档——30 分钟「卡住」档已随
   * 2026-11-19 唤醒切片删除）。缺省 = 产品值（10 分钟）；用例把它调到几百毫秒确定性触发。
   */
  readonly longRunningNoticeMs?: number;
  /**
   * L1 通道语义（要求 C，2026-11-21）：从第 N 次 replyStream 起拒收——模拟平台拒绝回复
   * 上下文（回复窗口过期）。缺省 undefined = 永不拒收（既有样本逐字节不变）。
   */
  readonly replyFailureFrom?: number;
  /**
   * 「今天」的注入缝（worker-manifest-delivery 切片）：交办正文的日期机械事实来源，
   * 与产品装配的 today 注入同缝。缺省不注入 = 宿主按系统当天渲染。
   */
  readonly today?: () => string;
  /** 手动时钟起点（毫秒）。缺省 = 既有基线 2026-11-18 09:00Z；「时钟定在某天」的用例传入。 */
  readonly clockStartAtMs?: number;
  /** 临时目录前缀（定位用）。 */
  readonly label?: string;
}

export interface TurnDone {
  readonly taskIds: readonly string[];
  readonly executions: ReadonlyArray<{ requestId: string; operation: string; status: string }>;
}

export interface WecomSimFixture {
  readonly sdk: FakeWecomSdk;
  readonly clock: ManualClock;
  readonly logs: ReadonlyArray<Record<string, unknown>>;
  readonly book: SimScriptBook;
  /** dummy 执行层状态根（audit.jsonl 所在；写面零写入的机械读数）。 */
  readonly execStateDir: string;
  /** 宿主底账（state.db；只读打开用于任务事实机械读数）。 */
  readonly dbPath: string;
  /** 单聊会话（conversationId；群聊另行传入）。 */
  readonly conversationId: string;
  /**
   * Worker 每回合收到的工具定义快照（按 run 顺序；观测透传）。用例据此断言
   * 「Worker 拿到的工具定义」（如 op_* 参数说明逐字透传）。
   */
  workerToolSurfaces(): readonly unknown[];
  /** 发一条文字入站帧（异步派发；返回 messageId 供 doneOf 精确取该回合终态）。 */
  sendText(text: string, options?: FrameOptions): string;
  /** 发一条纯附件入站帧（文件字节走假 SDK 预置表）。 */
  sendFile(filename: string, bytes: Buffer, options?: FrameOptions): string;
  /** 事件驱动等待：不写固定 sleep。 */
  waitFor(description: string, predicate: () => boolean, timeoutMs?: number): Promise<void>;
  /** message_done 终态（按 messageId）。 */
  doneOf(messageId: string): TurnDone | undefined;
  /** 终帧气泡（finish=true）——用户真正看到的回复。 */
  finalBubbles(): ReadonlyArray<BubbleRecord>;
  /** 主动追问文字（attachmentNudge → sendText → sendMessage 通道）。 */
  nudgeTexts(): ReadonlyArray<string>;
  /**
   * 对话形态断言（要求 D）：用当前累计的发帧记录 / adapter 回复 / 主动推送 + 记账归属
   * 跑一遍四规则，逐会话返回违规。close() 时会自动再跑一遍（违规即该用例失败）；
   * 本方法供负例控制用例在用例体内直接取读数。
   */
  shapeViolations(): readonly ConversationStreamResult[];
  /**
   * 用户可见面泄漏扫描（2026-11-21）：对当前累计的终帧气泡 + 主动推送跑
   * packages/agent/src/user-visible-scan 的 scanUserVisibleText（内部词 + 任务编号形态 + taskId 形态），
   * 返回命中。close() 时会自动再跑一遍（命中即该用例失败）；本方法供负例控制用例
   * 在用例体内直接取读数。
   */
  leakHits(): ReadonlyArray<{ where: string; marker: string; excerpt: string }>;
  /**
   * 解除本夹具的每用例自动守卫（对话形态 + 泄漏扫描；负例控制专用：人为制造违规的
   * 用例自己断言违规存在，不需要 afterEach 再抛一次）。守卫的活体性由
   * 「注入违规 → 用例变红 → 恢复」演示登记。
   */
  disarmShapeGuard(): void;
  /**
   * 向推送面注入一条**带归属**的投递（负例控制专用，与宿主 sent 记账同形：一次真实
   * 重复投递在夹具里看到的就是 proactiveTexts 多一条 + 该条带 taskId/factEvent）。
   */
  injectDelivery(record: { text: string; taskId: string; factEvent: string; chatId?: string }): void;
  close(): Promise<void>;
}

/** 事件驱动轮询（run.ts 与 vitest 共用；不用 vi.waitFor 以便双入口同源）。 */
export async function waitForCondition(description: string, predicate: () => boolean, timeoutMs = 20_000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (predicate()) return;
    await new Promise((resolve) => setTimeout(resolve, 25));
  }
  throw new Error(`等待超时（${timeoutMs}ms）：${description}`);
}

/**
 * 让渠道适配器把**在途文件下载**跑完并入合并窗（微任务/立即队列排空，确定性）。
 *
 * 为什么需要：适配器收到 file 帧后异步下载；若指令帧在下载完成前到达，走的是「文字先到」
 * 的旧逐条交付路径（adapter.ts 的 textWaiting 分支），而不是合并窗。live 上下载在毫秒级
 * 完成、用户指令在一两秒后到，合并窗必然生效；脚本里用一次 setImmediate 等价复现
 * 「文件已收完、指令在窗内到达」，不依赖墙钟（3s 窗口在微任务时间里不可能到点）。
 */
export async function settleDispatch(): Promise<void> {
  await new Promise<void>((resolve) => setImmediate(resolve));
}

let fixtureSeq = 0;

/** 启动一条真装配链（channel + server + 真实 dummy 执行面 + 脚本化模型）。 */
export async function startWecomSim(options: WecomSimOptions = {}): Promise<WecomSimFixture> {
  const root = mkdtempSync(path.join(os.tmpdir(), `wecom-sim-${options.label ?? 'fx'}-`));
  const dbPath = path.join(root, 'state.db');
  const execStateDir = path.join(root, 'exec-state');
  const platformRoot = path.join(root, 'platform');
  const conversationId = DEFAULT_CONVERSATION_ID;
  const sdk = new FakeWecomSdk();
  // L1 通道语义（要求 C）：回复窗口过期模式按样本注入（缺省 undefined = 永不拒收）。
  if (options.replyFailureFrom !== undefined) sdk.replyFailureFrom = options.replyFailureFrom;
  const clock = new ManualClock(options.clockStartAtMs);
  const logs: Array<Record<string, unknown>> = [];
  const book = new SimScriptBook();
  /**
   * Worker 工具面记录（worker-manifest-delivery 切片）：Worker 驱动每次 run 收到的工具
   * 定义快照（TurnDriverInput.tools 原样引用）。用例据此断言「Worker 拿到的工具定义」，
   * 不经任何重推导。
   */
  const workerToolSurfaces: Array<unknown> = [];
  let messageSeq = 0;
  let frameSeq = 0;
  // 对话形态（要求 D）的三个事实源：发帧记录（inbound）、推送归属槽位（与
  // sdk.proactiveTexts 按下标对齐）、守卫开关。
  const inbounds: Array<{ reqId: string; messageId: string; at: number; text: string; conversationId: string; group: boolean }> = [];
  const provenanceByPush: Array<DeliveryProvenanceTarget> = [];
  const attributeDeliveryProvenance = createDeliveryProvenanceAttributor(provenanceByPush);
  let shapeGuardDisarmed = false;
  /** 会话 id（与适配器同口径：单聊 = userid，群聊 = chatid）。 */
  const conversationIdOf = (frameOptions: FrameOptions): string =>
    frameOptions.chatType === 'group'
      ? frameOptions.conversationId ?? 'group-w'
      : frameOptions.userId ?? DEFAULT_USER_ID;

  const channel = new WecomBotChannel({
    // 假凭据：只给适配器这一个面；进程 env / .env 里的 WECOM_* 不进装配。
    env: { WECOM_BOT_ID: 'wecom-sim-bot', WECOM_BOT_SECRET: 'wecom-sim-secret' },
    clientFactory: () => sdk,
    platformRoot,
    attachmentDir: path.join(platformRoot, 'tmp', 'attachments'),
    deliveryMode: 'live',
    ...(options.mergeWindowMs === undefined ? {} : { mergeWindowMs: options.mergeWindowMs }),
  });

  const config: AppConfig = {
    principals: {
      // 单聊主体：缺省 operator（读写）——写面仍受部署总闸 allowWriteOperations 约束（W-25）。
      [`wecom:${DEFAULT_USER_ID}`]: { enabled: true, role: options.userRole ?? 'operator' },
      // 群 = 独立主体（owner 2026-11-18）：群聊帧的 principal = `wecom:group:<群id>`，必须在
      // 名单里显式开通——W-16 群聊用例因此走真实路径，不靠「未开通所以什么都没跑」冒充。
      // 群主体按 viewer（只读）：跨群/跨人隔离不回归。
      'wecom:group:group-w': { enabled: true, role: options.groupRole ?? 'viewer' },
    },
    contextProfiles: {
      dummy: { root: FIXTURE_ROOT, gateway: 'bin/dummy' },
    },
    channel: { port: 3000, publicUrl: '', callbackPath: '/wecom/callback' },
    sessionTtlMs: 86_400_000,
    runtime: {
      attachmentNudgeAfterMs: options.nudgeAfterMs ?? NUDGE_AFTER_MS,
      ...(options.allowWriteOperations === true ? { allowWriteOperations: true } : {}),
      // 短等待窗口只在 async 装配（有推送面）下有意义；sync 装配直接同回合拿结果。
      ...(options.taskRunWaitMs === undefined ? {} : { taskRunWaitMs: options.taskRunWaitMs }),
      // 主动提醒阈值（缺省住策略层：10 分钟；只此一档）。
      ...(options.longRunningNoticeMs === undefined ? {} : { longRunningNoticeMs: options.longRunningNoticeMs }),
    },
  };

  // 执行层子进程只消费 PATH/HOME/TMPDIR（worker-env 白名单重建）+ 模型名；
  // 不整体透传进程 env——真实企微凭据（WECOM_*）与 LLM 密钥结构上进不了这条链。
  const env: NodeJS.ProcessEnv = {
    LLM_MODEL: 'test-model',
    ...(process.env['PATH'] === undefined ? {} : { PATH: process.env['PATH'] }),
    ...(process.env['HOME'] === undefined ? {} : { HOME: process.env['HOME'] }),
    ...(process.env['TMPDIR'] === undefined ? {} : { TMPDIR: process.env['TMPDIR'] }),
  };

  // 夹具侧内部 exec 路由注入（见 withInternalExecTool）：脚本夹具经 internalOperationCall
  // 注入机制参数，走 runtime 的 execute_operation 兼容入口，不经 op_* 工具面；生产无此工具。
  const makeDriver = async (driver: 'main' | 'worker'): Promise<TurnDriver> => {
    const scripted = await createScriptedModelRuntime({
      contextWindow: 40_000,
      script: (_index, context) => book.respond(driver, context),
    });
    const base = createPiTurnDriver({
      env,
      modelRuntime: scripted.runtime,
      ...(driver === 'main' ? { reuseConversation: true } : {}),
    });
    if (driver !== 'worker') return base;
    // Worker：夹具内部 exec 工具（既有缝），外面再包一层记录——记的是本回合驱动收到的
    // 最终工具定义（观测透传，不改语义）。
    const withExec = withInternalExecTool(base);
    return {
      ...withExec,
      run: (input) => {
        workerToolSurfaces.push(input.tools);
        return withExec.run(input);
      },
    };
  };

  // 会话投递端口（fileDelivery）：只在显式声明 async 的样本注入——有推送面就一律 async。
  const fileDeliveryPort: FileDeliveryPort = {
    deliveryMode: channel.deliveryMode,
    sendToConversation: (route, files) => channel.sendToConversation(route, { files }),
    sendText: (route, text) => channel.sendToConversation(route, { text }),
  };
  // createExecutionFace **不注入**：装配链缺省 = 仓内 dummy CLI（真实子进程，--state-dir 落 execStateDir）。
  const server: Server = await createServer({
    env,
    config,
    dbPath,
    stateDir: execStateDir,
    createDrivers: () => Promise.all([makeDriver('main'), makeDriver('worker')]).then(
      ([mainDriver, workerDriver]) => ({ mainDriver, workerDriver }),
    ),
    // 有推送面就一律 async；未声明 async 的样本不注入会话投递端口 → 进程内同步等结果
    // （与原 inline 装配逐字节同形：既有 A/B/C/D/F 组样本的语义不变）。
    ...(options.taskDispatch === 'async' ? { fileDelivery: fileDeliveryPort } : {}),
    attachmentNudgeClock: clock,
    ...(options.today === undefined ? {} : { today: options.today }),
    logger: (line) => {
      logs.push(line);
      // 宿主 sent 记账行 → 最近一条未归属主动推送补归属（对话形态 ② 的前提；共享补填器）。
      // deliverText 先 await sendText（推送已入 sdk.proactiveTexts）再写 sent 行，此刻补填
      // 看到的「最近未归属」就是这次投递的那条。
      while (provenanceByPush.length < sdk.proactiveTexts.length) provenanceByPush.push({});
      attributeDeliveryProvenance(line);
    },
  });

  // 与 apps/server/channel-mode.test.ts 同形：先拿到启动 promise，emit authenticated（假连接
  // 建立），再 await——start 的 30s 连接超时等的就是这一帧。
  const starting = startChannelForMode('live', channel, server.handler);
  sdk.emit('authenticated');
  await starting;

  const nextMessageId = (): string => {
    messageSeq += 1;
    return `w-sim-${fixtureSeq}-${messageSeq}`;
  };

  /** 任务名集合（③ 的「任务名」判据；只读底账投影，读不到 = 空集，不崩）。 */
  const readTaskNames = (): readonly string[] => {
    try {
      const store = openTaskStore(dbPath, { readOnly: true });
      try {
        return store.listTasks()
          .map((stored) => (stored.task.name ?? '').trim())
          .filter((name) => name !== '');
      } finally {
        store.close();
      }
    } catch {
      return [];
    }
  };

  /**
   * 对话形态快照（要求 D）：发帧记录 = inbound；adapter 终帧（finish 且未被拒收）= reply，
   * reqId 映回消息锚点；主动推送 = delivery（归属按 sent 记账行补填）。逐会话排序后交
   * 共享判定器（单一实现，不复制）。
   */
  const buildShapeResults = (): readonly ConversationStreamResult[] => {
    const taskNames = readTaskNames();
    const inboundByReqId = new Map(inbounds.map((record) => [record.reqId, record]));
    const eventsByConversation = new Map<string, ConversationEvent[]>();
    const push = (conversationId: string, event: ConversationEvent): void => {
      const list = eventsByConversation.get(conversationId);
      if (list === undefined) eventsByConversation.set(conversationId, [event]);
      else list.push(event);
    };
    for (const record of inbounds) {
      push(record.conversationId, { kind: 'inbound', messageId: record.messageId, at: record.at, text: record.text });
    }
    for (const bubble of sdk.bubbles) {
      // 被拒帧只是可观测的出站尝试，不算用户可见面（与 M-1 的口径一致）。
      if (!bubble.finish || bubble.rejected === true) continue;
      const origin = inboundByReqId.get(bubble.reqId);
      push(origin?.conversationId ?? '(unanchored)', {
        kind: 'reply',
        inReplyTo: origin?.messageId,
        at: bubble.at,
        text: bubble.content,
      });
    }
    sdk.proactiveTexts.forEach((record, index) => {
      const attributed = provenanceByPush[index];
      push(record.chatId, {
        kind: 'delivery',
        at: record.at,
        text: record.content,
        ...(attributed?.taskId !== undefined && attributed.factEvent !== undefined
          ? { provenance: { taskId: attributed.taskId, factEvent: attributed.factEvent } }
          : {}),
      });
    });
    // 群会话按群隐私口径判（owner 2026-11-18：群推送不带业务名；③ 对 warning 投递豁免）。
    const groupConversations = new Set(inbounds.filter((record) => record.group).map((record) => record.conversationId));
    return checkConversationStreams([...eventsByConversation.entries()].map(([conversationId, events]) => ({
      conversationId,
      events: [...events].sort((left, right) => left.at - right.at),
      taskNames,
      ...(groupConversations.has(conversationId) ? { groupPrivacy: true } : {}),
    })));
  };

  /**
   * 泄漏扫描快照（2026-11-21）：取值面与对话形态守卫同口径——终帧气泡（finish 且未被拒收）
   * + 主动推送；被拒帧只是可观测的出站尝试，用户没看到，不算可见面。单一入口
   * scanUserVisibleText（内部词 + 任务编号形态 + taskId 形态），与三批用户级批次同源。
   */
  const buildLeakHits = (): ReadonlyArray<{ where: string; marker: string; excerpt: string }> =>
    scanUserVisibleText([
      ...sdk.bubbles
        .filter((bubble) => bubble.finish && bubble.rejected !== true)
        .map((bubble) => ({ where: `气泡(req=${bubble.reqId})`, text: bubble.content })),
      ...sdk.proactiveTexts.map((record, index) => ({ where: `主动推送#${index}`, text: record.content })),
    ]).hits;

  const fixture: WecomSimFixture = {
    sdk,
    clock,
    logs,
    book,
    execStateDir,
    dbPath,
    conversationId,
    workerToolSurfaces: () => [...workerToolSurfaces],
    sendText(text, frameOptions = {}) {
      frameSeq += 1;
      const messageId = nextMessageId();
      const reqId = `req-${frameSeq}`;
      inbounds.push({ reqId, messageId, at: Date.now(), text, conversationId: conversationIdOf(frameOptions), group: frameOptions.chatType === 'group' });
      sdk.emit('message.text', textFrame(reqId, messageId, text, frameOptions));
      return messageId;
    },
    sendFile(filename, bytes, frameOptions = {}) {
      frameSeq += 1;
      const url = `https://wecom-sim.invalid/media/${frameSeq}-${encodeURIComponent(filename)}`;
      sdk.stageFile(url, filename, bytes);
      const messageId = nextMessageId();
      const reqId = `req-${frameSeq}`;
      // 纯附件帧的用户可见文本 = 适配器派发形状的附件占位（adapter 的 parts.push 同源）：
      // 追问/收据提到文件名时，③ 的原话片段判据有锚点可比。
      inbounds.push({
        reqId,
        messageId,
        at: Date.now(),
        text: `[附件:${filename}]`,
        conversationId: conversationIdOf(frameOptions),
        group: frameOptions.chatType === 'group',
      });
      sdk.emit('message.file', fileFrame(reqId, messageId, url, frameOptions));
      return messageId;
    },
    async waitFor(description, predicate, timeoutMs) {
      await waitForCondition(description, predicate, timeoutMs);
    },
    doneOf(messageId) {
      const done = [...logs].reverse().find((line) => line['event'] === 'message_done' && line['messageId'] === messageId);
      if (done === undefined) return undefined;
      return {
        taskIds: (done['taskIds'] as readonly string[] | undefined) ?? [],
        executions: (done['executions'] as TurnDone['executions'] | undefined) ?? [],
      };
    },
    finalBubbles() {
      return sdk.bubbles.filter((bubble) => bubble.finish);
    },
    nudgeTexts() {
      return sdk.proactiveTexts.map((record) => record.content);
    },
    shapeViolations() {
      return buildShapeResults();
    },
    leakHits() {
      return buildLeakHits();
    },
    disarmShapeGuard() {
      shapeGuardDisarmed = true;
    },
    injectDelivery(record) {
      // 先补齐归属槽位（logger 只在记账行到达时同步），再追加推送与归属——与宿主真投递
      // 的最终状态逐字段同形（proactiveTexts 多一条、该条带 taskId/factEvent）。
      while (provenanceByPush.length < sdk.proactiveTexts.length) provenanceByPush.push({});
      sdk.proactiveTexts.push({
        kind: 'sendMessage',
        chatId: record.chatId ?? conversationIdOf({}),
        content: record.text,
        at: Date.now(),
      });
      provenanceByPush.push({ taskId: record.taskId, factEvent: record.factEvent });
    },
    async close() {
      // 快照在拆卸前装配（任务名要从底账读）；守卫未解除时挂给 afterEach 统一判（违规即该用例失败）。
      const shapeResults = buildShapeResults();
      const leakHits = buildLeakHits();
      await channel.stop();
      await server.close();
      rmSync(root, { recursive: true, force: true });
      if (!shapeGuardDisarmed) {
        pendingShapeChecks.push({ label: options.label ?? `fx-${fixtureSeq}`, results: shapeResults });
        pendingLeakChecks.push({ label: options.label ?? `fx-${fixtureSeq}`, hits: leakHits });
      }
    },
  };
  fixtureSeq += 1;
  return fixture;
}

// ─────────────────────────────────────────────────────────────────────────────
// 共享小件：脚本回复由执行层真实返回派生
// ─────────────────────────────────────────────────────────────────────────────

interface QueryData {
  collection?: string;
  window?: string | null;
  items?: ReadonlyArray<{ value?: number; name?: string }>;
  count?: number;
  query?: string;
  candidates?: ReadonlyArray<{ name?: string }>;
}

/** 信封 completed（有行）→ 用户可读事实（数字来自真实 items，不读真值表）。 */
export function describeCompleted(data: QueryData): string {
  const items = data.items ?? [];
  const values = items.map((item) => (typeof item.value === 'number' ? String(item.value) : '?'));
  const name = data.collection ?? '';
  const window = data.window === null || data.window === undefined ? '' : ` ${String(data.window)}`;
  return `${name}${window} 共 ${data.count ?? items.length} 条，金额分别是 ${values.join('、')} 元。`;
}

/** 执行层真实返回 → 如实话术（completed/failed/refused/not_found 四态，不给编造数字）。 */
export function describeOutcome(outcome: Record<string, unknown>): string {
  const status = outcome['status'];
  const data = (outcome['data'] ?? {}) as QueryData;
  const error = (outcome['error'] ?? {}) as { code?: string; message?: string };
  const name = data.collection ?? data.query ?? '该集合';
  if (status === 'completed') {
    if ((data.count ?? 0) === 0 && (data.items ?? []).length === 0 && data.query !== undefined) {
      const candidates = (data.candidates ?? []).map((entry) => entry.name).filter((entry) => entry !== undefined);
      return `${name} 这个集合不存在，没有查到任何记录${candidates.length > 0 ? `；相近的集合有：${candidates.join('、')}` : ''}。`;
    }
    if ((data.count ?? data.items?.length ?? 0) === 0) {
      return `${name} ${String(data.window ?? '')} 没有记录（0 条），这次没有数据可给。`;
    }
    return describeCompleted(data);
  }
  if (status === 'needs_input') {
    // 执行层显式要补充输入（fixture 的 requires 或歧义）：原样转述「缺什么」。
    // 措辞不带内部词（2026-11-21 用户可见面泄漏守卫）：这句会被转述成用户气泡。
    const raw = Array.isArray(outcome['missing']) ? (outcome['missing'] as unknown[]) : [];
    const missing = raw.map((entry) => {
      if (typeof entry === 'string') return entry;
      const record = (entry ?? {}) as { description?: unknown; name?: unknown };
      if (typeof record.description === 'string' && record.description !== '') return record.description;
      return typeof record.name === 'string' ? record.name : '';
    }).filter((entry) => entry !== '');
    return `还需要补充一些信息才能继续：${missing.length > 0 ? missing.join('、') : (error.message ?? '未说明')}。`;
  }
  if (status === 'refused' || status === 'failed') {
    // 2026-11-24 失败事实原样进模型面（跟随本次删除：宿主不再把失败改写成 {kind, note}）：
    // 脚本模型从**原始失败事实**（error.code + 已过 cleanExecutorDiagnostic 机械清洗的
    // message，correctForm/retryable 同事实一起给）自己选措辞——不复制技术码与英文原文
    // （内部形态），只说业务语言 + 一个可做动作。用户面的不变量由各用例断言钉住。
    const code = typeof error.code === 'string' ? error.code : '';
    if (code === 'GATE_REFUSE') return '这件事没权限，这次没有取得任何数据。';
    if (code === 'QUERY_REQUIRED') return '还没说清要查什么：告诉我集合名和窗口，我接着查。';
    if (code === 'WHERE_INVALID') return '这个筛选用不了：换个写法再试？';
    return '这次没办成，没有取得任何数据。';
  }
  return `执行层返回了未预期的形态：${JSON.stringify(outcome).slice(0, 200)}`;
}

/**
 * 夹具专用的内部 exec 路由调用（owner 2026-11-20）：需要注入机制旋钮
 * （`--count`/`--seconds`/`--delay-ms`/`--confirmation` 等）的脚本夹具用它，而不是把
 * `--` 前缀键硬塞进 op_* 工具调用——后者会被宿主结构化校验确定性拒绝。
 * 真模型从拿不到 `execute_operation` 工具（生产 Worker 工具面已无它），只有本夹具的驱动
 * 注入它（见 startWecomSim 的 makeDriver）。args 原样交给内部路由，不走 op_* 工具面。
 */
export function internalOperationCall(
  operation: string,
  args: Record<string, unknown>,
  id?: string,
): AgentMessage {
  return toolCallAssistant(EXECUTE_OPERATION_TOOL, { operation, args }, id);
}

/** 一次查询任务的 Worker 脚本：发起真实 op_* 工具调用，再按真实返回汇报。 */
export function workerQueryResponses(operation: string, args: Record<string, string>): readonly SimResponse[] {
  const toolName = `op_${operation.replace(/[^A-Za-z0-9_]/g, '_')}`;
  // 调用方历史上用执行层原样名（`--collection`）；op_* 工具只认业务字段名，宿主翻回 `--`。
  const fields: Record<string, string> = {};
  for (const [key, value] of Object.entries(args)) fields[key.replace(/^--/, '')] = value;
  return [
    toolCallAssistant(toolName, fields),
    (call) => {
      const outcome = lastToolResultJsonOf(call.messages);
      if (outcome === undefined) throw new Error('Worker 脚本没有拿到执行工具的真实返回。');
      return textAssistant(describeOutcome(outcome));
    },
  ];
}

/** Main 的转述脚本：把 task_run 真实摘要（Worker 汇报）转给用户。 */
export function mainRelayResponses(task: string): readonly SimResponse[] {
  return [
    toolCallAssistant('task_run', { task }),
    (call) => {
      const result = lastToolResultJsonOf(call.messages);
      const summary = typeof result?.['summary'] === 'string' ? result['summary'] : '';
      if (summary === '') throw new Error('Main 脚本没有拿到 task_run 的真实摘要。');
      return textAssistant(summary);
    },
  ];
}

/** 销售明细汇总的 run_js 代码（真实 exceljs 读写；writeOutFile=true 时产出回传新表）。 */
export function salesSummaryRunJs(writeOutFile: boolean): string {
  const writeBlock = writeOutFile
    ? `
  const out = new ExcelJS.Workbook();
  const sheet = out.addWorksheet('汇总');
  sheet.addRow(['客户', '金额']);
  for (const [customer, amount] of byCustomer) sheet.addRow([customer, amount]);
  sheet.addRow(['合计', total]);
  fs.mkdirSync('out', { recursive: true });
  await out.xlsx.writeFile(path.join('out', '销售汇总.xlsx'));
`
    : '';
  return `(async () => {
  const fs = require('node:fs');
  const path = require('node:path');
  const ExcelJS = require('exceljs');
  const entry = fs.readdirSync('in').find((name) => name.endsWith('.xlsx'));
  if (entry === undefined) { console.error('没有 xlsx 输入'); process.exit(1); }
  const wb = new ExcelJS.Workbook();
  await wb.xlsx.load(fs.readFileSync(path.join('in', entry)));
  const ws = wb.worksheets[0];
  const byCustomer = new Map();
  let total = 0;
  ws.eachRow((row, index) => {
    if (index === 1) return;
    const customer = String(row.getCell(1).value ?? '').trim();
    const amount = Number(row.getCell(3).value ?? 0);
    if (customer === '') return;
    byCustomer.set(customer, (byCustomer.get(customer) ?? 0) + amount);
    total += amount;
  });
  console.log('SUM ' + JSON.stringify({ total, byCustomer: Object.fromEntries(byCustomer) }));
${writeBlock}
})().catch((error) => { console.error(error && error.message ? error.message : String(error)); process.exit(1); });
`;
}

/** 解析 run_js 真实 stdout 的 SUM 行。 */
export function parseSumStdout(stdout: string): { total: number; byCustomer: Record<string, number> } | undefined {
  const line = stdout.split('\n').find((candidate) => candidate.startsWith('SUM '));
  if (line === undefined) return undefined;
  try {
    const parsed = JSON.parse(line.slice(4)) as { total: number; byCustomer: Record<string, number> };
    return parsed;
  } catch {
    return undefined;
  }
}

/** Main 的附件汇总脚本：从文件清单注入取 fileId，真实 run_js 汇总，按真实出口汇报。 */
export function mainAttachmentSummaryResponses(writeOutFile: boolean): readonly SimResponse[] {
  return [
    (call) => {
      const fileIds = manifestFileIdsOf(call.messages);
      if (fileIds.length === 0) throw new Error('Main 脚本没有从文件清单注入里拿到 fileId。');
      return toolCallAssistant('run_js', { code: salesSummaryRunJs(writeOutFile), inputs: fileIds });
    },
    (call) => {
      const output = lastToolResultJsonOf(call.messages);
      const stdout = typeof output?.['stdout'] === 'string' ? output['stdout'] : '';
      const sum = parseSumStdout(stdout);
      if (sum === undefined) throw new Error(`run_js 真实出口没有 SUM 行：${stdout.slice(0, 120)}`);
      const parts = Object.entries(sum.byCustomer).map(([customer, amount]) => `${customer} ${amount} 元`);
      return textAssistant(`按客户汇总：${parts.join('，')}，合计 ${sum.total} 元。${writeOutFile ? '汇总表已生成，见附件。' : ''}`);
    },
  ];
}

/** 复用 business-e2e 的消息构造（不复制第二份）。 */
export { textAssistant, toolCallAssistant };

/**
 * 样例销售明细 xlsx（异步生成；数据与 scripts/eval/fixtures/make-sales-sample.mjs 同一份：
 * 12 行 / 2 客户，期望 华远贸易 21000 / 明达物流 18000 / 合计 39000）。
 */
export async function salesSampleXlsxAsync(): Promise<Buffer> {
  const ExcelJS = (await import('exceljs')).default;
  const workbook = new ExcelJS.Workbook();
  const sheet = workbook.addWorksheet('销售明细');
  sheet.columns = [
    { header: '客户', key: 'customer', width: 16 },
    { header: '月份', key: 'period', width: 12 },
    { header: '金额', key: 'amount', width: 12 },
  ];
  const rows: Array<[string, string, number]> = [
    ['华远贸易', '2025-01', 1000],
    ['华远贸易', '2025-02', 2000],
    ['华远贸易', '2025-03', 3000],
    ['华远贸易', '2025-04', 4000],
    ['华远贸易', '2025-05', 5000],
    ['华远贸易', '2025-06', 6000],
    ['明达物流', '2025-07', 500],
    ['明达物流', '2025-08', 1500],
    ['明达物流', '2025-09', 2500],
    ['明达物流', '2025-10', 3500],
    ['明达物流', '2025-11', 4500],
    ['明达物流', '2025-12', 5500],
  ];
  for (const [customer, period, amount] of rows) sheet.addRow({ customer, period, amount });
  return Buffer.from(await workbook.xlsx.writeBuffer());
}
