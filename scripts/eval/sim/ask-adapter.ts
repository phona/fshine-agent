/**
 * SimCase 薄机制 · 被测系统适配器（复用 `scripts/ask-runtime.ts` 的生产同源装配）。
 *
 * 只在 `scripts/eval/sim` 内做**接线**：把 `assembleAskRuntime` 产出的 `Session.send`
 * 投影成 `SimSystemUnderTest`。不改产品码、不加任何宿主机制、不引框架/服务/数据库。
 *
 * 诚实边界（不编造）：
 *   · 用量只从**公开只读**的 `Session.transcript()` 派生（Pi 原生 assistant 消息带 usage）：
 *     按 assistant 消息的 `usage.totalTokens` 做累计差分，逐个新调用记 `kind: main`；
 *     转录里若拿不到任何 usage → `calls` 留 undefined，记账标注不可得，不补零；
 *     `summary/retry/overflow_recovery` 在转录投影里不可分离 → 不伪造这几类，报告里标注；
 *   · ask 装配没有故障注入接缝 → 注入指令一律回报 `injectionApplied: false`
 *     （唯一例外：锚点未到达时本就无需应用）；
 *   · 本适配器需要 `LLM_API_KEY`（`assembleAskRuntime` 缺省 fail-closed 拒绝），
 *     单元测试一律用确定性假件，不在这里烧真实样本。
 */
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { parse as parseYaml, stringify as stringifyYaml } from 'yaml';
import { assembleAskRuntime } from '../../ask-runtime';
import type { DriverMessage } from '../../../packages/agent/src/driver-contract';
import type { SimSystemCall, SimSystemTurn, SimSystemUnderTest } from './run-library';
import { resolveFixtureDeclaration, type SimFixtureDeclaration } from './cases/fixtures';
import {
  discoverSkillCatalog, skillReadsFromTranscript, unavailableSkillDiscovery,
  type SimSkillDiscovery, type SimSkillRead,
} from './skill-telemetry';

export interface AskRuntimeSystemInput {
  /** 该 trial 独立运行目录（sessionDir 的上层；state.db 也落这里）。 */
  readonly runtimeDir: string;
  readonly sessionId: string;
  readonly principalId?: string;
  readonly env: NodeJS.ProcessEnv;
  /** SimCase fixture binding; unknown ids fail closed. Legacy callers may omit it. */
  readonly fixtureId?: string;
  /** 透传给装配的 argv（只读其中的 --config=）。 */
  readonly argv?: readonly string[];
  /**
   * Main 技能目录（装配参数，非配置键）：同时用于装配与只读发现遥测。
   * 缺省 = 不传，装配走 `<repo>/.agents/skills` 默认发现；遥测记 available=false（不猜）。
   */
  readonly mainSkillsDir?: string;
}

export interface AskRuntimeSystem extends SimSystemUnderTest {
  close(): void;
  /** 系统侧用量是否可观测（false = 转录里没有可用 usage，报告标注不可得）。 */
  usageObservable(): boolean;
}

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../..');

/**
 * 把 SimCase 的 fixtureId 物化成该 trial 独有的装配配置：contextProfile.root 真正指向
 * 声明中的夹具根，而不是只在 envelope 里记一个 id。未知 id 由 resolveFixtureDeclaration
 * fail-closed；本函数不读模型凭据、不启动装配，供确定性测试直接核对选择结果。
 */
export function materializeSimFixtureConfig(runtimeDir: string, fixtureId: string): {
  readonly fixture: SimFixtureDeclaration;
  readonly configPath: string;
} {
  const fixture = resolveFixtureDeclaration(fixtureId);
  const source = path.join(REPO_ROOT, 'config', 'agent.fixture.yaml');
  const config = parseYaml(readFileSync(source, 'utf8')) as {
    readonly contextProfiles?: Record<string, Record<string, unknown>>;
  };
  const profiles = config.contextProfiles;
  if (profiles === undefined || Object.keys(profiles).length !== 1) {
    throw new Error('Sim fixture 装配要求默认配置恰好一个 contextProfile');
  }
  const fixtureRoot = path.resolve(REPO_ROOT, fixture.fixtureRoot);
  for (const profile of Object.values(profiles)) profile['root'] = fixtureRoot;
  mkdirSync(runtimeDir, { recursive: true });
  const configPath = path.join(runtimeDir, 'agent-fixture.yaml');
  writeFileSync(configPath, stringifyYaml(config), 'utf8');
  return { fixture, configPath };
}

interface AssistantUsage {
  readonly key: string;
  readonly tokens: { readonly input: number; readonly output: number; readonly total: number };
}

/**
 * 转录投影里每个有 usage 的 assistant 消息 = 一次可观测模型调用。
 * 投影每次重建，因此用「timestamp|usage」做稳定键去重（不依赖对象身份）。
 */
