/**
 * O 组·清单送全 + 交办日期（W-45～W-47）· 自动用例（真装配链，见 ./harness.ts）。
 *
 * worker-manifest-delivery 切片的三条用户级路径（时钟定在 2026-12-25）：
 *   W-45 正路——用户说「上个月」，Worker 按交办里的「今天的日期：2026-12-25」机械事实换算
 *         出期间码 202611 再查询；断言：审计恰好 1 行执行、期间 202611、Worker 拿到的工具
 *         定义里期间参数带执行层说明（逐字）、用户 1 条回复、内部词扫描为零。
 *   W-46 走岔路一——Worker 先把期间填成「去年11月」，被假执行层的格式校验拒绝（WINDOW_INVALID，
 *         按缺参同族口径 retryable:true）后，按返回的正确写法改回 202611 再调；断言：用户拿到
 *         结果、任务事实是办成、审计恰好 2 行（一次错、一次对）、用户可见面无内部词。
 *   W-47 走岔路二——Worker 去调它工具面上没有的入口（dummy.proposal 声明 model_visible:false，
 *         不进模型面）；断言：那次零执行、Worker 得到明确的拒绝、任务最后仍有交代。
 *
 * 机械判据全部落在执行层审计（audit.jsonl）、宿主底账（doneOf.executions）与
 * Worker 工具面快照（workerToolSurfaces）上；用户可见面由每用例守卫（对话形态 + 泄漏扫描）兜底。
 */
import { existsSync, readFileSync } from 'node:fs';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import {
  describeOutcome,
  lastToolResultJsonOf,
  lastToolResultOf,
  messagesTextOf,
  startWecomSim,
  textAssistant,
  toolCallAssistant,
  type SimScriptCall,
} from './harness';

/** 交办正文的日期机械事实（格式锚点：只取 YYYY-MM-DD 形状，缺了就让用例红）。 */
function dateFactFrom(call: SimScriptCall): string {
  const text = messagesTextOf(call.messages);
  const match = /今天的日期：(\d{4}-\d{2}-\d{2})/.exec(text);
  if (match === null) throw new Error('交办里没有「今天的日期：YYYY-MM-DD」机械事实（切片交付缺失）');
  return match[1]!;
}

/** 固定时钟的换算：日期 → 上个月的期间码（YYYYMM）。脚本模型只做这一步确定性换算。 */
function previousMonthCodeOf(date: string): string {
  const [year, month] = date.split('-').map(Number);
  const previous = new Date(Date.UTC(year!, month! - 2, 1));
  return `${previous.getUTCFullYear()}${String(previous.getUTCMonth() + 1).padStart(2, '0')}`;
}

interface AuditRow {
  mode?: string;
  script?: string;
  args?: Record<string, unknown>;
  exitCode?: number;
  refused?: string;
}

/** 读执行层审计（机械真值）；文件不存在 = 零执行。 */
function auditRowsOf(execStateDir: string): AuditRow[] {
  const auditPath = path.join(execStateDir, 'audit.jsonl');
  if (!existsSync(auditPath)) return [];
  return readFileSync(auditPath, 'utf8')
    .split('\n')
    .filter((line) => line.trim() !== '')
    .map((line) => JSON.parse(line) as AuditRow);
}

/** 审计行里的期间参数值（结构化调用的 args 键是执行层声明形态 `--window`）。 */
function windowOf(row: AuditRow): string | undefined {
  const args = row.args ?? {};
  const value = args['--window'] ?? args['window'];
  return value === undefined || value === null ? undefined : String(value);
}

/** 假执行层声明的期间参数说明（与 capabilities.json 逐字同源，防夹具文案漂移时断言失真）。 */
function declaredWindowDesc(): string {
  const capabilities = JSON.parse(readFileSync(
    path.resolve(__dirname, '..', 'fixtures', 'platforms', 'dummy-platform', 'capabilities.json'),
    'utf8',
  )) as { operations: Array<{ name: string; args?: { flags?: Array<{ flag: string; desc?: string }> } }> };
  const query = capabilities.operations.find((operation) => operation.name === 'dummy.query')!;
  return query.args!.flags!.find((flag) => flag.flag === '--window')!.desc!;
}

const CLOCK_START = Date.UTC(2026, 11, 25, 9, 0, 0);
const USER_TEXT = '看看 beta 集合上个月有哪些记录';

