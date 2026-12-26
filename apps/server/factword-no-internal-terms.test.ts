/**
 * P1 事实文本去内部词（PM/QA 真模型验收）：源头修复的回归锁。
 *
 * 判据（每条含反向绊线，实测读数见文件末）：
 *   ① 回合结束事实 taskRoundFactsText 不含「执行层/执行端」，且喂账本事实 + worker 汇报原文
 *      （不喂回合级结局词：没有 `[任务完成]`/`[任务失败]`/「办完了」投影）；
 *   ③ 模型协议提示（工具描述/协议/Worker 提示/默认称谓）不含内部词——这些字符串进模型上下文，
 *      模型会照着说（真模型实跑证据里出现过「执行层给出的确认摘要」「执行端写入后已读回核对」）；
 *   ④ 超时回执事实（dummy-cli 适配器）不含内部词，且保留超时数值、没有回执、无法确认语义；
 *   ⑤ Main 系统提示正文（agent.md 经 applyExecutorLabel 渲染后的最终文本）无内部词；
 *   ⑥ Worker 系统提示常量（2026-11-24 O-6 删 `renderWorkerSystemPrompt`/workspaceRoot 注入后，
 *      Worker 提示恒为该常量，无渲染参数化）无内部词；
 *   ⑦ 回合结束事实链（宿主喂账本事实 → taskRoundFactsText）无内部词；
 *   ⑫ 宿主自己写的用户可见文本（兜底句/通知/回执/事实链）不含结构化块形状
      （工具调用块标记；JSON 字面量那半 2026-11-25 按 debt R-6 删了，见
      packages/agent/src/user-visible-scan 的 findStructuredBlockHits 注释）——2026-11-24 补 live P0 ① 的闸。
 * 内部词含「执行层 / 执行端 / 确认凭据 / 宿主 / 委派 / 能力快照 / 执行面 / 凭据」——都是不该
 * 出现在给模型/用户文本里的宿主内部形态（2026-11-20 扩面：复核发现 run_js 描述/续跑注记/
 * 后台文件提示/技能正文里仍有漏网）。内部词是确定性事实，不是模型行为评估。
 */
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import {
  failureFallbackFactText,
  failureTextFor,
  taskCancelledFactText,
  taskCompletionFallbackText,
  taskRoundFactsText,
  taskRestartFactText,
  taskWaitingUserFactText,
  waitingUserFallbackText,
} from './task-completion-delivery';
import { executionLineText } from './pending-confirmation-facts';
import { findStructuredBlockHits } from '../../packages/agent/src/user-visible-scan';
import { failureMessageFor } from '../../packages/agent/src/user-facing-failure';
import { renderNotification } from '../../packages/agent/src/notification-render';
import { formatFileAck } from '@fshine/contracts';
import { createDummyCliClient } from '../../packages/agent/src/dummy-cli-client';
import {
  TASK_RUN_TOOL_DESCRIPTION,
  TASK_RUN_TOOL_SCHEMA,
  MAIN_PROTOCOL_NOTE,
  MAIN_PROTOCOL_NOTE_WITH_WRITES,
  WORKER_SYSTEM_PROMPT,
  TASK_CANCEL_TOOL_DESCRIPTION,
  RUN_JS_TOOL_DESCRIPTION,
  WORKER_RUN_JS_TOOL_DESCRIPTION,
  RUN_JS_TOOL_SCHEMA,
  BACKGROUND_FILE_MANIFEST_HINT,
  longTaskResumeNote,
  renderWorkerDelegation,
  workerDelegationManifest,
  createSession,
} from '../../packages/agent/src/execution-runtime';
import { DEFAULT_EXECUTOR_LABEL, loadAgentProfile, applyExecutorLabel } from '../../packages/agent/src/agent-profile';
import type { CapabilityManifest, ExecutionClient, ExecutionOutcome, ExecutionRequest } from '@fshine/contracts/execution-contract';
import type { TurnDriver } from '../../packages/agent/src/driver-contract';

const INTERNAL = /执行层|执行端|确认凭据|宿主|委派|能力快照|执行面|凭据/;

