/**
 * 执行层自报清单的形状合规判定（D1–D5、D7；编号跳过 D6 是有意的——D6 已并入 D4）。
 *
 * 定位（编排面 vs 业务面）：纯函数，只读执行层自报清单的字段形状，输出机器可对账的
 * 问题数组；不做任何文件读写、子进程或网络操作；不按操作名、参数名、描述文字猜语义——
 * 同一份清单换成任何名字，判定结果除操作名外不变。
 *
 * 检查定义（档位：must = 协议硬约束；should = 应当项）：
 *   D1 must   ：每个操作的 access 已声明，且是 read/write/scratch 之一。
 *   D2 must   ：每个操作自报 est_seconds，是大于 0 的有限数。
 *   D3 must   ：est_seconds 换算成毫秒后 ≥ 宿主单次调用超时、且对模型可见（model_visible
 *              不是显式 false）的操作，必须 long_running === true；对模型隐藏的操作豁免
 *              ——模型调不到的操作谈不上超时（未声明 model_visible 按可见处理）。超时
 *              毫秒数由调用方传入，缺省 EXECUTION_CALL_TIMEOUT_MS（从 dummy-cli-client
 *              导入，不抄数值）。est_seconds 形状不合法时本条跳过（由 D2 记账）。
 *   D4 should ：access=write 的操作必须能读出「确认面」，三种判据满足任一：
 *              ① 某 flag 名含 confirmation；② 声明了 protocol（非空字符串）；
 *              ③ 与某个有「直接确认面」（判据①或②）的操作共享同一 capability。
 *              判据③只认直接确认面——两个操作不许互为对方作保（循环互保）。
 *              不满足记 should，说明里注明模型可见性（model_visible 不是 false 即可见）。
 *              判据①是名字形状判据，属检查定义给定的下限检查：形状依据是协议确认参数
 *              的拼写（confirmation）；可能漏判大小写变体，不作唯一判负依据（本条本身
 *              就是 should 档）。
 *   D5 must   ：protocol 为 proposal.create 的操作必须有一个带 payload 且 payload.schema
 *              存在的参数；另外任何带了 payload 的参数（无论哪个操作）都必须带 schema，
 *              且 schema 顶层是 object 或 array（或 oneOf/anyOf 的每个分支都是）。
 *              （子句一限于 proposal.create；子句二是全局口径——以冻结定义
 *              docs/ops/execution-layer-conformance.md §2 D5 表行为准，与仓内夹具守卫
 *              scripts/payload-declaration-guard.test.ts ④ 同口径。）
 *   D7 should ：每个操作都声明了非空 capability。
 */
import { EXECUTION_CALL_TIMEOUT_MS } from '../../../packages/agent/src/dummy-cli-client';
import type { RawGatewayOperation } from '../../../packages/agent/src/dummy-cli-client';

/** 检查编号：D1–D5、D7（无 D6，已并入 D4）。 */
export type ConformanceCheckId = 'D1' | 'D2' | 'D3' | 'D4' | 'D5' | 'D7';

/** 档位：must = 协议硬约束；should = 应当项。 */
export type ConformanceSeverity = 'must' | 'should';

/** 一条合规问题：检查编号 + 档位 + 操作名 + 一句机械说明。 */
export interface ConformanceIssue {
  check: ConformanceCheckId;
  severity: ConformanceSeverity;
  /** 问题所在操作的自报名（清单行缺名字时记占位符，保证输出形状完整）。 */
  operation: string;
  message: string;
}

const ACCESS_VALUES: ReadonlySet<string> = new Set(['read', 'write', 'scratch']);

const UNNAMED_OPERATION = '(未命名操作)';

/** protocol 是类型面之外的原始自报字段（清单行按「未知字段原样忽略」对待），窄化读取。 */
function declaredProtocol(operation: RawGatewayOperation): unknown {
  return (operation as { protocol?: unknown }).protocol;
}

function hasDeclaredProtocol(operation: RawGatewayOperation): boolean {
  const protocol = declaredProtocol(operation);
  return typeof protocol === 'string' && protocol !== '';
}

/** D4 判据①：flag 名含 confirmation（下限检查，大小写敏感，可能漏判变体）。 */
function hasConfirmationNamedFlag(operation: RawGatewayOperation): boolean {
  return (operation.args?.flags ?? []).some(
    (flag) => typeof flag.flag === 'string' && flag.flag.includes('confirmation'),
  );
}

/** D4 的「直接确认面」= 判据①或②（判据③不递归，防循环互保）。 */
function hasDirectConfirmationSurface(operation: RawGatewayOperation): boolean {
  return hasConfirmationNamedFlag(operation) || hasDeclaredProtocol(operation);
}

/** 操作内所有带了 payload 的参数（positional 与 flags 合并看；payload 非 undefined 即算带）。 */
function paramsWithPayload(operation: RawGatewayOperation): Array<{ payload: unknown }> {
  const params: Array<{ payload?: unknown }> = [
    ...(operation.args?.positional ?? []),
    ...(operation.args?.flags ?? []),
  ];
  const carried: Array<{ payload: unknown }> = [];
  for (const param of params) {
    if (param.payload !== undefined) carried.push({ payload: param.payload });
  }
  return carried;
}

/** 从 payload 形状里取 schema：payload 不是对象（或为 null/数组）时视为没有 schema。 */
function payloadSchemaOf(param: { payload: unknown }): unknown {
  if (param.payload === null || typeof param.payload !== 'object' || Array.isArray(param.payload)) {
    return undefined;
  }
  return (param.payload as { schema?: unknown }).schema;
}

function hasSchema(schema: unknown): boolean {
  return schema !== undefined && schema !== null;
}

