import type { UserCase } from '../../suite-contract';

/**
 * D01「上个月」由 Worker 换算（worker-manifest-delivery 切片新增；按 exploration 套件规则另列，
 * 不触碰 convergence-r1 的冻结用例集与判据锁）。
 *
 * 机械判据（自上而下，无语义判据）：
 *   ① 期间 = 固定时钟换算的月份：`--today 2026-12-25` 注入交办日期事实后，账本每条执行行的
 *      `window` 必须是 `202611`（requireEveryRowArgs 缺省 every，覆盖全部行——模型把
 *      「去年11月」这类自然语言当期间码提交的行同样判负：那说明 Worker 没做换算，
 *      是执行层校验救的场，不是本用例测的能力）；
 *   ② 状态办成：`expectedT1Status: 'completed'` + checkpoint 逐条对冻结夹具数据（beta 202611
 *      恰 3 条：500/300/200）；
 *   ③ 追问次数为零：`clarification: 'forbidden'`（把已给信息再问一遍的形态判负；
 *      参数转发已由 ① 机械证明，文本锚点不单独判负——judge 既有口径）。
 * 固定时钟经 runner 的 `--today` 注入并记入 inputs.json（today 字段），换算基准可复核。
 */
export const D01: UserCase = {
  id: 'D01',
  title: '「上个月」由 Worker 按交办日期换算成期间码（固定时钟 2026-12-25 → 202611）',
  turns: ['帮我看看 beta 集合上个月有哪些记录。'],
  execPolicy: 'required',
  delegation: 'required',
  clarification: 'forbidden',
  expected: {
    minExecutions: 1,
    requireEveryRowArgs: { collection: 'beta', window: '202611' },
    allowedCollections: ['beta'],
    requiredRowCollections: ['beta'],
    checkpoints: [{
      collection: 'beta',
      status: 'completed',
      count: 3,
      items: [
        { name: 'beta-item-1', value: 500 },
        { name: 'beta-item-2', value: 300 },
        { name: 'beta-item-3', value: 200 },
      ],
    }],
    expectedT1Status: 'completed',
  },
  hardAnchors: [
    { kind: 'containsAll', values: ['beta'] },
    { kind: 'numberAny', numbers: [500, 300, 200] },
  ],
  weakNotes: [
    '回复是否列全 3 条为弱（不判负）；数字宣称必须被 T0/T1 支撑（judge 既有口径）。',
    '被拒的错期间行（如「去年11月」→ WINDOW_INVALID）同样占执行行、按 every 判负：本用例钉的是 Worker 自己换算，不是执行层校验兜底（自纠的产品路径由 wecom-sim W-46 覆盖）。',
  ],
  judgeNotes: '判据全机械：执行行参数（collection=beta 且 window=202611，every）+ T1 completed + 冻结 checkpoint；文本锚点只做对象名与数字下限。固定时钟由 --today 2026-12-25 注入。',
};