describe('完成/失败事实文本：不含内部词，保留关键事实', () => {
  it('① 回合结束事实：喂 executions + replyText（不做成败结论），无内部词', () => {
    const fact = taskRoundFactsText({
      name: '汇总那件事',
      report: '共 7 条。',
      ledger: ['1. dummy.query — completed'],
    });
    expect(fact).not.toMatch(INTERNAL);
    // 事实面：worker 汇报原文逐字 + 逐笔执行行都在（Main 自己判做没做成）。
    expect(fact).toContain('共 7 条。');
    expect(fact).toContain('dummy.query — completed');
    // 不喂回合级结局词（'[任务完成]'/'[任务失败]'/'办完了' 都是投影，已退役）。
    expect(fact.startsWith('[任务完成]')).toBe(false);
    expect(fact.startsWith('[任务失败]')).toBe(false);
    expect(fact).not.toContain('办完了');
  });
});

describe('模型上下文文本：工具描述/协议提示/Worker 提示不含内部词', () => {
  const taskPropertyDescription = (TASK_RUN_TOOL_SCHEMA.properties as Record<string, { description?: string }>).task?.description ?? '';
  const texts: Array<[string, string]> = [
    ['TASK_RUN_TOOL_DESCRIPTION', TASK_RUN_TOOL_DESCRIPTION],
    ['task 参数描述', taskPropertyDescription],
    ['MAIN_PROTOCOL_NOTE', MAIN_PROTOCOL_NOTE],
    ['MAIN_PROTOCOL_NOTE_WITH_WRITES', MAIN_PROTOCOL_NOTE_WITH_WRITES],
    ['WORKER_SYSTEM_PROMPT', WORKER_SYSTEM_PROMPT],
    ['TASK_CANCEL_TOOL_DESCRIPTION', TASK_CANCEL_TOOL_DESCRIPTION],
    ['DEFAULT_EXECUTOR_LABEL', DEFAULT_EXECUTOR_LABEL],
  ];
  for (const [name, text] of texts) {
    it(`${name} 不含内部词（执行层/执行端/确认凭据/宿主/委派/能力快照/执行面/凭据）`, () => {
      expect(text).not.toMatch(INTERNAL);
    });
  }

  // ⑤ Main 的系统提示正文：agent.md 经 applyExecutorLabel 渲染后的**最终**提示无内部词。
  //    这是模型照着说的最大来源——只测静态常量不够，必须测装到模型上的最终文本。
  it('⑤ agent.md 渲染后的最终系统提示：无内部词，且分工/确认纪律语义仍在', async () => {
    const profile = await loadAgentProfile();
    const rendered = applyExecutorLabel(profile.instructions);
    expect(rendered).not.toMatch(INTERNAL);
    // 语义保留：对象裁决交给助手、显式确认动作、不替用户验证、按需拆开交办。
    expect(rendered).toContain('交给办事助手裁决');
    expect(rendered).toContain('确认是一个显式动作');
    expect(rendered).toContain('由办事助手判定');
    expect(rendered).toContain('拆开交办');
    // 字数上限（与 agent-profile.test.ts 同口径，避免渲染后体量回潮）。
    expect(rendered.length).toBeLessThanOrEqual(1088);
  });

  // ⑥ Worker 系统提示（O-6 后恒为 WORKER_SYSTEM_PROMPT，无工作目录注入块可渲染）：
  //    静态常量之外没有别的形状进 Worker 上下文，覆盖常量本身即可。
  it('⑥ WORKER_SYSTEM_PROMPT：无内部词，且只说「一件活 / 按输入去做 / 用工具报事实」', () => {
    expect(WORKER_SYSTEM_PROMPT).not.toMatch(INTERNAL);
    // 关键语义：你收到一件活、按输入做、用工具报事实（工具按 operation 一一定制，无通用执行工具名）。
    expect(WORKER_SYSTEM_PROMPT).toContain('你接到一件要办的事');
    expect(WORKER_SYSTEM_PROMPT).toContain('用给你的工具把每一步交出去办');
    expect(WORKER_SYSTEM_PROMPT).not.toContain('execute_operation');
  });
});

