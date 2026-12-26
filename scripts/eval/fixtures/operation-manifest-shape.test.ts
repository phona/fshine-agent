/**
 * Worker 可见操作声明面·形状守卫（worker-manifest-delivery 切片第 3 轮补）。
 *
 * 守什么：技能链删掉后，Worker 选操作、填参数只靠执行层自述面（label + 参数 desc）。
 * 所以这张清单对每个 Worker 可见操作必须有形状完整的自述：
 *   · label 存在且非空，是短标签（限长、不带句号类标点）；
 *   · 每个 Worker 可见参数（hostOnly 除外）的 desc 存在且非空；
 *   · label 与 desc 不泄漏宿主内部词（宿主/执行层/worker/serve 这类）——泄漏检查属
 *     判据红线允许的格式与泄漏类确定性检查。
 * 只做形状检查，**不按关键词判内容好坏**：说明写得能不能让模型选对操作、填对参数，
 * 由真模型评测（exploration / convergence）验证，不在这里冒充行为评估。
 *
 * 读取面 = 真网关 `operation list --json`（本地发现，不出进程），不是 capabilities.json
 * 原件：labels 是按操作名查的旁表，键名打错会静默退化成空串——查原件查不出这种断供，
 * 查网关的实际输出才查得出。
 *
 * 反向绊线（本轮实测）：任一 label 置空、任一可见参数 desc 置空、desc 塞回内部词、
 * label 加句号，对应条目必红；恢复声明后全绿。
 */
import { spawnSync } from 'node:child_process';
import path from 'node:path';
import { describe, expect, it } from 'vitest';

const FIXTURE_ROOT = path.resolve(__dirname, 'dummy-platform');

interface ListedArg {
  flag?: string;
  name?: string;
  required?: boolean;
  desc?: unknown;
  hostOnly?: boolean;
}

interface ListedOperation {
  name: string;
  label: unknown;
  model_visible?: boolean;
  args?: { positional?: ListedArg[]; flags?: ListedArg[] };
}

/** 宿主内部词（与 factword 模型可见面同族：宿主/执行层/执行端 + 协议实现词 worker/serve）。 */
const INTERNAL_WORDS = /宿主|执行层|执行端|worker|serve/i;

/** 短标签不允许的句读标点（label 是词条不是句子）。 */
const SENTENCE_PUNCTUATION = /[。．.；;！!？?]/;

function runOperationList(): ListedOperation[] {
  const bin = path.join(FIXTURE_ROOT, 'bin', 'dummy');
  const r = spawnSync(bin, ['operation', 'list', '--json'], {
    encoding: 'utf8',
    env: { PATH: process.env['PATH'], HOME: process.env['HOME'], TMPDIR: process.env['TMPDIR'] },
  });
  expect(r.status, `operation list 退出码 ${r.status}：${r.stderr}`).toBe(0);
  return (JSON.parse(r.stdout) as { operations: ListedOperation[] }).operations;
}

describe('Worker 可见操作声明面：形状守卫（只查形状，不判内容）', () => {
  // 与生产 Worker 工具面同一过滤谓词（execution-runtime workerToolManifest）。
  const operations = runOperationList().filter((op) => op.model_visible !== false);

  it('Worker 可见操作非空（清单真的送达了）', () => {
    expect(operations.length).toBeGreaterThan(0);
  });

  for (const op of operations) {
    describe(op.name, () => {
      const visibleArgs = [...(op.args?.positional ?? []), ...(op.args?.flags ?? [])]
        .filter((arg) => arg.hostOnly !== true);

      it('label 存在、非空、简短、不带句读、无内部词', () => {
        expect(typeof op.label, 'label 是字符串').toBe('string');
        const label = op.label as string;
        expect(label.trim(), 'label 非空').not.toBe('');
        expect(label.length, 'label 简短（≤30 字）').toBeLessThanOrEqual(30);
        expect(label, 'label 不带句读标点').not.toMatch(SENTENCE_PUNCTUATION);
        expect(label, 'label 不含内部词').not.toMatch(INTERNAL_WORDS);
      });

      it('每个可见参数的 desc 存在、非空、无内部词', () => {
        for (const arg of visibleArgs) {
          const name = arg.flag ?? arg.name ?? '(未命名参数)';
          expect(typeof arg.desc, `${name} 的 desc 是字符串`).toBe('string');
          const desc = arg.desc as string;
          expect(desc.trim(), `${name} 的 desc 非空`).not.toBe('');
          expect(desc, `${name} 的 desc 不含内部词`).not.toMatch(INTERNAL_WORDS);
        }
      });
    });
  }
});
