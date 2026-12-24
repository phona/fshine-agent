/**
 * 日期注入缝 ②（worker-manifest-delivery 切片守卫补齐）：后台 Worker 路径的 `today` 注入。
 *
 * docs/architecture/contract.md §5 列了四条注入缝：`RuntimeOptions.today`（createSession，
 * 已有守卫 worker-op-desc.test.ts ②③）／`TaskExecutorOptions.today`（本文件——createTaskExecutor
 * 的后台注入，execution-runtime.ts:4382 附近）／server `deps.today`（apps/server/server-today-assembly.test.ts）／
 * 评测入口 `--today`（scripts/eval/convergence-r1/runner-today.test.ts）。
 *
 * 本文件断言：**不经 createSession**、直接经 createTaskExecutor（后台派发）执行任务时，
 * 后台 Worker 收到的交办正文带「今天的日期：」且等于注入值。注入值取过去的固定日期
 * 2026-11-18（系统当天永远不会等于它），这样「删掉注入 → 委派正文回退到系统当天」必然红，
 * 绊线不靠运气。
 */
import { describe, expect, it } from 'vitest';
import type { CapabilityManifest, ExecutionClient, ExecutionOutcome } from '@fshine/contracts/execution-contract';
import type { DriverMessage, TurnDriver, TurnDriverResult } from './src/driver-contract';
import { createTaskExecutor } from './src/execution-runtime';
import { createTaskRegistry } from './src/task-registry';

/** 注入值：过去的固定日期（2026-11-18 已过去，系统当天永不等于它——绊线稳定）。 */
const INJECTED_TODAY = '2026-11-18';

const MANIFEST: CapabilityManifest = {
  contractVersion: 1,
  operations: [{ name: 'dummy.query', label: 'query records', args: [{ name: '--collection', required: true }] }],
};

class FakeClient implements ExecutionClient {
  async capabilities(): Promise<CapabilityManifest> {
    return MANIFEST;
  }
  async execute(): Promise<ExecutionOutcome> {
    return { status: 'completed', data: { ok: true } };
  }
}

/** 一次性后台 Worker 驱动：记录收到的 user 消息文本后即收工（不调模型）。 */
function capturingWorkerDriver(): { driver: TurnDriver; texts: () => string[] } {
  const texts: string[] = [];
  const driver: TurnDriver = {
    async run(input): Promise<TurnDriverResult> {
      for (const message of input.messages) {
        const record = message as { role?: unknown; content?: unknown };
        if (record.role !== 'user') continue;
        if (typeof record.content === 'string') texts.push(record.content);
      }
      const message = {
        role: 'assistant',
        content: [{ type: 'text', text: '已查。' }],
        timestamp: Date.now(),
      } as unknown as DriverMessage;
      return { text: '已查。', messages: [message] } as unknown as TurnDriverResult;
    },
  };
  return { driver, texts: () => texts };
}

describe('TaskExecutorOptions.today：后台 Worker 交办正文携带注入日期（不经 createSession）', () => {
  it('createTaskExecutor 注入 today 后，后台委派正文带「今天的日期：2026-11-18」（等于注入值）', async () => {
    const worker = capturingWorkerDriver();
    const executor = await createTaskExecutor({
      client: new FakeClient(),
      allowedOperations: ['dummy.query'],
      workerDriver: worker.driver,
      registry: createTaskRegistry(),
      workerTurnMs: 30_000,
      today: () => INJECTED_TODAY,
    });
    await executor.execute(
      {
        taskId: 't-today-seam',
        principalId: 'wecom:today-seam',
        sessionId: 'conv-today-seam',
        request: '查 beta 上个月的记录',
      },
      { signal: new AbortController().signal },
    );
    const texts = worker.texts();
    expect(texts.length).toBeGreaterThan(0);
    // 后台交办正文带日期机械事实行，且值 = 注入值（不是系统当天——那正是删掉注入后的退化形状）。
    expect(texts[0]).toContain(`今天的日期：${INJECTED_TODAY}`);
  });

  // 「缺省 = 系统当天」（contract.md §5、date-period README）的后台缝守卫：不注入 today 时
  // 委派正文仍带日期机械事实行，且值 = 系统当天（格式与取值都断言）。与上一条互为镜像：
  // 注入值取过去的固定日期、缺省取运行时刻的系统日期，两条方向相反，删注入或改坏
  // defaultToday 必有一条红（defaultToday 返回空串 → 日期行整行消失 → 本条红）。
  // createSession 缝的同款守卫见 packages/agent/worker-op-desc.test.ts ②。
  it('不注入 today 时，后台委派正文带系统当天的日期行（格式与取值）', async () => {
    const systemDate = (): string => {
      const now = new Date();
      return `${now.getFullYear()}-${String(now.getMonth() + 1).padStart(2, '0')}-${String(now.getDate()).padStart(2, '0')}`;
    };
    const before = systemDate();
    const worker = capturingWorkerDriver();
    const executor = await createTaskExecutor({
      client: new FakeClient(),
      allowedOperations: ['dummy.query'],
      workerDriver: worker.driver,
      registry: createTaskRegistry(),
      workerTurnMs: 30_000,
      // 不注入 today：走 defaultToday 缺省（系统当天）。
    });
    await executor.execute(
      {
        taskId: 't-today-default',
        principalId: 'wecom:today-default',
        sessionId: 'conv-today-default',
        request: '查 beta 上个月的记录',
      },
      { signal: new AbortController().signal },
    );
    const after = systemDate();
    const texts = worker.texts();
    expect(texts.length).toBeGreaterThan(0);
    const match = (texts[0] ?? '').match(/今天的日期：(\d{4}-\d{2}-\d{2})/);
    expect(match, '后台委派正文带「今天的日期：YYYY-MM-DD」行').not.toBeNull();
    // 取值 = 系统当天（容许测试跨零点：等于运行前后任一天的本地日期）。
    expect([before, after], '日期值 = 系统当天').toContain(match![1]!);
  });
});
