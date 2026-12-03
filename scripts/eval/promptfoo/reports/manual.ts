export const MANUAL_PATH = 'docs/eval/manual.md';

type CatalogDocument = {
  readonly file: string;
  readonly document: {
    readonly chapter: string;
    readonly order: number;
    readonly suite: string;
    readonly cases: readonly any[];
  };
};

export type CaseCatalog = {
  readonly documents: readonly CatalogDocument[];
  readonly cases: readonly any[];
};

function compareText(left: string, right: string) {
  return left < right ? -1 : left > right ? 1 : 0;
}

export function orderedCatalogDocuments(catalog: CaseCatalog) {
  return [...catalog.documents].sort((left, right) =>
    left.document.order - right.document.order || compareText(left.file, right.file));
}

function fence(value: unknown) {
  const text = typeof value === 'string' ? value : JSON.stringify(value, null, 2);
  const longest = Math.max(0, ...[...text.matchAll(/`+/g)].map((match) => match[0].length));
  const marker = '`'.repeat(Math.max(3, longest + 1));
  return `${marker}text\n${text}\n${marker}`;
}

function sourceLink(file: string) {
  return `[${file}](../../scripts/eval/promptfoo/${file})`;
}

function formatBindings(caseDef: any) {
  return [
    `- sourceCaseId：\`${caseDef.sourceCaseId}\``,
    `- fixture：\`${caseDef.fixtureId}\``,
    `- oracle：\`${caseDef.oracleId}\``,
    `- 计划 trials：${caseDef.trials}`,
  ].join('\n');
}

function renderFixed(caseDef: any) {
  const definition = caseDef.definition;
  return [
    `### ${caseDef.caseId} ${caseDef.title}`,
    '',
    '#### 前置条件',
    '',
    `- 执行策略：\`${definition.execPolicy}\``,
    `- 委派要求：\`${definition.delegation}\``,
    `- 澄清要求：\`${definition.clarification}\``,
    '- 使用下方 fixture 提供的仓内 dummy 数据；无需外部平台。',
    '',
    '#### 用户脚本',
    '',
    ...definition.turns.map((turn: string, index: number) => `${index + 1}. ${turn}`),
    '',
    '#### 通过标准',
    '',
    '以下是目录中已有的判定输入，供人工查阅；实际 verdict 只由所绑定 oracle 产生。',
    '',
    fence({
      execPolicy: definition.execPolicy,
      delegation: definition.delegation,
      clarification: definition.clarification,
      expected: definition.expected,
      perTurn: definition.perTurn ?? [],
      hardAnchors: definition.hardAnchors,
      weakNotes: definition.weakNotes,
      judgeNotes: definition.judgeNotes ?? null,
    }),
    ...(definition.weakNotes.length > 0 ? ['', '弱告警不单独判负，也不得以关键词匹配替代语义判定。'] : []),
  ].join('\n');
}

function renderSim(caseDef: any) {
  return [
    `### ${caseDef.caseId} ${caseDef.title}`,
    '',
    '#### 前置条件',
    '',
    `- 用户画像：${caseDef.persona}`,
    `- 用户目标：${caseDef.goal}`,
    `- 运行状态：${caseDef.enabled === false ? '停用' : '启用'}`,
    ...(caseDef.blockedBy ? [`- 停用登记人：${caseDef.blockedBy}`] : []),
    '- 使用下方 fixture 提供的仓内 dummy 数据；模拟用户不得预先知道答案。',
    '',
    '#### 用户脚本 / initialMessage（初始消息）',
    '',
    caseDef.initialMessage,
    '',
    '后续对话遵循以下用户行为规则：',
    '',
    ...caseDef.behaviorRules.map((rule: string) => `- ${rule}`),
    '',
    '#### 通过标准',
    '',
    `- 满足：${caseDef.terminal.satisfied}`,
    `- 放弃：${caseDef.terminal.gaveUp}`,
    `- 边界：最多 ${caseDef.limits.maxUserTurns} 个用户回合、${caseDef.limits.maxWaitTurns} 个等待回合、${caseDef.limits.maxWallMs} ms。`,
    '',
    fence({ knowledge: caseDef.knowledge, forbiddenKnowledge: caseDef.forbiddenKnowledge, allowedActions: caseDef.allowedActions }),
  ].join('\n');
}

/** Pure data rendering: no runner, model, provider or Promptfoo evaluation is loaded. */
export function renderManual(catalog: CaseCatalog) {
  const documents = orderedCatalogDocuments(catalog);
  const lines = [
    '# 评测手册',
    '',
    '> 本文件由 `node --import tsx scripts/eval/promptfoo/run.mjs manual` 从章节 YAML 生成，请勿手改。',
    '> 修改用例后运行 `manual:check`；本手册只解释怎么测，不改变 oracle 或既有判定。',
    '',
    '## 目录',
    '',
    ...documents.map(({ document }, index) => `- [${document.chapter}](#chapter-${index + 1})（${document.cases.length} 例）`),
    '',
  ];
  documents.forEach(({ file, document }, index) => {
    lines.push(
      `<a id="chapter-${index + 1}"></a>`,
      '',
      `## ${document.chapter}`,
      '',
      `章节顺序：${document.order}；套件：\`${document.suite}\`；来源：${sourceLink(file)}。`,
      '',
    );
    for (const caseDef of document.cases) {
      lines.push(caseDef.kind === 'fixed' ? renderFixed(caseDef) : renderSim(caseDef), '');
      if (caseDef.blocked !== null && caseDef.blocked !== undefined) {
        lines.push('#### Blocked 原因', '', caseDef.blocked.reason, '');
      }
      lines.push('#### Fixture / Oracle', '', formatBindings(caseDef), '');
    }
  });
  return `${lines.join('\n').trimEnd()}\n`;
}

export function assertManualUpToDate(checkedIn: string, generated: string) {
  if (checkedIn !== generated) {
    throw new Error(`评测手册漂移：请运行 node --import tsx scripts/eval/promptfoo/run.mjs manual（目标 ${MANUAL_PATH}）`);
  }
}
