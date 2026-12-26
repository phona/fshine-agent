/**
 * 日期注入缝 ③（worker-manifest-delivery 切片守卫补齐）：server `deps.today` 两处装配。
 *
 * docs/architecture/contract.md §5 列的四条注入缝里，server 侧声明在 server.ts:166（deps.today），
 * 装配点有两处：**后台** runner（server.ts:1047，createBackgroundDispatch → createTaskExecutor）
 * 与**前台**会话（server.ts:1378，assembleSessionCore → createSession）。本文件各补一条端到端
 * 用例：注入 deps.today 后，对应路径的 Worker 交办正文带「今天的日期：2026-11-18」。
 *
 * 注入值取过去的固定日期 2026-11-18（系统当天永远不会等于它）：删掉任一装配点的
 * `today: deps.today` 透传，正文日期就回退到系统当天——绊线必然红，不靠运气。
 * 假件：假渠道入口（handler 直调）、假执行客户端、假模型驱动、假通知 sink；零网络零真实平台。
 */
import { mkdtempSync, rmSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { AppConfig, IncomingChannelMessage } from '@fshine/contracts';
import type { CapabilityManifest, ExecutionClient, ExecutionOutcome } from '@fshine/contracts/execution-contract';
import type { DriverMessage, TurnDriver, TurnDriverInput, TurnDriverResult } from '../../packages/agent/src/driver-contract';
import { createNotificationReader, type Notification, type NotificationSink } from '../../packages/agent/src/notifications';
import { createSqliteTaskRegistry } from '../../packages/agent/src/task-registry-sqlite';
import { createServer } from './server';

const FIXTURE_ROOT = path.resolve(__dirname, '..', '..', 'scripts', 'eval', 'fixtures', 'dummy-platform');

/** 注入值：过去的固定日期（绊线稳定：系统当天永不等于它）。 */
const INJECTED_TODAY = '2026-11-18';

const tempDirs: string[] = [];
afterEach(() => {
  for (const dir of tempDirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function tempDir(): string {
  const dir = mkdtempSync(path.join(os.tmpdir(), 'server-today-'));
  tempDirs.push(dir);
  return dir;
}

function testConfig(background = false): AppConfig {
  return {
    principals: {
      'wecom:user-a': { enabled: true },
    },
    contextProfiles: {
      dummy: { root: FIXTURE_ROOT, gateway: 'bin/dummy' },
    },
    channel: { port: 3000, publicUrl: '', callbackPath: '/wecom/callback' },
    sessionTtlMs: 86_400_000,
    // 后台用例钉 0 等待窗口：受理即交后台，不占用本用例的回合。
    ...(background ? { runtime: { backgroundConcurrency: 1, taskRunWaitMs: 0 } } : {}),
  };
}

function incoming(userId: string, conversationId: string, messageId: string, text: string): IncomingChannelMessage {
  return {
    wecomUserId: userId,
    channel: 'wecom',
    conversationId,
    messageId,
    chatType: 'single',
    text,
    receivedAt: new Date().toISOString(),
  };
}

const MANIFEST: CapabilityManifest = {
  contractVersion: 1,
  operations: [{ name: 'dummy.query', label: 'query', args: [{ name: '--collection', required: true }] }],
};

class FaceClient implements ExecutionClient {
  async capabilities(): Promise<CapabilityManifest> {
    return MANIFEST;
  }
  async execute(): Promise<ExecutionOutcome> {
    return { status: 'completed', data: { ok: true } };
  }
}

/** Main 驱动：按计划表交办一次 task_run 后收工（不调模型）。 */
function delegatingMainDriver(task: string, reply: string): TurnDriver {
  let done = false;
  return {
    async run(input: TurnDriverInput): Promise<TurnDriverResult> {
      if (done) return { text: reply, messages: [] as unknown as DriverMessage[] };
      done = true;
      await input.exec('task_run', { task });
      return { text: reply, messages: [...input.messages, { role: 'assistant', content: reply } as never] };
    },
  };
}

/** Worker 驱动：捕获交办正文，执行一次只读查询后汇报（判得成，任务能走到终态）。 */
function capturingWorkerDriver(): { driver: TurnDriver; texts: () => string[] } {
  const texts: string[] = [];
  const driver: TurnDriver = {
    async run(input: TurnDriverInput): Promise<TurnDriverResult> {
      const last = input.messages[input.messages.length - 1] as { content?: unknown } | undefined;
      if (typeof last?.content === 'string') texts.push(last.content);
      await input.exec('op_dummy_query', { collection: 'beta' }).catch(() => undefined);
      const reply = 'beta 已查。';
      return { text: reply, messages: [...input.messages, { role: 'assistant', content: reply } as never] };
    },
  };
  return { driver, texts: () => texts };
}

class FakeSink implements NotificationSink {
  readonly sent: Notification[] = [];
  async send(notification: Notification): Promise<{ delivered: boolean }> {
    this.sent.push(notification);
    return { delivered: true };
  }
}

describe('server deps.today：两处装配点都把注入日期透传到 Worker 交办正文', () => {
  it('后台装配点（createBackgroundDispatch → createTaskExecutor）：后台 Worker 正文带「今天的日期：2026-11-18」', async () => {
    const dir = tempDir();
    const dbPath = path.join(dir, 'state.db');
    const worker = capturingWorkerDriver();
    const server = await createServer({
      env: { LLM_MODEL: 'test-model' },
      config: testConfig(true),
      dbPath,
      // 有通知面 = async 派发（server.ts:872）→ 走后台 runner 装配点。
      notificationSink: new FakeSink(),
      today: () => INJECTED_TODAY,
      createDrivers: () => ({
        mainDriver: delegatingMainDriver('查 beta 上个月的记录', '已受理，稍后通知你。'),
        workerDriver: worker.driver,
      }),
      createExecutionFace: async () => ({ client: new FaceClient(), allowedOperations: ['dummy.query'], readOnlyOperations: ['dummy.query'] }),
      // 故意不注入 taskExecutor：让后台装配点在内部经 createTaskExecutor 真建执行端——
      // today 透传必须穿过 server.ts → createBackgroundDispatch → createTaskExecutor 整条链。
      logger: () => {},
    });
    const registry = createSqliteTaskRegistry(dbPath, { readOnly: true });
    try {
      const reply = await server.handler(incoming('user-a', 'conv-a', 'msg-1', '查 beta 上个月的记录'));
      expect(reply).toBe('已受理，稍后通知你。');
      const taskScope = { principalId: 'wecom:user-a', sessionId: 'wecom:conv-a' };
      await vi.waitFor(() => {
        const tasks = registry.list(taskScope);
        expect(tasks.some((task) => (task.replyText ?? '').trim() !== '')).toBe(true);
      });
      // 守卫本体：后台 Worker 收到的交办正文带注入日期（不是系统当天）。
      expect(worker.texts().some((text) => text.includes(`今天的日期：${INJECTED_TODAY}`))).toBe(true);
    } finally {
      registry.close();
      server.close();
    }
  });

  it('前台装配点（assembleSessionCore → createSession）：前台 Worker 正文带「今天的日期：2026-11-18」', async () => {
    const dir = tempDir();
    const worker = capturingWorkerDriver();
    const server = await createServer({
      env: { LLM_MODEL: 'test-model' },
      config: testConfig(),
      dbPath: path.join(dir, 'state.db'),
      // 无通知面/投递面 = sync 派发 → 前台会话装配点（assembleSessionCore）。
      today: () => INJECTED_TODAY,
      createDrivers: () => ({
        mainDriver: delegatingMainDriver('查 beta 上个月的记录', 'beta 已查。'),
        workerDriver: worker.driver,
      }),
      createExecutionFace: async () => ({ client: new FaceClient(), allowedOperations: ['dummy.query'], readOnlyOperations: ['dummy.query'] }),
      logger: () => {},
    });
    try {
      const reply = await server.handler(incoming('user-a', 'conv-a', 'msg-2', '查 beta 上个月的记录'));
      expect(reply).toBe('beta 已查。');
      // 守卫本体：前台 Worker 收到的交办正文带注入日期（不是系统当天）。
      expect(worker.texts().some((text) => text.includes(`今天的日期：${INJECTED_TODAY}`))).toBe(true);
    } finally {
      server.close();
    }
  });
});
