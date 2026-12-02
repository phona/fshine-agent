/**
 * Thin compatibility CLI for the YAML-backed fixed migration.
 * Execution/evidence live in promptfoo/runner/fixed.ts + run-trial.ts;
 * judgeTrial remains the sole verdict authority.
 */
import { existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { ALL_CASES, normalizeCaseId } from './cases';
import { judgmentBodyHash, judgeTrial, type Judgment } from './judge';
import { runJudgeSelftest } from './selftest';
import { loadFixedCatalog } from '../promptfoo/runner/fixed-cases';
import { runFixedCase } from '../promptfoo/runner/fixed';
import { REPO_ROOT } from '../promptfoo/lib/paths.mjs';

const DEFAULT_OUT_DIR = path.join(REPO_ROOT, '.runtime', 'eval-r1');
const USAGE = '用法：npm run eval:user -- [--case E01,E04|all] [--trial 1] [--trials 1] [--out-dir <dir>] [--concurrency 1] [--judge-existing <dir>] [--judge-selftest]';

interface Args { cases: string[]; trial?: number; trials: number; outDir?: string; judgeExisting?: string; judgeSelftest: boolean }
function parseArgs(argv: readonly string[]): Args {
  const args: Args = { cases: [], trials: 1, judgeSelftest: false };
  for (let i = 0; i < argv.length; i += 1) {
    const flag = argv[i]!;
    if (flag === '--judge-selftest') args.judgeSelftest = true;
    else if (flag === '--with-llm-judge') continue;
    else if (['--case', '--cases', '--trial', '--trials', '--out-dir', '--out', '--judge-existing', '--concurrency'].includes(flag)) {
      const value = argv[++i];
      if (value === undefined || value.startsWith('--')) throw new Error(`${flag} 需要一个值`);
      if (flag === '--case' || flag === '--cases') args.cases.push(...value.split(','));
      else if (flag === '--trial' || flag === '--trials') {
        const n = Number(value);
        if (!Number.isSafeInteger(n) || n < 1) throw new Error(`${flag} 必须是正整数`);
        if (flag === '--trial') args.trial = n; else args.trials = n;
      } else if (flag === '--out-dir' || flag === '--out') args.outDir = path.resolve(value);
      else if (flag === '--judge-existing') args.judgeExisting = path.resolve(value);
      else if (value !== '1') throw new Error('fixed 首期只支持 --concurrency 1');
    } else throw new Error(`未知参数：${flag}`);
  }
  return args;
}

function judgeExisting(runDir: string): number {
  const manifest = JSON.parse(readFileSync(path.join(runDir, 'manifest.json'), 'utf8')) as { criteriaSha256: string; casesSha256: string };
  const cases = JSON.parse(readFileSync(path.join(runDir, 'criteria', 'cases.json'), 'utf8')) as typeof ALL_CASES;
  const byId = new Map(cases.map((entry) => [entry.id, entry]));
  let failed = false;
  let inconclusive = false;
  for (const caseId of readdirSync(path.join(runDir, 'runs')).sort()) {
    const caseDef = byId.get(caseId);
    if (caseDef === undefined) throw new Error(`归档用例不在冻结集内：${caseId}`);
    for (const name of readdirSync(path.join(runDir, 'runs', caseId)).sort()) {
      const match = /^trial-(\d+)$/.exec(name);
      if (match === null) continue;
      const trial = Number(match[1]);
      const trialDir = path.join(runDir, 'runs', caseId, name);
      const judgment = judgeTrial({ trialDir, caseDef, trial, criteriaSha256: manifest.criteriaSha256, casesSha256: manifest.casesSha256 });
      const oldPath = path.join(trialDir, 'judgment.json');
      if (existsSync(oldPath)) {
        const old = JSON.parse(readFileSync(oldPath, 'utf8')) as Judgment;
        if (judgmentBodyHash(old) !== judgment.judgmentSha256) {
          console.error(`[judge-existing] ${caseId} trial-${trial} 复判不一致`);
          failed = true;
        }
      }
      writeFileSync(path.join(trialDir, 'judgment.recheck.json'), JSON.stringify(judgment, null, 2) + '\n');
      if (judgment.deterministic.verdict === 'INCONCLUSIVE') inconclusive = true;
      if (judgment.deterministic.verdict === 'FAIL') failed = true;
    }
  }
  return inconclusive ? 2 : failed ? 1 : 0;
}

async function main(): Promise<void> {
  let args: Args;
  try { args = parseArgs(process.argv.slice(2)); }
  catch (error) { console.error(`${USAGE}\n${error instanceof Error ? error.message : String(error)}`); process.exitCode = 2; return; }
  if (args.judgeSelftest) { process.exitCode = runJudgeSelftest(args.outDir ?? DEFAULT_OUT_DIR); return; }
  if (args.judgeExisting !== undefined) { process.exitCode = judgeExisting(args.judgeExisting); return; }
  const ids = normalizeCaseId(args.cases.length > 0 ? args.cases.join(',') : 'all');
  const selected = loadFixedCatalog().filter((entry) => ids.includes(entry.caseId));
  const outDir = args.outDir ?? DEFAULT_OUT_DIR;
  const trials = args.trial === undefined ? Array.from({ length: args.trials }, (_, i) => i + 1) : [args.trial];
  let failed = false;
  let inconclusive = false;
  mkdirSync(outDir, { recursive: true });
  for (const caseDef of selected) {
    for (const trial of trials) {
      const sidecarDir = path.join(outDir, 'runs', caseDef.caseId, `trial-${trial}`);
      try {
        const { envelope } = await runFixedCase({ caseDef, trial, sidecarDir });
        console.log(`[judge] ${caseDef.caseId} trial-${trial}: ${envelope.verdict}`);
        if (envelope.verdict === 'FAIL') failed = true;
        if (envelope.verdict === 'INCONCLUSIVE') inconclusive = true;
      } catch (error) {
        console.error(`[run] ${caseDef.caseId} trial-${trial}: ${error instanceof Error ? error.message : String(error)}`);
        inconclusive = true;
      }
    }
  }
  process.exitCode = inconclusive ? 2 : failed ? 1 : 0;
}

if (process.argv[1] !== undefined && path.resolve(process.argv[1]) === path.resolve(fileURLToPath(import.meta.url))) {
  await main().catch((error: unknown) => { console.error(error); process.exitCode = 2; });
}
