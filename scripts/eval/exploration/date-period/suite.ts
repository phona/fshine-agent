/**
 * Exploration Suite：date-period（worker-manifest-delivery 切片新增）。
 *
 * 「上个月」由 Worker 按交办日期换算成期间码——用户级真模型用例，按 exploration 套件规则
 * 另列（不触碰 convergence-r1 的冻结用例集与判据锁；判定复用 R1 judge，套件只带数据面）。
 *
 * 运行（固定时钟必传；串行；真实模型密钥走 .env，执行层一律仓内 dummy 夹具）：
 *   npm run eval:user -- --suite scripts/eval/exploration/date-period --case D01 \
 *     --today 2026-12-25 --trials 1
 * 冻结：node --import tsx scripts/eval/exploration/freeze.ts scripts/eval/exploration/date-period
 *   （冻结后不得修改本套件 cases 与判据；runner 校验 criteriaSha256/casesSha256，不一致拒绝运行）
 */
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import type { EvalSuite } from '../suite-contract';
import { D01 } from './cases/D01';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(HERE, '..', '..', '..', '..');

export const suite: EvalSuite = {
  id: 'date-period',
  cases: [D01],
  lockPath: path.join(HERE, 'criteria.lock'),
  defaultOutDir: path.join(REPO_ROOT, '.runtime', 'exploration'),
};
