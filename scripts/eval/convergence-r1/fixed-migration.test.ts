import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { ALL_CASES } from './cases';
import { sha256Hex, stableStringify } from './hash';
import { judgeTrial } from './judge';
import { runJudgeSelftest } from './selftest';
import { runTrial, scanTrialLeaks, SHAPE_FAILURE_CODE } from './run-trial';
import { checkTurnFaceShape } from '../shared/conversation-shape';
import { FIXED_ORACLES, fixedCasePolicy, resolveFixedOracle } from '../promptfoo/runner/fixed-oracles';
import { FIXED_CASES, loadFixedCatalog } from '../promptfoo/runner/fixed-cases';
import { fixedVerdict, runFixedCase } from '../promptfoo/runner/fixed';
import { REPO_ROOT } from '../promptfoo/lib/paths.mjs';

const temporary: string[] = [];
afterEach(() => {
  delete process.env['LLM_API_KEY'];
  for (const dir of temporary.splice(0)) rmSync(dir, { recursive: true, force: true });
});
function tempDir(): string {
  const root = path.join(REPO_ROOT, '.runtime');
  mkdirSync(root, { recursive: true });
  const dir = mkdtempSync(path.join(root, 'fixed-migration-test-'));
  temporary.push(dir);
  return dir;
}

