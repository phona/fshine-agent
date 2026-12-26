/**
 * 清单送全（worker-manifest-delivery 切片）单元用例：
 *   ① 参数说明逐字透传：执行层 `operation list --json` 声明的 `desc` 原样出现在 Worker
 *      op_* 工具 schema 的 description 上——宿主不解释、不补写（判据红线：宿主不按
 *      名字/描述猜语义，所以只透传，不加工）。
 *   ② 工具说明用 label：op_* 工具 description 里的业务名来自执行层 label（既有行为钉住）。
 *   ③ 缺省 desc = 字段不出现（描述缺失时工具面与切片前逐字节一致）。
 *   ④ 交办里写今天的日期：renderWorkerDelegation 的机械事实行「今天的日期：YYYY-MM-DD」，
 *      日期来自可注入时钟（createSession 的 `today` 注入贯穿到 Worker 委派正文）。
 *   ⑤ 删链守卫（每条都能变红）：
 *      · ContextProfileConfig 没有 skillRoots / knowledgePaths / sensitivePaths / workerTimeoutMs；
 *      · loadConfig 对旧 YAML 里的 skillRoots 原样忽略（不拒启、不进 profile）；
 *      · renderWorkerDelegation 输入没有 skills；RuntimeOptions / TaskExecutorOptions
 *        没有 workerSkills；worker-skills 模块不再导出 Worker 装载（loadWorkerSkills）。
 */
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import type { ContextProfileConfig } from '@fshine/contracts';
import { loadConfig } from '@fshine/core';
import type { CapabilityManifest } from '@fshine/contracts/execution-contract';
import { createDummyCliClient } from './src/dummy-cli-client';
import {
  createSession,
  renderWorkerDelegation,
  workerOperationTool,
  workerOperationTools,
  type RuntimeOptions,
  type TaskExecutorOptions,
} from './src/execution-runtime';
import * as workerSkillsModule from './src/worker-skills';
import type { DriverMessage, TurnDriver, TurnDriverResult } from './src/driver-contract';
import type { ExecutionClient, ExecutionOutcome } from '@fshine/contracts/execution-contract';

const REPO_ROOT = path.resolve(__dirname, '..', '..');
const FIXTURE_ROOT = path.join(REPO_ROOT, 'scripts', 'eval', 'fixtures', 'dummy-platform');

const stubRoots: string[] = [];
const tempDirs: string[] = [];