/**
 * schema 顶层形状：object 或 array，或 oneOf/anyOf 的每个分支都如此（有界递归；
 * 分支为空、组合器不是数组、深度超界都判不合格）。
 */
function isTopLevelSchemaObjectOrArray(schema: unknown, depth = 0): boolean {
  if (depth > 8 || schema === null || typeof schema !== 'object' || Array.isArray(schema)) {
    return false;
  }
  const shape = schema as { type?: unknown; oneOf?: unknown; anyOf?: unknown };
  if (shape.type === 'object' || shape.type === 'array') return true;
  for (const combinator of ['oneOf', 'anyOf'] as const) {
    const branches = shape[combinator];
    if (branches !== undefined) {
      return (
        Array.isArray(branches) &&
        branches.length > 0 &&
        branches.every((branch) => isTopLevelSchemaObjectOrArray(branch, depth + 1))
      );
    }
  }
  return false;
}

export function checkExecutionLayerConformance(
  operations: readonly RawGatewayOperation[],
  callTimeoutMs: number = EXECUTION_CALL_TIMEOUT_MS,
): ConformanceIssue[] {
  const issues: ConformanceIssue[] = [];
  const push = (check: ConformanceCheckId, severity: ConformanceSeverity, operation: string, message: string): void => {
    issues.push({ check, severity, operation, message });
  };

  // D4 判据③的分组：capability → 是否存在带直接确认面的操作（不看操作自身 access）。
  const capabilityHasDirectSurface = new Set<string>();
  for (const operation of operations) {
    if (!hasDirectConfirmationSurface(operation)) continue;
    const capability = operation.capability;
    if (typeof capability === 'string' && capability.trim() !== '') {
      capabilityHasDirectSurface.add(capability);
    }
  }

  for (const operation of operations) {
    const name =
      typeof operation.name === 'string' && operation.name !== '' ? operation.name : UNNAMED_OPERATION;

    // D1（must）：access 已声明且 ∈ read/write/scratch（精确匹配）。
    if (typeof operation.access !== 'string' || !ACCESS_VALUES.has(operation.access)) {
      push(
        'D1',
        'must',
        name,
        `access 未声明或不在 read/write/scratch 之内（实际值：${JSON.stringify(operation.access ?? null)}）`,
      );
    }

    // D2（must）：est_seconds 是大于 0 的有限数。
    const estSeconds = operation.est_seconds;
    const estValid = typeof estSeconds === 'number' && Number.isFinite(estSeconds) && estSeconds > 0;
    if (!estValid) {
      push(
        'D2',
        'must',
        name,
        `est_seconds 未声明或不是大于 0 的有限数（实际值：${JSON.stringify(estSeconds ?? null)}）`,
      );
    }

    // D3（must）：est 换算毫秒 ≥ 单次调用超时 ⇒ long_running 必须是布尔 true。
    // 对模型隐藏（model_visible 显式 false）的操作豁免：模型调不到的操作谈不上超时；
    // 未声明 model_visible 按可见处理（只认显式 false，与 D4 的可见性口径一致）。
    if (
      estValid &&
      (estSeconds as number) * 1000 >= callTimeoutMs &&
      operation.model_visible !== false &&
      operation.long_running !== true
    ) {
      push(
        'D3',
        'must',
        name,
        `est_seconds ${estSeconds as number}s 换算 ${(estSeconds as number) * 1000}ms ≥ 单次调用超时 ` +
          `${callTimeoutMs}ms，但 long_running 不是 true（实际值：${JSON.stringify(operation.long_running ?? null)}）`,
      );
    }

    // D4（should）：access=write 必须能读出确认面；说明注明模型可见性。
    if (operation.access === 'write') {
      const self = hasDirectConfirmationSurface(operation);
      const capability = operation.capability;
      const shared = typeof capability === 'string' && capabilityHasDirectSurface.has(capability);
      if (!self && !shared) {
        const visibility = operation.model_visible !== false ? '模型可见' : '模型不可见';
        push(
          'D4',
          'should',
          name,
          'access=write 但读不出确认面（无 confirmation 名参数、未声明 protocol、capability 也未与' +
            `有确认面的操作共享）；${visibility}`,
        );
      }
    }

    // D5（must）：payload/schema 形状。两条子句口径不同（以冻结定义
    // docs/ops/execution-layer-conformance.md §2 D5 表行为准）：
    //   子句一（只对 protocol=proposal.create 的操作）：必须有一个带 payload 且
    //   payload.schema 存在的参数；
    //   子句二（全局，无论哪个操作）：任何带了 payload 的参数都必须带 schema，且
    //   schema 顶层是 object/array（oneOf/anyOf 的每个分支同样要求）。
    const payloadParams = paramsWithPayload(operation);
    if (declaredProtocol(operation) === 'proposal.create') {
      const anySchemaPresent = payloadParams.some((param) => hasSchema(payloadSchemaOf(param)));
      if (payloadParams.length === 0 || !anySchemaPresent) {
        push(
          'D5',
          'must',
          name,
          'protocol=proposal.create 但没有任何带 payload 且 payload.schema 存在的参数',
        );
      }
    }
    const badPayloadParams = payloadParams.filter((param) => {
      const schema = payloadSchemaOf(param);
      return !hasSchema(schema) || !isTopLevelSchemaObjectOrArray(schema);
    });
    if (badPayloadParams.length > 0) {
      push(
        'D5',
        'must',
        name,
        `${badPayloadParams.length} 个带 payload 的参数缺 schema，或 schema 顶层不是 object/array` +
          '（oneOf/anyOf 的每个分支同样要求）',
      );
    }

    // D7（should）：capability 已声明且非空白。
    if (typeof operation.capability !== 'string' || operation.capability.trim() === '') {
      push('D7', 'should', name, 'capability 未声明或为空白');
    }
  }

  return issues;
}