function assistantUsages(messages: readonly DriverMessage[]): AssistantUsage[] {
  const usages: AssistantUsage[] = [];
  for (const message of messages) {
    if (message.role !== 'assistant') continue;
    const record = message as {
      readonly timestamp?: unknown;
      readonly usage?: { readonly input?: number; readonly output?: number; readonly totalTokens?: number };
    };
    const usage = record.usage;
    if (usage === undefined) continue;
    const total = usage.totalTokens;
    if (typeof total !== 'number' || !Number.isFinite(total) || total <= 0) continue;
    const input = typeof usage.input === 'number' ? usage.input : 0;
    const output = typeof usage.output === 'number' ? usage.output : 0;
    usages.push({
      key: `${typeof record.timestamp === 'number' ? record.timestamp : '?'}|${total}|${input}|${output}`,
      tokens: { input, output, total },
    });
  }
  return usages;
}

/** 用生产同源装配起一个被测系统会话（每 trial 一个实例，目录互不共享）。 */
export async function createAskRuntimeSystem(input: AskRuntimeSystemInput): Promise<AskRuntimeSystem> {
  const explicitConfig = (input.argv ?? []).find((arg) => arg.startsWith('--config='));
  if (input.fixtureId !== undefined && explicitConfig !== undefined) {
    throw new Error('fixtureId 与显式 --config 不得同时提供（避免夹具选择歧义）');
  }
  const selected = input.fixtureId === undefined
    ? undefined
    : materializeSimFixtureConfig(input.runtimeDir, input.fixtureId);
  const argv = selected === undefined
    ? input.argv ?? []
    : [...(input.argv ?? []), `--config=${selected.configPath}`];
  const runtime = await assembleAskRuntime({
    purpose: 'sim-eval',
    argv,
    env: input.env,
    runtimeDir: input.runtimeDir,
    sessionId: input.sessionId,
    ...(input.principalId === undefined ? {} : { principalId: input.principalId }),
    dbPath: path.join(input.runtimeDir, 'state.db'),
    ...(input.mainSkillsDir === undefined ? {} : { mainSkillsDir: input.mainSkillsDir }),
  });
  /** 技能发现读数（只读；未给装配参数 = 不暴露，记 available=false）。 */
  const skillProbe = input.mainSkillsDir === undefined
    ? undefined
    : await discoverSkillCatalog({ mainSkillsDir: input.mainSkillsDir });
  const filesByName = skillProbe?.filesByName;
  const absoluteRoots = skillProbe?.absoluteRoots ?? [];
  /** 已上报过的 skill 读取（toolCallId 去重；转录重投影/压缩丢弃旧消息也不重报）。 */
  const reportedSkillReads = new Set<string>();
  /** 已上报过的 assistant 调用键（转录重投影是只读的；压缩丢弃旧消息也不重报）。 */
  const seen = new Set<string>();
  let observable = false;
  return {
    async send(text, ctx): Promise<SimSystemTurn> {
      const turn = await runtime.session.send(text, ctx.signal);
      const transcript = runtime.session.transcript();
      const fresh: SimSystemCall[] = [];
      for (const usage of assistantUsages(transcript)) {
        observable = true;
        if (seen.has(usage.key)) continue;
        seen.add(usage.key);
        fresh.push({ kind: 'main', tokens: usage.tokens, tokensObserved: true });
      }
      // 技能读取遥测：从同一份只读转录派生，按 toolCallId 去重（轮次由用户消息序号机械标注）。
      const freshSkillReads: SimSkillRead[] = [];
      for (const read of await skillReadsFromTranscript({
        messages: transcript,
        ...(filesByName === undefined ? {} : { filesByName }),
        absoluteRoots,
      })) {
        if (reportedSkillReads.has(read.toolCallId)) continue;
        reportedSkillReads.add(read.toolCallId);
        freshSkillReads.push(read);
      }
      // 一次 usage 都没拿到 → undefined（run.ts 据此标注系统面记账不可得，不补零）。
      const calls: SimSystemCall[] | undefined = observable ? fresh : undefined;
      return {
        visibleReply: turn.reply,
        toolCalls: turn.executions.length,
        events: 0,
        executions: turn.executions.map((execution) => ({
          operation: execution.operation,
          status: execution.status,
          object: execution.requestId,
          // U3：逻辑操作身份逐条透传（写场景的「同一身份不得重复执行」判定靠它）。
          ...(execution.dispatchKey === undefined ? {} : { dispatchKey: execution.dispatchKey }),
        })),
        // ask 装配未暴露注入接缝：如实回报未应用（不伪造命中）。
        injectionApplied: false,
        injectionReason: 'ask 装配未暴露注入接缝',
        ...(calls === undefined ? {} : { calls }),
        ...(freshSkillReads.length === 0 ? {} : { skillReads: freshSkillReads }),
      };
    },
    skillDiscovery(): SimSkillDiscovery {
      return skillProbe?.discovery ?? unavailableSkillDiscovery('未提供 mainSkillsDir 装配参数（该面不暴露 catalog）');
    },
    close() {
      runtime.close();
    },
    usageObservable() {
      return observable;
    },
  };
}