/**
 * 卸载漏网扩面（2026-11-20 复核）：复核逐条点出 5 类残留——续跑注记 / 后台文件提示 /
 * run_js 工具描述+schema / 技能正文 / 真实 dummy 清单的 payload.schema 英文描述。每条都进
 * 模型上下文（模型照着说），所以按 INTERNAL 词表结构性拦住；不是行为评估。
 */
describe('卸载漏网扩面：续跑注记 / run_js 描述 / 真实清单 / 技能正文', () => {
  it('⑧ longTaskResumeNote（重启续跑）：无内部词，保留「不要重复发起」语义', () => {
    const note = longTaskResumeNote(
      { operation: 'dummy.query', operationId: 'op-1', dispatchKey: 'dk-test', restarted: true, outcome: {} },
      { status: 'completed', data: {} },
    );
    expect(note).not.toMatch(INTERNAL);
    expect(note).toContain('不要重复发起同一操作');
  });

  it('⑧b 后台文件清单提示（BACKGROUND_FILE_MANIFEST_HINT）：无内部词，保留 fileId 引用语义', () => {
    expect(BACKGROUND_FILE_MANIFEST_HINT).not.toMatch(INTERNAL);
    expect(BACKGROUND_FILE_MANIFEST_HINT).toContain('fileId');
  });

  it('⑨ run_js 工具描述与 schema：Main/Worker 两份 + 两个参数描述都无内部词', () => {
    for (const [name, text] of [
      ['RUN_JS_TOOL_DESCRIPTION', RUN_JS_TOOL_DESCRIPTION],
      ['WORKER_RUN_JS_TOOL_DESCRIPTION', WORKER_RUN_JS_TOOL_DESCRIPTION],
      ['code 参数描述', String((RUN_JS_TOOL_SCHEMA.properties as Record<string, { description?: string }>)['code']?.description ?? '')],
      ['inputs 参数描述', String((RUN_JS_TOOL_SCHEMA.properties as Record<string, { description?: string }>)['inputs']?.description ?? '')],
    ] as const) {
      expect(text, name).not.toMatch(INTERNAL);
    }
  });

  it('⑩ 真实 dummy 清单投影：model_visible 的操作投影无内部词（不是合成 manifest）', async () => {
    const root = path.resolve(__dirname, '../../scripts/eval/fixtures/dummy-platform');
    const stateDir = mkdtempSync(path.join(os.tmpdir(), 'factword-manifest-'));
    tempDirs.push(stateDir);
    const client = createDummyCliClient({
      root,
      gateway: 'bin/dummy',
      stateDir,
      env: { PATH: process.env['PATH'], HOME: process.env['HOME'], TMPDIR: process.env['TMPDIR'] },
    });
    const manifest = await client.capabilities();
    // 生产路径：model_visible:false 的 operation 先剔除，再走 workerDelegationManifest 白名单。
    const worker = {
      contractVersion: manifest.contractVersion,
      operations: manifest.operations.filter((op) => op.model_visible !== false),
    };
    const projected = JSON.stringify(workerDelegationManifest(worker));
    for (const term of ['宿主', '委派', '能力快照', '执行面', '凭据', 'the host lints', 'execution layer', 'confirmation handle', 'host -> platform']) {
      expect(projected, `真实清单投影漏进了「${term}」`).not.toContain(term);
    }
    // 选操作/填参数所需仍在（投影没被削空）。
    expect(projected).toContain('dummy.query');
    expect(projected).toContain('"schema"');
  });

  // ⑪（技能正文 dummy-routing/SKILL.md 无内部词）随 worker-manifest-delivery 切片退役：
  // 它守的 Worker 技能正文加载链已整链删除（loadWorkerSkills / 配置键 skillRoots / 交办文本
  // 「## 域技能：」注入），该 SKILL.md 不再进任何模型可见面（夹具目录已删）。「模型可见文本
  // 无内部词」的不变量仍有后继守卫：①a/①b（委派清单与整段交办文本）、⑥（WORKER_SYSTEM_PROMPT）、
  // ⑨（run_js 工具描述）、⑩（真实清单投影），以及 op_* 工具面
  // （packages/agent/worker-op-desc.test.ts：工具说明用执行层 label）。
});

