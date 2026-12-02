import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { ALL_CASES } from './cases';
import { sha256Hex } from './hash';
import { judgeExisting } from './runner';
import { REPO_ROOT } from '../promptfoo/lib/paths.mjs';

const dirs: string[] = [];
afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function archive(): { root: string; criteria: string; cases: string; manifest: string } {
  mkdirSync(path.join(REPO_ROOT, '.runtime'), { recursive: true });
  const root = mkdtempSync(path.join(REPO_ROOT, '.runtime', 'judge-existing-test-'));
  dirs.push(root);
  mkdirSync(path.join(root, 'criteria'), { recursive: true });
  mkdirSync(path.join(root, 'runs'), { recursive: true });
  const criteria = '{"schemaVersion":1}\n';
  const cases = JSON.stringify(ALL_CASES) + '\n';
  const manifest = path.join(root, 'manifest.json');
  writeFileSync(path.join(root, 'criteria', 'criteria.json'), criteria);
  writeFileSync(path.join(root, 'criteria', 'cases.json'), cases);
  writeFileSync(manifest, JSON.stringify({ criteriaSha256: sha256Hex(criteria), casesSha256: sha256Hex(cases) }));
  return { root, criteria, cases, manifest };
}

describe('judge-existing frozen archive integrity', () => {
  it.each(['manifest.json', 'criteria/criteria.json', 'criteria/cases.json', 'runs'])('missing %s exits 2', (missing) => {
    const { root } = archive();
    rmSync(path.join(root, missing), { recursive: true, force: true });
    expect(judgeExisting(root)).toBe(2);
  });

  it('empty runs exits 2 rather than reporting a successful rejudge', () => {
    expect(judgeExisting(archive().root)).toBe(2);
  });

  it.each(['criteria.json', 'cases.json'])('a changed frozen %s copy exits 2', (name) => {
    const { root } = archive();
    writeFileSync(path.join(root, 'criteria', name), '[]\n');
    expect(judgeExisting(root)).toBe(2);
  });
});
