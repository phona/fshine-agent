#!/usr/bin/env node
/**
 * Legacy Sim entrypoint.
 *
 * The old runner has been retired; execution is delegated to the YAML-backed
 * Promptfoo provider. Existing SIM_* environment selectors are adapted only
 * as runtime CLI overrides and never rewrite sim.yaml.
 */
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { PROMPTFOO_ROOT, REPO_ROOT } from '../promptfoo/lib/paths.mjs';
import { runProcess } from '../promptfoo/lib/child-process.mjs';

function hasFlag(argv: readonly string[], ...flags: readonly string[]): boolean {
  return flags.some((flag) => argv.includes(flag));
}

async function main(): Promise<void> {
  const forwarded = process.argv.slice(2);
  if (!hasFlag(forwarded, '--case', '--cases')) {
    const selected = process.env['SIM_INTERACTION'] === '1'
      ? 'SIM-INT-01,SIM-INT-02'
      : process.env['SIM_CASES_ONLY'];
    if (selected !== undefined && selected.trim() !== '') forwarded.push('--case', selected);
  }
  if (!hasFlag(forwarded, '--concurrency', '--max-concurrency') && process.env['SIM_CONCURRENCY'] !== undefined) {
    forwarded.push('--concurrency', process.env['SIM_CONCURRENCY']);
  }
  if (!hasFlag(forwarded, '--out-dir', '--out') && process.env['SIM_RUN_ROOT'] !== undefined) {
    forwarded.push('--out-dir', path.join('.runtime', process.env['SIM_RUN_ROOT']));
  }
  const args = [
    '--import', import.meta.resolve('tsx'),
    path.join(PROMPTFOO_ROOT, 'run.mjs'),
    '--suite', 'sim',
    ...forwarded,
  ];
  const result = await runProcess(process.execPath, args, { cwd: REPO_ROOT, env: process.env });
  if (result.stdout !== '') process.stdout.write(result.stdout);
  if (result.stderr !== '') process.stderr.write(result.stderr);
  process.exitCode = result.code ?? 2;
}

if (process.argv[1] !== undefined && path.resolve(process.argv[1]) === path.resolve(fileURLToPath(import.meta.url))) {
  await main().catch((error: unknown) => { console.error(error); process.exitCode = 2; });
}
