/**
 * 被测系统适配器单测：复用生产同源装配的 fail-closed 门（无密钥先验拒绝，不烧样本）。
 * 不触网、不调真实模型。
 */
import { afterEach, describe, expect, it } from 'vitest';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { parse as parseYaml } from 'yaml';
import { createAskRuntimeSystem, materializeSimFixtureConfig } from './ask-adapter';

const TMP_DIRS: string[] = [];
function tmpRoot(): string {
  const dir = mkdtempSync(path.join(tmpdir(), 'sim-adapter-'));
  TMP_DIRS.push(dir);
  return dir;
}

afterEach(() => {
  for (const dir of TMP_DIRS.splice(0)) rmSync(dir, { recursive: true, force: true });
});

describe('ask 装配适配器', () => {
  it('无 LLM_API_KEY → 先验拒绝（不伪装跑通）', async () => {
    await expect(
      createAskRuntimeSystem({ runtimeDir: tmpRoot(), sessionId: 'sim-session-1', env: {} }),
    ).rejects.toThrow(/LLM_API_KEY/);
  });

  it('fixtureId 物化到实际装配配置的 contextProfile.root', () => {
    const runtimeDir = tmpRoot();
    const selected = materializeSimFixtureConfig(runtimeDir, 'dummy-platform:finance');
    const config = parseYaml(readFileSync(selected.configPath, 'utf8')) as {
      contextProfiles: Record<string, { root: string }>;
    };
    const roots = Object.values(config.contextProfiles).map((profile) => profile.root);
    expect(selected.fixture.id).toBe('dummy-platform:finance');
    expect(roots).toHaveLength(1);
    expect(roots[0]).toBe(path.resolve(process.cwd(), 'scripts/eval/fixtures/dummy-platform'));
  });

  it('未知 fixtureId fail-closed，且不回落缺省夹具', async () => {
    const runtimeDir = tmpRoot();
    expect(() => materializeSimFixtureConfig(runtimeDir, 'missing:fixture')).toThrow(/未知 fixtureId/);
    await expect(createAskRuntimeSystem({
      runtimeDir,
      sessionId: 'sim-session-unknown-fixture',
      env: {},
      fixtureId: 'missing:fixture',
    })).rejects.toThrow(/未知 fixtureId/);
  });

  it('fixtureId 与显式 --config 同传时拒绝，避免夹具选择歧义', async () => {
    await expect(createAskRuntimeSystem({
      runtimeDir: tmpRoot(),
      sessionId: 'sim-session-conflict',
      env: {},
      fixtureId: 'dummy-platform:finance',
      argv: ['--config=/tmp/other.yaml'],
    })).rejects.toThrow(/不得同时提供/);
  });
});
