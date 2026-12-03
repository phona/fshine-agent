import { orderedCatalogDocuments, type CaseCatalog } from './manual.ts';

type SummaryRow = {
  readonly caseId: string;
  readonly trial: number;
  readonly verdict: string;
  readonly failureCodes?: readonly string[];
  readonly evidenceDir?: string;
  readonly error?: string | null;
};

export type CompatibilitySummaryInput = {
  readonly generatedAt?: string;
  readonly rows: readonly SummaryRow[];
  readonly [key: string]: unknown;
};

function cell(value: unknown) {
  return String(value ?? '—').replace(/\|/g, '\\|').replace(/\r?\n/g, '<br>');
}

function codeCell(codes: readonly string[] | undefined) {
  return (codes ?? []).length === 0 ? '—' : (codes ?? []).map((code) => `\`${cell(code)}\``).join('<br>');
}

function evidenceLink(evidenceDir: string, reportDir: string) {
  const segments = evidenceDir.split('/').filter((segment) => segment !== '' && segment !== '.');
  if (segments.some((segment) => segment === '..') || evidenceDir.startsWith('/')) {
    throw new Error(`证据目录必须是报告目录内的相对路径：${evidenceDir}`);
  }
  const target = pathPosixRelative(reportDir, segments.join('/'));
  return `[${cell(evidenceDir)}](${target.split('/').map(encodeURIComponent).join('/')})`;
}

function pathPosixRelative(fromDir: string, toPath: string) {
  const from = fromDir.split('/').filter((segment) => segment !== '' && segment !== '.');
  const to = toPath.split('/');
  let shared = 0;
  while (shared < from.length && from[shared] === to[shared]) shared += 1;
  return [...from.slice(shared).map(() => '..'), ...to.slice(shared)].join('/');
}

/** Render recorded rows verbatim. This function never invokes or reimplements an oracle. */
export function renderRunReport(summary: CompatibilitySummaryInput, catalog: CaseCatalog, reportDir: string) {
  if (!Array.isArray(summary.rows)) throw new Error('compatibility-summary.json 缺少 rows 数组');
  const byCase = new Map<string, SummaryRow[]>();
  for (const row of summary.rows) {
    const rows = byCase.get(row.caseId) ?? [];
    rows.push(row);
    byCase.set(row.caseId, rows);
  }
  const lines = [
    '# 评测运行报告',
    '',
    `- 生成时间（原摘要）：${summary.generatedAt ?? '未提供'}`,
    `- 实际保留行数：${summary.rows.length}（所有 case×trial，不筛绿）`,
    '- verdict、失败码与证据位置均从 compatibility-summary.json 原样转述；本渲染器未重新判定语义，也未从文本推导结论。',
    '',
    '## 目录',
    '',
  ];
  const ordered = orderedCatalogDocuments(catalog);
  const seen = new Set<string>();
  for (const { document } of ordered) {
    for (const caseDef of document.cases) {
      if (!byCase.has(caseDef.caseId)) continue;
      seen.add(caseDef.caseId);
      lines.push(`- [${document.chapter} / ${caseDef.caseId} ${caseDef.title}](#${encodeURIComponent(caseDef.caseId)})`);
    }
  }
  for (const caseId of byCase.keys()) {
    if (!seen.has(caseId)) lines.push(`- [目录外 / ${caseId}](#${encodeURIComponent(caseId)})`);
  }
  lines.push('');

  const renderCase = (caseDef: any | undefined, caseId: string) => {
    const rows = [...(byCase.get(caseId) ?? [])].sort((left, right) => left.trial - right.trial);
    lines.push(
      `<a id="${encodeURIComponent(caseId)}"></a>`,
      '',
      `## ${caseDef === undefined ? '目录外' : caseDef.chapter ?? ''} / ${caseId}${caseDef?.title ? ` ${caseDef.title}` : ''}`,
      '',
    );
    if (caseDef !== undefined) {
      lines.push(
        `- 来源：${caseDef.file}`,
        `- fixture：\`${caseDef.fixtureId ?? '未提供'}\`；oracle：\`${caseDef.oracleId ?? '未提供'}\``,
        `- YAML 计划 trials：${caseDef.trials ?? '未提供'}；报告实际 trials：${rows.length}`,
        ...(caseDef.blocked ? [`- Blocked 原因：${caseDef.blocked.reason}`] : []),
        '',
      );
    }
    lines.push(
      '| case | trial | verdict | 失败码 | 错误 | 证据 |',
      '| --- | ---: | --- | --- | --- | --- |',
      ...rows.map((row) => `| ${cell(row.caseId)} | ${cell(row.trial)} | ${cell(row.verdict)} | ${codeCell(row.failureCodes)} | ${cell(row.error)} | ${row.evidenceDir ? evidenceLink(row.evidenceDir, reportDir) : '未提供证据目录'} |`),
      '',
    );
  };

  for (const { file, document } of ordered) {
    for (const caseDef of document.cases) {
      if (!seen.has(caseDef.caseId)) continue;
      renderCase({ ...caseDef, file, chapter: document.chapter }, caseDef.caseId);
    }
  }
  for (const caseId of byCase.keys()) {
    if (!seen.has(caseId)) renderCase(undefined, caseId);
  }
  return `${lines.join('\n').trimEnd()}\n`;
}
