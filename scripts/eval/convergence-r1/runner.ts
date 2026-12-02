/**
 * Compatibility convergence entrypoint.
 *
 * Execution is delegated to the YAML-backed Promptfoo provider. The only
 * retained local behavior is the offline archived-evidence rejudge utility,
 * which is not a model run and does not create a second execution path.
 */
import { existsSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { ALL_CASES } from './cases';
import { sha256Hex } from './hash';
import { judgmentBodyHash, judgeTrial, type Judgment } from './judge';
import { PROMPTFOO_ROOT, REPO_ROOT } from '../promptfoo/lib/paths.mjs';
import { runProcess } from '../promptfoo/lib/child-process.mjs';

/** Offline compatibility utility used by `--judge-existing`; never runs a model. */
export function judgeExisting(runDir: string): number {
  try {
    const manifestPath = path.join(runDir, 'manifest.json');
    const criteriaCopy = path.join(runDir, 'criteria', 'criteria.json');
    const casesCopy = path.join(runDir, 'criteria', 'cases.json');
    for (const file of [manifestPath, criteriaCopy, casesCopy]) {
      if (!existsSync(file)) {
        console.error(`[judge-existing] 缺少 ${file}`);
        return 2;
      }
    }
    const manifest = JSON.parse(readFileSync(manifestPath, 'utf8')) as { criteriaSha256: string; casesSha256: string };
    const criteriaText = readFileSync(criteriaCopy, 'utf8');
    const casesText = readFileSync(casesCopy, 'utf8');
    if (sha256Hex(criteriaText) !== manifest.criteriaSha256 || sha256Hex(casesText) !== manifest.casesSha256) {
      console.error('[judge-existing] 冻结副本哈希与 manifest 不符——拒绝复判（fail-closed）');
      return 2;
    }
    const cases = JSON.parse(casesText) as typeof ALL_CASES;
    const byId = new Map(cases.map((entry) => [entry.id, entry]));
    const runsRoot = path.join(runDir, 'runs');
    if (!existsSync(runsRoot)) {
      console.error('[judge-existing] 没有 runs/ 证据');
      return 2;
    }
    let failed = false;
    let nondeterministic = false;
    let inconclusive = false;
    let trialCount = 0;
    for (const caseId of readdirSync(runsRoot).sort()) {
      const caseDef = byId.get(caseId);
      if (caseDef === undefined) throw new Error(`归档用例不在冻结集内：${caseId}`);
      for (const name of readdirSync(path.join(runsRoot, caseId)).sort()) {
        const match = /^trial-(\d+)$/.exec(name);
        if (match === null) continue;
        trialCount += 1;
        const trial = Number(match[1]);
        const directTrialDir = path.join(runsRoot, caseId, name);
        const migratedTrialDir = path.join(directTrialDir, 'preserved', 'runs', caseId, name);
        const trialDir = existsSync(path.join(directTrialDir, 'inputs.json')) ? directTrialDir : migratedTrialDir;
        if (!existsSync(trialDir)) throw new Error(`trial 证据目录不存在：${path.relative(runDir, trialDir)}`);
        const judgment = judgeTrial({ trialDir, caseDef, trial, criteriaSha256: manifest.criteriaSha256, casesSha256: manifest.casesSha256 });
        const oldPath = path.join(trialDir, 'judgment.json');
        if (existsSync(oldPath)) {
          const old = JSON.parse(readFileSync(oldPath, 'utf8')) as Judgment;
          if (judgmentBodyHash(old) !== judgment.judgmentSha256) {
            console.error(`[judge-existing] ${caseId} trial-${trial} 复判不一致`);
            nondeterministic = true;
          }
        }
        writeFileSync(path.join(trialDir, 'judgment.recheck.json'), JSON.stringify(judgment, null, 2) + '\n');
        if (judgment.deterministic.verdict === 'INCONCLUSIVE') inconclusive = true;
        if (judgment.deterministic.verdict === 'FAIL') failed = true;
      }
    }
    if (trialCount === 0) {
      console.error('[judge-existing] runs/ 没有可复判的 trial 证据');
      return 2;
    }
    return nondeterministic || inconclusive ? 2 : failed ? 1 : 0;
  } catch (error) {
    console.error(`[judge-existing] 拒绝复判：${error instanceof Error ? error.message : String(error)}`);
    return 2;
  }
}

async function main(): Promise<void> {
  const args = [
    '--import', import.meta.resolve('tsx'),
    path.join(PROMPTFOO_ROOT, 'run.mjs'),
    '--suite', 'fixed',
    ...process.argv.slice(2),
  ];
  const result = await runProcess(process.execPath, args, { cwd: REPO_ROOT, env: process.env });
  if (result.stdout !== '') process.stdout.write(result.stdout);
  if (result.stderr !== '') process.stderr.write(result.stderr);
  process.exitCode = result.code ?? 2;
}

if (process.argv[1] !== undefined && path.resolve(process.argv[1]) === path.resolve(fileURLToPath(import.meta.url))) {
  await main().catch((error: unknown) => { console.error(error); process.exitCode = 2; });
}