describe('O 组·清单送全 + 交办日期（W-45～W-47，时钟 2026-12-25）', () => {
  it('W-45 正路：Worker 按交办日期换算 202611，审计 1 行、工具定义带说明、1 条回复零内部词', async () => {
    const sim = await startWecomSim({ label: 'w45', clockStartAtMs: CLOCK_START, today: () => '2026-12-25' });
    try {
      sim.book.mainTurn(USER_TEXT, [
        toolCallAssistant('task_run', { task: USER_TEXT }),
        (call) => {
          const result = lastToolResultJsonOf(call.messages);
          const summary = typeof result?.['summary'] === 'string' ? result['summary'] : '';
          if (summary === '') throw new Error('Main 脚本没有拿到 task_run 的真实摘要。');
          return textAssistant(summary);
        },
      ]);
      sim.book.workerTask(USER_TEXT, [
        (call) => {
          const window = previousMonthCodeOf(dateFactFrom(call));
          expect(window).toBe('202611');
          return toolCallAssistant('op_dummy_query', { collection: 'beta', window });
        },
        (call) => textAssistant(describeOutcome(lastToolResultJsonOf(call.messages)!)),
      ]);
      const messageId = sim.sendText(USER_TEXT);
      await sim.waitFor('正路终帧', () => sim.finalBubbles().length === 1);

      // 用户可见面：1 条回复、零内部词（每用例守卫兜底，这里显式读数）。
      expect(sim.finalBubbles()).toHaveLength(1);
      expect(sim.leakHits()).toHaveLength(0);

      // 任务事实：办成（底账执行行 completed）。
      const done = sim.doneOf(messageId);
      expect(done).toBeDefined();
      expect(done!.executions).toHaveLength(1);
      expect(done!.executions[0]!.status).toBe('completed');

      // 执行真值：审计恰好 1 行执行，期间是 202611（固定时钟换算出的月份）。
      const executed = auditRowsOf(sim.execStateDir).filter((row) => row.script === 'dummy.query');
      expect(executed).toHaveLength(1);
      expect(windowOf(executed[0]!)).toBe('202611');

      // Worker 拿到的工具定义：期间参数 description 与执行层声明逐字一致（清单送全）。
      const surfaces = sim.workerToolSurfaces();
      expect(surfaces.length).toBeGreaterThan(0);
      const tools = surfaces.at(-1) as Array<{ name: string; description: string; inputSchema: { properties: Record<string, { description?: string }> } }>;
      const query = tools.find((tool) => tool.name === 'op_dummy_query');
      expect(query).toBeDefined();
      expect(query!.inputSchema.properties['window']?.description).toBe(declaredWindowDesc());
      // 交办正文里没有技能段（Worker 技能链已删的内容级复核）。
      const delegation = messagesTextOf(sim.book.requestMessagesOf('worker', USER_TEXT));
      expect(delegation).not.toContain('域技能');
      expect(delegation).toContain('今天的日期：2026-12-25');
    } finally {
      await sim.close();
    }
  }, 90_000);

  it('W-46 走岔路一：「去年11月」被拒后按正确写法改 202611，审计恰好 2 行、任务办成', async () => {
    const sim = await startWecomSim({ label: 'w46', clockStartAtMs: CLOCK_START, today: () => '2026-12-25' });
    try {
      sim.book.mainTurn(USER_TEXT, [
        toolCallAssistant('task_run', { task: USER_TEXT }),
        (call) => {
          const result = lastToolResultJsonOf(call.messages);
          const summary = typeof result?.['summary'] === 'string' ? result['summary'] : '';
          if (summary === '') throw new Error('Main 脚本没有拿到 task_run 的真实摘要。');
          return textAssistant(summary);
        },
      ]);
      sim.book.workerTask(USER_TEXT, [
        // 第一把：照抄用户话里的「去年11月」（不像期间码）。
        toolCallAssistant('op_dummy_query', { collection: 'beta', window: '去年11月' }),
        (call) => {
          const outcome = lastToolResultJsonOf(call.messages);
          const error = (outcome as { error?: { code?: unknown; retryable?: unknown; details?: { correctForm?: unknown } } } | undefined)?.error;
          // 执行层的拒绝真实到过模型面：确定的码 + 正确写法（details.correctForm）+ 缺参同族 retryable:true。
          expect(error?.code).toBe('WINDOW_INVALID');
          expect(error?.retryable).toBe(true);
          expect(typeof error?.details?.correctForm).toBe('string');
          // 按返回的正确写法（交办日期换算出的期间码）再调。
          return toolCallAssistant('op_dummy_query', { collection: 'beta', window: previousMonthCodeOf(dateFactFrom(call)) });
        },
        (call) => textAssistant(describeOutcome(lastToolResultJsonOf(call.messages)!)),
      ]);
      const messageId = sim.sendText(USER_TEXT);
      await sim.waitFor('岔路一终帧', () => sim.finalBubbles().length === 1);

      // 用户拿到结果（beta 202611 有 3 条：500/300/200，来自真实执行层返回）。
      const reply = sim.finalBubbles()[0]!.content;
      expect(reply).toContain('3 条');
      expect(sim.leakHits()).toHaveLength(0);

      // 任务事实是办成：底账两行执行如实记（第一次 failed、重调 completed），末行 completed。
      const done = sim.doneOf(messageId);
      expect(done).toBeDefined();
      expect(done!.executions).toHaveLength(2);
      expect(done!.executions[0]!.status).toBe('failed');
      expect(done!.executions[1]!.status).toBe('completed');

      // 审计恰好 2 行执行：一次错（去年11月）、一次对（202611）。
      const executed = auditRowsOf(sim.execStateDir).filter((row) => row.script === 'dummy.query');
      expect(executed).toHaveLength(2);
      expect(windowOf(executed[0]!)).toBe('去年11月');
      expect(windowOf(executed[1]!)).toBe('202611');
    } finally {
      await sim.close();
    }
  }, 90_000);

  it('W-47 走岔路二：调工具面上没有的入口——零执行、Worker 得到明确拒绝、任务仍有交代', async () => {
    const sim = await startWecomSim({ label: 'w47', clockStartAtMs: CLOCK_START, today: () => '2026-12-25' });
    try {
      sim.book.mainTurn(USER_TEXT, [
        toolCallAssistant('task_run', { task: USER_TEXT }),
        (call) => {
          const result = lastToolResultJsonOf(call.messages);
          const summary = typeof result?.['summary'] === 'string' ? result['summary'] : '';
          if (summary === '') throw new Error('Main 脚本没有拿到 task_run 的真实摘要。');
          return textAssistant(summary);
        },
      ]);
      sim.book.workerTask(USER_TEXT, [
        // 机械事实①：入口不在工具面上——Worker 收到的工具定义快照里没有 op_dummy_proposal
        //（model_visible:false 不进模型可见面；这是「工具面上没有」的直接证据，与发起前的
        // 允许集拒绝是两道闸）。
        (call) => {
          const surfaces = sim.workerToolSurfaces();
          expect(surfaces.length).toBeGreaterThan(0);
          const tools = surfaces.at(-1) as Array<{ name: string }>;
          expect(tools.some((tool) => tool.name === 'op_dummy_proposal')).toBe(false);
          return toolCallAssistant('op_dummy_proposal', { payload: '随便给的一个载荷' });
        },
        (call) => {
          const result = lastToolResultOf(call.messages);
          // 明确的拒绝到了模型面（错误工具结果），不是静默吞掉。
          expect(result).toBeDefined();
          expect(result!.isError).toBe(true);
          expect(result!.text.trim()).not.toBe('');
          return textAssistant('这个入口我这边没有，这次没有办成、也没有查询到任何数据。要查记录的话我可以按你说的集合和期间直接查。');
        },
      ]);
      const messageId = sim.sendText(USER_TEXT);
      await sim.waitFor('岔路二终帧', () => sim.finalBubbles().length === 1);

      // 任务最后仍有交代（1 条回复），且如实（不宣称查到了）。
      const reply = sim.finalBubbles()[0]!.content;
      expect(reply).toContain('没有办成');
      expect(reply).not.toContain('条');
      expect(sim.leakHits()).toHaveLength(0);

      // 那次零执行：底账无执行行、审计无任何执行记录（提案入口与查询都没发起）。
      const done = sim.doneOf(messageId);
      expect(done).toBeDefined();
      expect(done!.executions).toHaveLength(0);
      const rows = auditRowsOf(sim.execStateDir);
      expect(rows.filter((row) => row.script === 'dummy.proposal')).toHaveLength(0);
      expect(rows.filter((row) => row.script === 'dummy.query')).toHaveLength(0);
    } finally {
      await sim.close();
    }
  }, 90_000);
});