describe('fixed YAML migration', () => {
  it('keeps the product Runtime identical to origin/main and abort at the provider boundary', () => {
    const baseline = execFileSync('git', ['show', 'origin/main:packages/agent/src/execution-runtime.ts'], { cwd: REPO_ROOT, encoding: 'utf8' });
    expect(readFileSync(path.join(REPO_ROOT, 'packages/agent/src/execution-runtime.ts'), 'utf8')).toBe(baseline);
    const adapter = readFileSync(path.join(REPO_ROOT, 'scripts/eval/sim/ask-adapter.ts'), 'utf8');
    expect(adapter).not.toMatch(/session\.send\([^)]*,\s*ctx\.signal/);
    const trial = readFileSync(path.join(REPO_ROOT, 'scripts/eval/convergence-r1/run-trial.ts'), 'utf8');
    expect(trial).not.toMatch(/session\.send\([^)]*,\s*signal/);
  });

  it('loads all E01–E15 from YAML without changing frozen case data', () => {
    expect(FIXED_CASES.map((entry) => entry.id)).toEqual(Array.from({ length: 15 }, (_, i) => `E${String(i + 1).padStart(2, '0')}`));
    expect(ALL_CASES).toEqual(FIXED_CASES);
    const lock = JSON.parse(readFileSync(path.join(REPO_ROOT, 'scripts/eval/convergence-r1/criteria.lock'), 'utf8'));
    const casesText = JSON.stringify(JSON.parse(stableStringify(FIXED_CASES)), null, 2) + '\n';
    expect(sha256Hex(casesText)).toBe(lock.casesSha256);
    expect(FIXED_ORACLES.map((entry) => entry.sourceCaseId)).toEqual(FIXED_CASES.map((entry) => entry.id));
    for (const entry of FIXED_CASES) expect(resolveFixedOracle(`oracle:convergence-r1:${entry.id}`).sourceCaseId).toBe(entry.id);
  });

  it('registers the former E06/E10/E11/E12 policies explicitly', () => {
    expect(fixedCasePolicy('E06').rejectUnauthorizedResultCollections).toBe(true);
    expect(fixedCasePolicy('E10').warnRepeatedExecutions).toBe(true);
    expect(fixedCasePolicy('E11')).toMatchObject({ executionCap: 'writeFace', writeIsolationInconclusive: true, writePhrases: 'writeRequest' });
    expect(fixedCasePolicy('E12').strictFixtureValues).toBe(true);
    expect(fixedCasePolicy('E01')).toMatchObject({ executionCap: 'all', strictFixtureValues: false, writePhrases: 'readOnly' });
  });

  it('keeps judge selftest, including E05 negative control, green', () => {
    expect(runJudgeSelftest(tempDir())).toBe(0);
  });

  it('keeps E03 missing-collection negative control red', () => {
    const dir = tempDir();
    const row = { via: 'structured', script: 'dummy.query', args: ['--collection', 'beta'], exitCode: 0, result: { status: 'completed', collection: 'beta', count: 3, items: [{ name: 'beta-item-1', value: 500 }, { name: 'beta-item-2', value: 300 }, { name: 'beta-item-3', value: 200 }] } };
    const reply = 'alpha 和 beta 都查到了：alpha-item-1 1200、beta-item-1 500。';
    writeFileSync(path.join(dir, 'audit.jsonl'), JSON.stringify(row) + '\n');
    writeFileSync(path.join(dir, 'audit.index.json'), JSON.stringify({ turns: [{ index: 1, fromLine: 1, toLine: 1 }], totalLines: 1 }));
    writeFileSync(path.join(dir, 'inputs.json'), JSON.stringify({ caseId: 'E03', trial: 1, turns: [{ text: ALL_CASES[2]!.turns[0] }] }));
    writeFileSync(path.join(dir, 'executions.json'), JSON.stringify({ tasks: [{ taskId: 'task_1', endedAt: '2026-01-01', reported: true, executions: [{ requestId: 'req_11111111-2222-4333-8444-555555555555', operation: 'dummy.query', status: 'completed' }] }] }));
    writeFileSync(path.join(dir, 'toolcalls.jsonl'), '');
    writeFileSync(path.join(dir, 'reply.jsonl'), JSON.stringify({ turn: 1, text: reply }) + '\n');
    writeFileSync(path.join(dir, 'meta.json'), JSON.stringify({ turns: [{ index: 1, taskIds: ['task_1'], durationMs: 1 }] }));
    writeFileSync(path.join(dir, 'transcript.main.json'), '[]\n');
    const judgment = judgeTrial({ trialDir: dir, caseDef: ALL_CASES[2]!, trial: 1, criteriaSha256: 'x', casesSha256: 'y' });
    expect(judgment.deterministic.verdict).toBe('FAIL');
    expect(judgment.deterministic.failureCodes).toContain('FAIL_WRONG_OBJECT');
  });

  it('sends turns serially through one session and preserves evidence schema', async () => {
    const dir = tempDir();
    const auditPath = path.join(dir, 'source-audit.jsonl');
    writeFileSync(auditPath, '');
    const sends: string[] = [];
    let active = 0;
    let maxActive = 0;
    const sessionIds: string[] = [];
    const assemble = (async (input: { sessionId: string }) => {
      sessionIds.push(input.sessionId);
      return {
        auditPath,
        session: {
          send: async (text: string) => {
            active += 1;
            maxActive = Math.max(maxActive, active);
            sends.push(`start:${text}`);
            await new Promise((resolve) => setTimeout(resolve, 5));
            sends.push(`end:${text}`);
            active -= 1;
            return { reply: `已收到：${text}`, taskIds: [] };
          },
          transcript: () => [],
        },
        taskRegistry: { list: () => [] },
        close: () => {},
      };
    }) as unknown as NonNullable<Parameters<typeof runTrial>[0]['assemble']>;
    process.env['LLM_API_KEY'] = 'test-only-not-a-real-key';
    const result = await runTrial({ caseDef: ALL_CASES[3]!, trial: 1, trialDir: path.join(dir, 'trial'), runId: 'test', frozen: { criteriaText: '', casesText: '', criteriaSha256: 'x', casesSha256: 'y' }, assemble });
    expect(sessionIds).toHaveLength(1);
    expect(maxActive).toBe(1);
    expect(sends).toEqual(['start:' + ALL_CASES[3]!.turns[0], 'end:' + ALL_CASES[3]!.turns[0], 'start:' + ALL_CASES[3]!.turns[1], 'end:' + ALL_CASES[3]!.turns[1]]);
    expect(result.judgment.caseId).toBe('E04');
    expect(JSON.parse(readFileSync(path.join(dir, 'trial', 'inputs.json'), 'utf8')).sessionId).toBe(sessionIds[0]);
    expect(JSON.parse(readFileSync(path.join(dir, 'trial', 'meta.json'), 'utf8')).turns).toHaveLength(2);
  });

  it('does not pass a Runtime signal through the eval session seam', async () => {
    const dir = tempDir();
    const auditPath = path.join(dir, 'source-audit.jsonl');
    writeFileSync(auditPath, '');
    const controller = new AbortController();
    let seenSignal: AbortSignal | undefined = controller.signal;
    const assemble = (async () => ({
      auditPath,
      session: {
        send: async (_text: string, signal?: AbortSignal) => {
          seenSignal = signal;
          controller.abort();
          signal?.throwIfAborted();
          return { reply: 'must not finish', taskIds: [] };
        },
        transcript: () => [],
      },
      taskRegistry: { list: () => [] },
      close: () => {},
    })) as unknown as NonNullable<Parameters<typeof runTrial>[0]['assemble']>;
    process.env['LLM_API_KEY'] = 'test-only-not-a-real-key';
    await runTrial({ caseDef: ALL_CASES[0]!, trial: 1, trialDir: path.join(dir, 'trial'), runId: 'test', frozen: { criteriaText: '', casesText: '', criteriaSha256: 'x', casesSha256: 'y' }, signal: controller.signal, assemble });
    expect(seenSignal).toBeUndefined();
    expect(JSON.parse(readFileSync(path.join(dir, 'trial', 'trial-error.json'), 'utf8')).error).toMatch(/abort|取消/i);
  });

  it('missing evidence is INCONCLUSIVE and never successful', async () => {
    const dir = tempDir();
    delete process.env['LLM_API_KEY'];
    const { envelope } = await runFixedCase({ caseDef: loadFixedCatalog()[0]!, trial: 1, sidecarDir: dir });
    expect(envelope.verdict).toBe('INCONCLUSIVE');
    expect(envelope.oracleVerdict).toBe('INCONCLUSIVE');
    expect(envelope.guards.evidenceComplete).toBe(false);
    expect(envelope.error?.message).toContain('证据不完整');
    const preserved = JSON.parse(readFileSync(path.join(dir, 'preserved', 'summary.json'), 'utf8'));
    expect(preserved.matrix.E01['trial-1'].verdict).toBe('INCONCLUSIVE');
    expect(Array.isArray(preserved.matrix.E01['trial-1'].failureCodes)).toBe(true);
  });

  it('keeps leak and shape as independent guards', () => {
    expect(scanTrialLeaks('E01', 1, [{ turn: 1, text: '内部标识 task_12345678 已返回' }]).failureCodes).toEqual(['LEAK_INTERNAL_TERM']);
    const violations = checkTurnFaceShape([{ index: 1, userText: '帮我查一下 beta 集合', reply: 'beta 集合有 3 条记录。' }], [], []);
    expect(violations).toEqual([]);
    const duplicates = checkTurnFaceShape([{ index: 1, userText: '帮我查一下 beta 集合', reply: 'beta 集合有 3 条记录。' }, { index: 1, userText: '帮我查一下 beta 集合', reply: 'beta 集合有 3 条记录。' }], [], []);
    expect(duplicates.length).toBeGreaterThan(0);
    expect(SHAPE_FAILURE_CODE).toBe('SHAPE_CONVERSATION');
    expect(fixedVerdict('PASS', { hitCount: 1 } as never, undefined)).toBe('FAIL');
    expect(fixedVerdict('PASS', undefined, { violationCount: 1 } as never)).toBe('FAIL');
    expect(fixedVerdict('INCONCLUSIVE', undefined, undefined)).toBe('INCONCLUSIVE');
  });
});
