#!/usr/bin/env node
/**
 * Compatibility Sim entrypoint.
 *
 * The old runner has been retired; execution is delegated to the YAML-backed
 * Promptfoo provider. The pre-registered read/interaction pools, sample hard
 * cap, and existing SIM_* environment selectors remain enforced before any
 * provider child process starts.
 */
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { PROMPTFOO_ROOT, REPO_ROOT } from '../promptfoo/lib/paths.mjs';
import { runProcess } from '../promptfoo/lib/child-process.mjs';
import { SIM_INTERACTION_CASES, SIM_READ_CASES } from './cases';
import type { SimCase } from './case';
import { assertSampleCap, SAMPLE_HARD_CAP, selectSimCases } from './selection';

function hasFlag(argv: readonly string[], ...flags: readonly string[]): boolean {
  return flags.some((flag) => argv.includes(flag));
}

function flagValues(argv: readonly string[], ...flags: readonly string[]): string[] {
  const values: string[] = [];
  for (let index = 0; index < argv.length; index += 1) {
    if (!flags.includes(argv[index]!)) continue;
    const value = argv[++index];
    if (value === undefined || value.startsWith('--')) throw new Error(`${argv[index - 1]} 需要一个值`);
    if ((argv[index - 1] === '--case' || argv[index - 1] === '--cases') && value.trim() === '') {
      throw new Error(`${argv[index - 1]} 不能为空`);
    }
    values.push(value);
  }
  return values;
}

function positiveInteger(value: string, label: string, max = Number.MAX_SAFE_INTEGER): number {
  const parsed = Number(value);
  if (!Number.isSafeInteger(parsed) || parsed < 1 || parsed > max) {
    throw new Error(`${label} 必须是 1–${max} 的整数`);
  }
  return parsed;
}

export interface RealRunSelection {
  readonly selectedCases: readonly SimCase[];
  readonly caseIds: readonly string[];
  readonly explicitCases: boolean;
  readonly trialsOverride?: number;
}

/** Resolve the compatibility environment/CLI selectors without starting Promptfoo. */
export function resolveRealRunSelection(argv: readonly string[], env: NodeJS.ProcessEnv): RealRunSelection {
  const casePool = env['SIM_INTERACTION'] === '1' ? SIM_INTERACTION_CASES : SIM_READ_CASES;
  const explicit = flagValues(argv, '--case', '--cases');
  let raw: string | undefined;
  if (explicit.length > 0) {
    const tokens = explicit.join(',').split(',').map((token) => token.trim()).filter((token) => token !== '');
    if (tokens.length === 0) throw new Error('--case 不能为空');
    raw = tokens.some((token) => token.toUpperCase() === 'ALL')
      ? undefined
      : tokens.map((token) => token.toUpperCase()).join(',');
  } else {
    raw = env['SIM_CASES_ONLY'];
  }
  const selectedCases = selectSimCases(casePool, raw);
  const trial = flagValues(argv, '--trial').at(-1);
  const trials = flagValues(argv, '--trials').at(-1);
  const trialsOverride = trial === undefined
    ? (trials === undefined ? undefined : positiveInteger(trials, '--trials', 100))
    : 1;
  if (trial !== undefined) positiveInteger(trial, '--trial');
  return {
    selectedCases,
    caseIds: selectedCases.map((entry) => entry.id),
    explicitCases: explicit.length > 0,
    ...(trialsOverride === undefined ? {} : { trialsOverride }),
  };
}

async function main(): Promise<void> {
  const forwarded = process.argv.slice(2);
  const selection = resolveRealRunSelection(forwarded, process.env);
  if (!selection.explicitCases) forwarded.push('--case', selection.caseIds.join(','));
  if (!hasFlag(forwarded, '--concurrency', '--max-concurrency') && process.env['SIM_CONCURRENCY'] !== undefined) {
    forwarded.push('--concurrency', process.env['SIM_CONCURRENCY']);
  }
  if (!hasFlag(forwarded, '--out-dir', '--out') && process.env['SIM_RUN_ROOT'] !== undefined) {
    forwarded.push('--out-dir', path.join('.runtime', process.env['SIM_RUN_ROOT']));
  }
  // Listing/help are read-only. Every executable path pays the pre-registration
  // hard cap before delegation, including runtime --trials/--trial overrides.
  if (!hasFlag(forwarded, '--list', '--help', '-h')) {
    assertSampleCap(selection.selectedCases, SAMPLE_HARD_CAP, selection.trialsOverride);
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
