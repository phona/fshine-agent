/**
 * Legacy convergence entrypoint.
 *
 * Execution is delegated to the YAML-backed Promptfoo provider. The only
 * retained local behavior is the offline archived-evidence rejudge utility,
 * which is not a model run and does not create a second execution path.
 */
import { existsSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { ALL_CASES } from './cases';
import { judgmentBodyHash, judgeTrial, type Judgment } from './judge';
import { PROMPTFOO_ROOT, REPO_ROOT } from '../promptfoo/lib/paths.mjs';
import { runProcess } from '../promptfoo/lib/child-process.mjs';

/** Offline compatibility utility used by `--judge-existing`; never runs a model. */
export function judgeExisting(runDir: string): number {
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
      const directTrialDir = path.join(runDir, 'runs', caseId, name);
      const migratedTrialDir = path.join(directTrialDir, 'legacy', 'runs', caseId, name);
      const trialDir = existsSync(path.join(directTrialDir, 'inputs.json')) ? directTrialDir : migratedTrialDir;
      if (!existsSync(trialDir)) throw new Error(`trial 证据目录不存在：${path.relative(runDir, trialDir)}`);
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