afterEach(() => {
  for (const dir of stubRoots.splice(0)) rmSync(dir, { recursive: true, force: true });
  for (const dir of tempDirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function tempDir(prefix: string): string {
  const dir = mkdtempSync(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

function baseEnv(): NodeJS.ProcessEnv {
  return { PATH: process.env['PATH'], HOME: process.env['HOME'], TMPDIR: process.env['TMPDIR'] };
}

/** 最小执行客户端假件（单只读 operation；createSession 贯穿用）。 */
class FakeClient implements ExecutionClient {
  async capabilities(): Promise<CapabilityManifest> {
    return {
      contractVersion: 1,
      operations: [{ name: 'dummy.query', label: 'query records', args: [{ name: '--collection', required: true }] }],
    };
  }

  async execute(): Promise<ExecutionOutcome> {
    return { status: 'completed', data: { ok: true } };
  }
}

/** 一次性 Worker 驱动：记录收到的 user 消息文本后即收工（不调模型）。 */
function capturingWorkerDriver(): { driver: TurnDriver; texts: () => string[] } {
  const texts: string[] = [];
  const driver: TurnDriver = {
    async run(input): Promise<TurnDriverResult> {
      for (const message of input.messages) {
        const record = message as { role?: unknown; content?: unknown };
        if (record.role !== 'user') continue;
        const content = record.content;
        if (typeof content === 'string') texts.push(content);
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

/** 一次性 Main 驱动：委派一次 task_run 后收汇报。 */
function delegatingMainDriver(): TurnDriver {
  return {
    async run(input): Promise<TurnDriverResult> {
      await input.exec('task_run', { task: '查询 beta 上个月的记录' });
      const message = {
        role: 'assistant',
        content: [{ type: 'text', text: '已交办。' }],
        timestamp: Date.now(),
      } as unknown as DriverMessage;
      return { text: '已交办。', messages: [message] } as unknown as TurnDriverResult;
    },
  };
}

describe('① 参数说明逐字透传（真夹具清单 → 适配器 → op_* 工具 schema）', () => {
  it('dummy.query 的 --window / --collection desc 原样出现在 op_dummy_query 的 schema description 上', async () => {
    const stateDir = tempDir('op-desc-state-');
    const client = createDummyCliClient({ root: FIXTURE_ROOT, gateway: 'bin/dummy', stateDir, env: baseEnv() });
    const manifest = await client.capabilities();
    const tools = workerOperationTools(manifest);
    const query = tools.find((tool) => tool.name === 'op_dummy_query');
    expect(query).toBeDefined();
    const properties = query!.inputSchema.properties as Record<string, { description?: unknown }>;
    // 逐字：与执行层清单声明一字不差（先读清单原件做同源对照，防夹具文案漂移时测试失真）。
    const listing = JSON.parse(
      readFileSync(path.join(REPO_ROOT, 'scripts', 'eval', 'fixtures', 'platforms', 'dummy-platform', 'capabilities.json'), 'utf8'),
    ) as { operations: Array<{ name: string; args?: { flags?: Array<{ flag: string; desc?: string }> } }> };
    const declaredQuery = listing.operations.find((operation) => operation.name === 'dummy.query')!;
    const windowDecl = declaredQuery.args!.flags!.find((flag) => flag.flag === '--window')!;
    const collectionDecl = declaredQuery.args!.flags!.find((flag) => flag.flag === '--collection')!;
    expect(typeof windowDecl.desc).toBe('string');
    expect(properties['window']?.description).toBe(windowDecl.desc);
    expect(properties['collection']?.description).toBe(collectionDecl.desc);
  });

  it('载荷型位置参数（dummy.prepare 的 records）desc 同样逐字透传', async () => {
    const stateDir = tempDir('op-desc-state-');
    const client = createDummyCliClient({ root: FIXTURE_ROOT, gateway: 'bin/dummy', stateDir, env: baseEnv() });
    const manifest = await client.capabilities();
    const tools = workerOperationTools(manifest);
    const prepare = tools.find((tool) => tool.name === 'op_dummy_prepare');
    expect(prepare).toBeDefined();
    const properties = prepare!.inputSchema.properties as Record<string, { description?: unknown }>;
    expect(typeof properties['records']?.description).toBe('string');
    // 逐字：与声明原件同源对照（2026-12-25 第 3 轮改写文面后不再硬编码文案，防文案再动时断言失真）。
    const listing = JSON.parse(
      readFileSync(path.join(REPO_ROOT, 'scripts', 'eval', 'fixtures', 'platforms', 'dummy-platform', 'capabilities.json'), 'utf8'),
    ) as { operations: Array<{ name: string; args?: { positional?: Array<{ name?: string; desc?: string }> } }> };
    const declaredPrepare = listing.operations.find((operation) => operation.name === 'dummy.prepare')!;
    const recordsDecl = declaredPrepare.args!.positional!.find((entry) => entry.name === 'records')!;
    expect(properties['records']?.description).toBe(recordsDecl.desc);
  });

  it('工具说明用 label：op_dummy_query 的 description 携带执行层 label（与声明原件同源逐字对照）', async () => {
    const stateDir = tempDir('op-desc-state-');
    const client = createDummyCliClient({ root: FIXTURE_ROOT, gateway: 'bin/dummy', stateDir, env: baseEnv() });
    const manifest = await client.capabilities();
    const tools = workerOperationTools(manifest);
    const query = tools.find((tool) => tool.name === 'op_dummy_query');
    expect(query).toBeDefined();
    // 与声明原件的 labels 旁表同源：工具说明逐字携带执行层 label（2026-12-25 第 3 轮改中文后仍钉住该行为）。
    const listing = JSON.parse(
      readFileSync(path.join(REPO_ROOT, 'scripts', 'eval', 'fixtures', 'platforms', 'dummy-platform', 'capabilities.json'), 'utf8'),
    ) as { labels?: Record<string, string> };
    const declaredLabel = listing.labels?.['dummy.query'];
    expect(typeof declaredLabel).toBe('string');
    // 先钉住标签非空白：纯空白标签能过夹具加载器，而下面的 toContain 对它恒真，守卫会静默失效
    // （空串会被加载器拒绝、本来就会红，不在此列；绊线 2026-12-26 审计时亲手做过）。
    expect(declaredLabel!.trim().length).toBeGreaterThan(0);
    expect(query!.description).toContain(declaredLabel!);
  });

  it('desc 与 payload schema 自带 description 的优先级：带 desc 时 desc 覆盖，不带 desc 时保留 schema 原文', () => {
    const schemaOriginal = { type: 'array', description: 'SCHEMA-ORIGINAL-DESCRIPTION', items: { type: 'string' } };
    const tool = workerOperationTool({
      name: 'stub.write',
      label: '写入',
      args: [
        { name: '--with-desc', required: false, desc: 'DECLARED-DESC', payload: { schema: schemaOriginal } },
        { name: '--without-desc', required: false, payload: { schema: schemaOriginal } },
      ],
    });
    const properties = tool.inputSchema.properties as Record<string, Record<string, unknown>>;
    // 带 desc：description 是执行层自述的说明，schema 原文的那句被覆盖；schema 其余键原样保留。
    expect(properties['with-desc']).toEqual({ ...schemaOriginal, description: 'DECLARED-DESC' });
    // 不带 desc：schema 原文的 description 留在工具面上（与切片前逐字节一致）。
    expect(properties['without-desc']).toEqual(schemaOriginal);
  });

  it('执行层未声明 desc 的参数：schema 不出现 description 键（缺省 = 与切片前逐字节一致）', async () => {
    const root = tempDir('op-desc-stub-');
    stubRoots.push(root);
    mkdirSync(path.join(root, 'bin'), { recursive: true });
    const stub = path.join(root, 'bin', 'stub');
    writeFileSync(stub, [
      '#!/usr/bin/env node',
      `const operations = [{ name: 'stub.plain', access: 'read', args: { flags: [{ flag: '--collection', required: true, style: 'name' }] } }];`,
      `if (process.argv[2] === 'operation' && process.argv[3] === 'list') { process.stdout.write(JSON.stringify({ operations })); process.exit(0); }`,
      'process.exit(9);',
      '',
    ].join('\n'));
    chmodSync(stub, 0o755);
    const stateDir = tempDir('op-desc-state-');
    const client = createDummyCliClient({ root, gateway: 'bin/stub', stateDir, env: baseEnv() });
    const manifest = await client.capabilities();
    const tools = workerOperationTools(manifest);
    expect(tools).toHaveLength(1);
    const properties = tools[0]!.inputSchema.properties as Record<string, Record<string, unknown>>;
    expect(Object.hasOwn(properties['collection'] ?? {}, 'description')).toBe(false);
  });

  // contracts 注释（execution-contract.ts 的 ExecutionArgDeclaration.desc）曾说
  // 「缺省/非字符串/空串 = 字段不出现」——只有「缺省」成立。以下两条按 argJsonSchema 的
  // 实际行为钉住空串与非字符串分支（执行层是外部进程，清单 JSON 不受 TS 类型面约束，
  // 这两个值运行时真实可达）；注释已改为与行为一致，这两条守卫防注释再次漂移。
  it('desc 为空串：description 键出现且值为空串（argJsonSchema 只对 undefined 省略）', () => {
    const tool = workerOperationTool({
      name: 'stub.blank',
      label: 'blank',
      args: [{ name: '--collection', required: true, desc: '' }],
    });
    const properties = tool.inputSchema.properties as Record<string, Record<string, unknown>>;
    expect(Object.hasOwn(properties['collection'] ?? {}, 'description')).toBe(true);
    expect(properties['collection']!['description']).toBe('');
  });

  it('desc 为非字符串（如数字）：原样进 description（逐字透传不整形）', () => {
    const tool = workerOperationTool({
      name: 'stub.numeric',
      label: 'numeric',
      args: [{ name: '--collection', required: true, desc: 42 as unknown as string }],
    });
    const properties = tool.inputSchema.properties as Record<string, Record<string, unknown>>;
    expect(Object.hasOwn(properties['collection'] ?? {}, 'description')).toBe(true);
    expect(properties['collection']!['description']).toBe(42);
  });
});

describe('② 交办里写今天的日期（可注入时钟）', () => {
  const manifest: CapabilityManifest = {
    contractVersion: 1,
    operations: [{ name: 'dummy.query', label: 'query records', args: [{ name: '--collection', required: true }] }],
  };

  it('renderWorkerDelegation 带 today 时输出「今天的日期：<值>」，紧跟任务正文', () => {
    const text = renderWorkerDelegation({ task: '查 beta 上个月的记录', manifest, today: '2026-12-25' });
    expect(text).toContain('今天的日期：2026-12-25');
    // 位置：机械事实在「本次任务」段内、任务正文之后。
    const taskIndex = text.indexOf('## 本次任务');
    const dateIndex = text.indexOf('今天的日期：2026-12-25');
    expect(dateIndex).toBeGreaterThan(taskIndex);
    expect(text.indexOf('## 可调用的操作')).toBeGreaterThan(dateIndex);
  });

  it('反向绊线：today 是别的日期时不得出现别的日期值（断言不是恒真）', () => {
    const text = renderWorkerDelegation({ task: '查 beta', manifest, today: '2026-11-18' });
    expect(text).toContain('今天的日期：2026-11-18');
    expect(text).not.toContain('2026-12-25');
  });

  it('createSession 注入 today 后，Worker 委派正文携带同一日期（贯穿到真实交办）', async () => {
    const worker = capturingWorkerDriver();
    const session = await createSession({
      principalId: 'wecom:user-a',
      sessionId: 'conv-desc-date',
      client: new FakeClient(),
      allowedOperations: ['dummy.query'],
      mainDriver: delegatingMainDriver(),
      workerDriver: worker.driver,
      mainSystemPrompt: 'main',
      today: () => '2026-12-25',
    });
    await session.send('查一下 beta 上个月的记录');
    const texts = worker.texts();
    expect(texts.length).toBeGreaterThan(0);
    expect(texts[0]).toContain('今天的日期：2026-12-25');
  });

  // 「缺省 = 系统当天」（contract.md §5、date-period README）的守卫：不注入时钟时，
  // 交办正文仍带日期机械事实行，且值 = 系统当天（格式与取值都断言）。
  // 绊线：把 defaultToday 改坏（返回空串）本用例必红——空串按缺省口径不写日期行；
  // 删掉 `?? defaultToday` 的接线则 undefined() 直接抛错，同样红。后台风
  // （createTaskExecutor）同款守卫见 packages/agent/today-injection-seams.test.ts。
  it('缺省时钟 = 系统当天：不注入 today 时交办正文带系统日期行（格式与取值）', async () => {
    const systemDate = (): string => {
      const now = new Date();
      return `${now.getFullYear()}-${String(now.getMonth() + 1).padStart(2, '0')}-${String(now.getDate()).padStart(2, '0')}`;
    };
    const before = systemDate();
    const worker = capturingWorkerDriver();
    const session = await createSession({
      principalId: 'wecom:user-a',
      sessionId: 'conv-desc-date-default',
      client: new FakeClient(),
      allowedOperations: ['dummy.query'],
      mainDriver: delegatingMainDriver(),
      workerDriver: worker.driver,
      mainSystemPrompt: 'main',
      // 不注入 today：走 defaultToday 缺省（系统当天）。
    });
    await session.send('查一下 beta 上个月的记录');
    const after = systemDate();
    const texts = worker.texts();
    expect(texts.length).toBeGreaterThan(0);
    const match = (texts[0] ?? '').match(/今天的日期：(\d{4}-\d{2}-\d{2})/);
    expect(match, '交办正文带「今天的日期：YYYY-MM-DD」行').not.toBeNull();
    // 取值 = 系统当天（容许测试跨零点：等于运行前后任一天的本地日期）。
    expect([before, after], '日期值 = 系统当天').toContain(match![1]!);
  });

  // 「宿主只给事实，不替 Worker 换算」（contract.md §5 与 renderWorkerDelegation 注释）的守卫：
  // 交办正文是宿主自己生成的文本，对它做机械检查是允许的（不是模型行为判据）。
  // 想拦的失败形态：宿主把「上个月」这类相对期间自己换算成六位期间码写进正文（越权替模型
  // 换算，模型就被剥夺了按机械事实自行推理的面）；判据红线允许这类格式检查（YYYYMM 数字形状），
  // 且只针对宿主生成面，不判模型输出。误伤面：用户原话自带期间码时正文照常透传——见下一
  // 条对照用例（负例绊线：有人「顺手」过滤原话期间码也会红）。
  it('宿主不替 Worker 换算：用户原话不含期间码时，正文不出现宿主自算的六位期间码', () => {
    const text = renderWorkerDelegation({ task: '查 beta 上个月的记录', manifest, today: '2026-12-25' });
    // 宿主若替模型把「上个月」换算成 202611 并写进正文，这里必红。
    expect(text).not.toContain('202611');
    // 通用形状：整份宿主生成文本里没有任何六位数字串（日期行 YYYY-MM-DD 带连字符，不匹配）。
    expect(/\d{6}/.test(text)).toBe(false);
  });

  it('对照（负例绊线）：用户原话自带期间码时照常逐字透传——宿主不加、也不删', () => {
    const text = renderWorkerDelegation({ task: '查 beta 202611 的记录', manifest, today: '2026-12-25' });
    // 原话里的 202611 来自用户，必须原样保留（宿主不是过滤器）；它不是宿主算的。
    expect(text).toContain('查 beta 202611 的记录');
  });
});

describe('③ 删链守卫（每条都能变红：复活对应键/参数/导出即编译失败或断言红）', () => {
  // 类型面守卫：字段复活 = 本文件编译失败（测试红）。
  type ProfileKeys = keyof ContextProfileConfig;
  const noSkillRoots: 'skillRoots' extends ProfileKeys ? true : false = false;
  const noKnowledgePaths: 'knowledgePaths' extends ProfileKeys ? true : false = false;
  const noSensitivePaths: 'sensitivePaths' extends ProfileKeys ? true : false = false;
  const noWorkerTimeoutMs: 'workerTimeoutMs' extends ProfileKeys ? true : false = false;
  it('ContextProfileConfig 没有 skillRoots / knowledgePaths / sensitivePaths / workerTimeoutMs', () => {
    expect(noSkillRoots).toBe(false);
    expect(noKnowledgePaths).toBe(false);
    expect(noSensitivePaths).toBe(false);
    expect(noWorkerTimeoutMs).toBe(false);
  });

  type DelegationInput = Parameters<typeof renderWorkerDelegation>[0];
  const noSkillsParam: 'skills' extends keyof DelegationInput ? true : false = false;
  it('renderWorkerDelegation 输入没有 skills（交办不再注入域技能段）', () => {
    expect(noSkillsParam).toBe(false);
  });

  it('交办文本不含「域技能」段（内容级复核，与类型守卫互补）', () => {
    const manifest: CapabilityManifest = {
      contractVersion: 1,
      operations: [{ name: 'dummy.query', args: [] }],
    };
    const text = renderWorkerDelegation({ task: '查 beta', manifest, today: '2026-12-25' });
    expect(text).not.toContain('域技能');
    expect(text).not.toContain('SKILL.md');
  });

  type RuntimeOptionKeys = keyof RuntimeOptions;
  type ExecutorOptionKeys = keyof TaskExecutorOptions;
  const noRuntimeWorkerSkills: 'workerSkills' extends RuntimeOptionKeys ? true : false = false;
  const noExecutorWorkerSkills: 'workerSkills' extends ExecutorOptionKeys ? true : false = false;
  it('RuntimeOptions / TaskExecutorOptions 没有 workerSkills 选项', () => {
    expect(noRuntimeWorkerSkills).toBe(false);
    expect(noExecutorWorkerSkills).toBe(false);
  });

  it('worker-skills 模块不再导出 Worker 装载（loadWorkerSkills / WorkerSkill）', () => {
    expect(Object.keys(workerSkillsModule)).not.toContain('loadWorkerSkills');
    expect('loadWorkerSkills' in workerSkillsModule).toBe(false);
  });

  it('loadConfig 对旧 YAML 里的 skillRoots / workerTimeoutMs / knowledgePaths / sensitivePaths 原样忽略（不拒启、不进 profile）', () => {
    const dir = tempDir('op-desc-cfg-');
    const file = path.join(dir, 'agent.yaml');
    writeFileSync(file, [
      'principals: {}',
      'contextProfiles:',
      '  legacy:',
      '    root: /opt/x',
      '    gateway: bin/dummy',
      '    skillRoots: [".agents/skills-serve"]',
      '    workerTimeoutMs: 600000',
      '    knowledgePaths: ["docs/"]',
      '    sensitivePaths: [".env"]',
      '',
    ].join('\n'), 'utf8');
    // 不抛（旧部署配置不拒启）；键不进 profile（零消费 = 零投影）。
    const config = loadConfig({ yamlPath: file, env: {} });
    const profile = config.contextProfiles['legacy']!;
    expect(profile).toBeDefined();
    expect('skillRoots' in profile).toBe(false);
    expect('workerTimeoutMs' in profile).toBe(false);
    expect('knowledgePaths' in profile).toBe(false);
    expect('sensitivePaths' in profile).toBe(false);
  });
});