const tempDirs: string[] = [];
afterEach(() => {
  for (const dir of tempDirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

/** 最小挂住网关：call 永不返回，等宿主截断（只认 operation list）。 */
function writeHangingGateway(root: string): void {
  mkdirSync(path.join(root, 'bin'), { recursive: true });
  const script = `#!/usr/bin/env node
const args = process.argv.slice(2);
if (args[0] === 'operation' && args[1] === 'list') {
  process.stdout.write(JSON.stringify({ operations: [{ name: 'stub.hang', access: 'write', args: [] }] }));
  process.exit(0);
}
if (args[0] === 'call') {
  setInterval(() => {}, 1000);  // 永不返回，等宿主截断
} else {
  process.exit(7);
}
`;
  writeFileSync(path.join(root, 'bin', 'stub'), script, { mode: 0o755 });
}

async function timeoutMessage(): Promise<string> {
  const dir = mkdtempSync(path.join(os.tmpdir(), 'factword-timeout-'));
  tempDirs.push(dir);
  const root = path.join(dir, 'stub');
  writeHangingGateway(root);
  const client = createDummyCliClient({
    root,
    gateway: 'bin/stub',
    stateDir: path.join(dir, 'state'),
    env: process.env,
    timeoutMs: 120,
  });
  const outcome = await client.execute({
    requestId: 'req_factword',
    dispatchKey: 'dk_factword',
    operation: 'stub.hang',
    args: {},
  });
  const error = (outcome as { error?: { message?: string } }).error;
  return error?.message ?? '';
}

describe('超时回执事实：无内部词，保留关键事实', () => {
  it('④ execute 超时回执：无内部词，保留超时数值、没有回执、无法确认语义', async () => {
    const message = await timeoutMessage();
    expect(message).not.toMatch(INTERNAL);
    expect(message).toMatch(/120\s*ms/);       // 超时数值保留
    expect(message).toContain('没有收到回执');      // "没有回执" 事实保留
    expect(message).toContain('无法确认');          // 不确定性语义保留（不能变成「没办成」）
    expect(message).toContain('是否');
  });
});

/**
 * ⑦ 回合结束事实链：宿主把账本事实喂给 Main（taskRoundFactsText 的「账本事实」段）→ 模型可见。
 *    S1 事实模型：底账没有结论字段，宿主不合成成败结论——回合事实 = 业务名 + 机械标记 +
 *    逐笔账本事实行 + worker 汇报原文（成与败同一形状，由 Main 自己判）。
 */
const EMPTY_REPORT_REASON = '没产出有效的办理结果汇报，本次任务未完成。';

describe('回合结束事实文本：无内部词，保留账本事实与判断依据', () => {
  it('⑦a taskRoundFactsText（带账本事实行、无汇报）：无内部词，保留「账本事实」与判断交代', () => {
    const fact = taskRoundFactsText({ name: '汇总那件事', ledger: [EMPTY_REPORT_REASON] });
    expect(fact).not.toMatch(INTERNAL);
    expect(fact).toContain('账本事实');            // 账本段仍在
    // 2026-11-24 删提示词补丁：事实不再带「给他一个能做的下一步」这类交互指导（说什么、
    // 给什么下一步归模型）；保留的是「以账本执行事实为准」的判断交代。
    expect(fact).toContain('请判断做没做成');
    expect(fact).not.toContain('下一步');
  });

  /**
   * ⑦b 机械原因（reason）进模型可见事实前与用户可见回复同一把尺：执行层原文里常带前置
   * 技术码 token、服务器路径与「执行层/委派」这类机构自称。清洗只做机械剥离，**不按词表
   * 替换业务原文**——prepared/got 这类可诊断信息必须原样留下（模型要据此改参数）。
   * 反向绊线：reason 不清洗（回退成 `input.reason.replace(...)`）时本用例转红。
   */
  it('⑦b taskRoundFactsText（reason 带技术码/服务器路径/机构自称）：清干净且业务原文逐字保留', () => {
    const rawReason = 'CONFIRMATION_BINDING_MISMATCH 执行层返回：prepared collection=客户 got collection=客户台账'
      + '（日志在 /home/deploy/fshine-agent/tmp/task_d42fffce-1111-4222-8333-444455556666/run.log，供排查）';
    const fact = taskRoundFactsText({ name: '汇总那件事', reason: rawReason });
    expect(fact).not.toMatch(INTERNAL);
    expect(fact).not.toContain('/home/');
    expect(fact).not.toContain('tmp/task_');
    expect(fact).not.toContain('CONFIRMATION_BINDING_MISMATCH'); // 前置技术码 token 剥掉
    expect(fact).toContain('prepared collection=客户 got collection=客户台账'); // 可诊断原文不动
    expect(fact).toContain('机械原因');
  });
});

/**
 * 模型可见面收口（2026-11-20）——三条结构性守卫：删掉实现细节不应影响模型选操作/填参数/
 * 读结果。每条配反向绊线（改回就红，读数见文末记录）。
 */
describe('模型可见面收口：清单投影 / Worker 提示 / 底账投影', () => {
  // ① 能力清单投影：只留 operation 名、参数名、required、payload.schema、一句说明。
  const RICH_MANIFEST = {
    contractVersion: 4,
    operations: [
      {
        name: 'dummy.query',
        label: '查记录',
        weight: 2,
        estimatedSeconds: 30,
        effects: ['read'],
        long_running: false,
        args: [{ name: '--collection', required: true, type: 'name', style: 'name' }],
      },
      {
        name: 'dummy.commit',
        label: '提交',
        weight: 20,
        estimatedSeconds: 1800,
        long_running: true,
        args: [{ name: '--records', required: true, payload: { schema: { type: 'array' } } }],
      },
    ],
  };

  it('①a workerDelegationManifest：不含 weight/estimatedSeconds/effects/style/long_running 字样与内部角色词', () => {
    const projected = JSON.stringify(workerDelegationManifest(RICH_MANIFEST as never));
    for (const term of ['weight', 'estimatedSeconds', 'effects', 'style', 'long_running', '宿主', '委派', '能力快照', '纵深防御', '子进程', '执行面']) {
      expect(projected, `清单投影漏进了「${term}」`).not.toContain(term);
    }
    // 选操作/填参数所需仍在：operation 名、业务参数名（去 `--`）、required、payload.schema、说明。
    expect(projected).toContain('dummy.query');
    expect(projected).toContain('"collection"');
    expect(projected).not.toContain('"--collection"');
    expect(projected).toContain('"required":true');
    expect(projected).toContain('"schema"');
    expect(projected).toContain('查记录');
  });

  it('①b renderWorkerDelegation：整段委派文本也不含上述内部词', () => {
    const text = renderWorkerDelegation({ task: '查记录', manifest: RICH_MANIFEST as never });
    for (const term of ['weight', 'estimatedSeconds', 'effects', 'style', 'long_running', '宿主', '委派', '能力快照', '纵深防御', '子进程', '执行面']) {
      expect(text, `委派文本漏进了「${term}」`).not.toContain(term);
    }
  });

  // ② Worker 提示（O-6 后无渲染函数，直接断言常量）：无内部角色/机制词。
  it('② WORKER_SYSTEM_PROMPT：不含宿主/委派/能力快照/纵深防御/子进程/执行面', () => {
    for (const term of ['宿主', '委派', '能力快照', '纵深防御', '子进程', '执行面']) {
      expect(WORKER_SYSTEM_PROMPT, `Worker 提示漏进了「${term}」`).not.toContain(term);
    }
    // 行为句语义仍在：你收到一件活、按输入做、用工具报事实（工具按 operation 一一定制，无通用执行工具名）。
    expect(WORKER_SYSTEM_PROMPT).toContain('你接到一件要办的事');
    expect(WORKER_SYSTEM_PROMPT).toContain('用给你的工具把每一步交出去办');
    expect(WORKER_SYSTEM_PROMPT).not.toContain('execute_operation');
  });

  it('⑫d 执行行 message 过诊断清洗：服务器路径/机构自称不进模型事实（grok blocking）', () => {
    // 2026-11-24 grok blocking：executionLineText 曾把 error.message 原样拼进模型事实，而同文件
    // 的 taskLedgerFactsOf 对同一批行是先 cleanExecutorDiagnostic 的——两把尺。dummy 就有这种
    // message：`载荷文件读不到：<ENOENT 绝对路径>`（dummy.cjs 的 records 载荷读失败）。
    const line = executionLineText({
      status: 'failed',
      error: {
        code: 'INPUT_NOT_FOUND',
        message: '载荷文件读不到：/srv/fshine-agent/.runtime/eval-r1/state/records.json（ENOENT）——执行层无法读取',
      },
    });
    expect(line).toContain('INPUT_NOT_FOUND');   // code 留给 Main 区分「正常确认闸」与「业务拒绝」
    expect(line).not.toContain('/srv/');          // 服务器路径剥掉
    expect(line).not.toContain('执行层');          // 机构自称替换
    expect(line).toContain('载荷文件读不到');      // 业务原文保留
  });

  it('⑫e 正常同回合确认闸的 code 必须留在模型事实里（Main 要靠它判断提案是否仍有效）', () => {
    // 收口的另一半：code 不清洗。CONFIRMATION_REQUIRED = 同回合没有句柄，是**正常**形状，
    // 提案仍有效；GATE_REFUSE = 业务拒绝。两者 Main 必须能区分，所以 code 原样进事实。
    const gate = executionLineText({
      status: 'refused',
      error: { code: 'CONFIRMATION_REQUIRED', message: 'commit requires a confirmation handle' },
    });
    expect(gate).toContain('CONFIRMATION_REQUIRED');
    expect(gate).toContain('refused');
  });

});

/**
 * ⑫ 宿主写的用户可见文本：不含结构化块形状（2026-11-24 补 live P0 ①「DSML 工具块原样投给用户」）。
 *
 * 为什么单开一条：上面 ①–⑪ 管的是「内部词/内部标识」，管不住「结构化块原样到用户」——
 * 模型把工具调用块当普通文本吐出来时，词表一条都不命中。判据是**机械形状**（格式/泄漏类，
 * 与 packages/agent/src/user-visible-scan 的形状断言同一把尺：实测冻结的四条工具块标记；JSON 字面量是
 * 假设形状，2026-11-25 按 debt R-6 已删），不判语义。
 * 覆盖面 = 宿主**自己写**的那些用户可见文本；模型自己回复里的形状由 eval 批次的
 * scanUserVisibleText 兜（同一形状，零改动生效）。
 */
describe('宿主用户可见文本：无结构化块形状（工具调用块标记；JSON 那半已按 debt R-6 删）', () => {
  /** 宿主写的用户可见文本一样样过形状闸（where 只用于失败定位）。 */
  const hostTexts = (): Array<{ where: string; text: string }> => [
    { where: 'taskCompletionFallbackText', text: taskCompletionFallbackText({ name: '核对单据', resultText: '共 3 条。' }) },
    { where: 'failureFallbackFactText(GATE_REFUSE)', text: failureFallbackFactText({ code: 'GATE_REFUSE', name: '核对单据' }) },
    { where: 'failureMessageFor(denied)', text: failureMessageFor('denied', { subject: 'alpha 集合' }).text },
    { where: 'failureMessageFor(host_fault)', text: failureMessageFor('host_fault').text },
    { where: 'failureMessageFor(invalid_input)', text: failureMessageFor('invalid_input').text },
    { where: 'failureMessageFor(needs_input)', text: failureMessageFor('needs_input', { missing: ['窗口'] }).text },
    { where: 'failureFallbackFactText(zeroExec=unsupported)', text: failureFallbackFactText({ zeroExecReason: 'unsupported', name: '核对单据' }) },
    { where: 'failureFallbackFactText(executor_failed)', text: failureFallbackFactText({ name: '核对单据' }) },
    { where: 'failureFallbackFactText(unknown_result)', text: failureFallbackFactText({ resultUnknown: true, name: '核对单据' }) },
    { where: 'failureFallbackFactText(resourceLimited)', text: failureFallbackFactText({ resourceLimited: true, name: '核对单据' }) },
    { where: 'failureTextFor(failed)', text: failureTextFor('failed') },
    { where: 'failureTextFor(result_unknown)', text: failureTextFor('result_unknown') },
    { where: 'taskCancelledFactText', text: taskCancelledFactText({ name: '核对单据' }) },
    { where: 'taskRestartFactText', text: taskRestartFactText({ name: '核对单据' }) },
    { where: 'taskWaitingUserFactText', text: taskWaitingUserFactText({ name: '核对单据', missing: ['截止日'], summary: '给 alpha 集合追加 2 条记录' }) },
    { where: 'waitingUserFallbackText', text: waitingUserFallbackText({ summary: '给 alpha 集合 W1 追加 2 条记录' }) },
    { where: 'taskRoundFactsText', text: taskRoundFactsText({ name: '核对单据', ledger: [EMPTY_REPORT_REASON], reason: 'CONFIRMATION_BINDING_MISMATCH 执行层返回：prepared collection=客户' }) },
    { where: 'formatFileAck', text: formatFileAck(['名册.xlsx', '工资表.xlsx']) },
  ];

  it('⑫ 每一样宿主文本都不含结构化块形状', () => {
    const hits = findStructuredBlockHits(hostTexts());
    expect(hits.map((hit) => `${hit.where}: ${hit.marker}`)).toEqual([]);
  });

  it('⑫b 通知渲染（7 类）同样不含结构化块形状', () => {
    const kinds = ['accepted', 'started', 'waiting_user', 'resumed', 'user_stop', 'deadline_reached', 'capacity_blocked'] as const;
    const texts = kinds.map((kind) => ({
      where: `renderNotification(${kind})`,
      text: renderNotification({ kind, payload: { at: '2026-11-24T00:00:00.000Z', taskNo: 1, name: '核对单据', missing: ['截止日'], summary: '给 alpha 集合追加 2 条记录' } }),
    }));
    expect(findStructuredBlockHits(texts).map((hit) => `${hit.where}: ${hit.marker}`)).toEqual([]);
  });

  it('⑫c 反向绊线：用 live 实测的 N1 原文过闸必须红（证明闸对真泄漏形状有效）', () => {
    // 2026-11-20 live 首验的真形状（封闭表四条），不是假设形态。逐条证明 findStructuredBlockHits
    // 对它们有效——此前新闸对 `<｜tool call>`（中间带空格）零命中，是假绿。
    for (const n1 of ['<｜｜DSML', '<｜tool', '<invoke', 'parameter name=']) {
      const hits = findStructuredBlockHits([{ where: 'x', text: `前缀${n1}后缀` }]);
      expect(hits.map((hit) => hit.marker), n1).toContain(n1);
    }
    // 并证明它接在宿主文本末尾也照样红（宿主文本本身干净，形状是外来物）。
    const hits = findStructuredBlockHits([{ where: 'x', text: `${taskCompletionFallbackText({ resultText: '共 3 条。' })} <invoke name="x">` }]);
    expect(hits.map((hit) => hit.marker)).toContain('<invoke');
  });
});

/**
 * 反向绊线（2026-11-20 亲跑验证）：
 *   · ⑧：longTaskResumeNote 改回「宿主曾重启」→ 对应守卫红（`not to match …宿主`）；
 *   · ⑧b：BACKGROUND_FILE_MANIFEST_HINT 改回「能力快照…宿主会替换」→ 同红；
 *   · ⑨：RUN_JS_TOOL_DESCRIPTION 改回「宿主物化」→ 红（`not to match …宿主`）；
 *   · ③：MAIN_PROTOCOL_NOTE 改回「本轮执行面只开放查询」→ 红（`not to match …执行面`）；
 *   · ⑪：SKILL.md 改回「行为以执行层返回为准」→ 红（`not to match …执行层`）；
 *   · ⑤：agent.md 改回「组织成委派」→ 红（`not to match …委派`）；
 *   · ⑩：capabilities.json payload.schema.description 改回英文「the host lints…execution layer…
 *     confirmation handle」→ 红（真实 dummy 清单，非合成 manifest——真网关 operation list 取数）。
 * 注：底账失败投影（旧 failureViewOfTask/statusView）用例已随 S1 事实模型删除（底账不再有结论投影）。
 */
