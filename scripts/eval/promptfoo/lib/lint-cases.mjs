import path from 'node:path';
import { pathToFileURL } from 'node:url';

import Ajv2020 from 'ajv/dist/2020.js';

import { PROMPTFOO_ROOT, loadCaseDocuments, readJson } from './paths.mjs';
import { loadFixedCanary, resolveFixedOracle } from '../runner/fixed.ts';
import { fixedCaseFromYaml } from '../runner/fixed-cases.ts';
import { loadSimCanary, resolveSimOracle, simCaseFromYaml } from '../runner/sim.ts';
import { resolveFixtureDeclaration } from '../../sim/cases/fixtures.ts';
import { simTruthHygieneErrors } from '../../sim/cases/truth-hygiene.ts';

const caseSchema = readJson(path.join(PROMPTFOO_ROOT, 'schema', 'case.schema.json'));
const ajv = new Ajv2020({ allErrors: true, strict: false });
const validateCaseSchema = ajv.compile(caseSchema);

export function loadCaseCatalog() {
  const documents = loadCaseDocuments();
  const cases = documents.flatMap((entry) => entry.document.cases);
  return { documents, cases };
}

function schemaErrors(validate, value, label) {
  if (validate(value)) return [];
  return (validate.errors ?? []).map((error) => `${label}${error.instancePath || '/'} ${error.message ?? 'schema 校验失败'}`);
}

function lintFixedDefinition(definition, label, errors) {
  if (definition === null || typeof definition !== 'object' || Array.isArray(definition)) return;
  if (Array.isArray(definition.turns)) {
    if (definition.turns.length === 0) errors.push(`${label}: fixed turns 不能为空`);
    for (const [index, turn] of definition.turns.entries()) {
      if (typeof turn !== 'string' || turn.trim() === '') errors.push(`${label}: fixed turns[${index}] 必须是非空文本`);
    }
  }
  // 空 hardAnchors 在现有目录中表示无文本锚点（执行事实仍由 oracle 判定）；
  // 这里只拒绝声称为非空却含空值的锚点，不改变用例数据。
  for (const [index, anchor] of (definition.hardAnchors ?? []).entries()) {
    if (anchor === null || typeof anchor !== 'object' || Array.isArray(anchor)) {
      errors.push(`${label}: hardAnchors[${index}] 必须是对象`);
      continue;
    }
    const values = anchor.values ?? anchor.numbers ?? anchor.patterns;
    if (values !== undefined && (!Array.isArray(values) || values.length === 0)) {
      errors.push(`${label}: hardAnchors[${index}] 的判据集合不能为空`);
    }
  }
  if (Array.isArray(definition.perTurn)) {
    const seenTurns = new Set();
    for (const expectation of definition.perTurn) {
      const turn = expectation?.turn;
      if (!Number.isSafeInteger(turn) || turn < 1 || turn > definition.turns.length) {
        errors.push(`${label}: perTurn.turn=${String(turn)} 超出 1..${definition.turns.length}`);
      }
      if (seenTurns.has(turn)) errors.push(`${label}: perTurn.turn 重复：${String(turn)}`);
      seenTurns.add(turn);
    }
  }
  const expected = definition.expected;
  if (expected !== null && typeof expected === 'object' && !Array.isArray(expected)) {
    if (expected.minExecutions !== undefined && (!Number.isSafeInteger(expected.minExecutions) || expected.minExecutions < 0)) {
      errors.push(`${label}: expected.minExecutions 必须是非负安全整数`);
    }
    if (expected.maxExecutions !== undefined && (!Number.isSafeInteger(expected.maxExecutions) || expected.maxExecutions < 0)) {
      errors.push(`${label}: expected.maxExecutions 必须是非负安全整数`);
    }
    if (expected.minExecutions !== undefined && expected.maxExecutions !== undefined && expected.minExecutions > expected.maxExecutions) {
      errors.push(`${label}: expected.minExecutions 不能大于 maxExecutions`);
    }
  }
}

// 日历词会随执行日期漂移；只检查格式，不判断语义。对话相对时间（刚才/之前）不在此列。
// 相对前缀与日历单位按组合识别，避免每加一个口语词就要再补一条枚举。
const CALENDAR_RELATIVE_PATTERN = /大前天|大后天|今天|昨天|明天|[上下本这前后](?:个)?(?:月(?:底|末)?|季度|(?:星期|周)(?:末|日)?)|[上下本这前后去]几?(?:天|日|年)|最近一个月|最近一周|最近七天|近一个月|近一周|月初|月中|月底|月末|周末/g;
const CALENDAR_ABSOLUTE_ANCHOR_PATTERN = /^[^\n]{0,24}(?:指|是|为|对应|映射为|：|:)\s*(\d{4}-\d{2}(?:-\d{2})?(?:\/W\d{6})?)/;
const NEGATED_CALENDAR_ANCHOR_PATTERN = /(?:不|未|非)(?:直接)?(?:指|是|为|对应|映射(?:为)?|等于|代表|表示)|并非|并不/;

/** 只接受肯定映射；同一词出现任一否定映射时 fail-closed，不被另一处正例掩盖。 */
function hasAffirmativeCalendarAnchor(knowledge, word) {
  let anchored = false;
  for (const line of knowledge.split('\n')) {
    let from = 0;
    while (from < line.length) {
      const index = line.indexOf(word, from);
      if (index === -1) break;
      const beforeWord = line.slice(0, index);
      const afterWord = line.slice(index + word.length);
      const match = CALENDAR_ABSOLUTE_ANCHOR_PATTERN.exec(afterWord);
      if (match !== null) {
        anchored = true;
        const dateStart = match[0].indexOf(match[1]);
        if (NEGATED_CALENDAR_ANCHOR_PATTERN.test(beforeWord)
          || NEGATED_CALENDAR_ANCHOR_PATTERN.test(match[0].slice(0, dateStart))) return false;
      }
      from = index + word.length;
    }
  }
  return anchored;
}

function lintSimCalendarFields(caseDef, label, errors) {
  const fields = [
    ['title', caseDef.title],
    ['goal', caseDef.goal],
    ['persona', caseDef.persona],
    ['initialMessage', caseDef.initialMessage],
    ...(Array.isArray(caseDef.knowledge) ? caseDef.knowledge.map((value, index) => [`knowledge[${index}]`, value]) : []),
    ...(Array.isArray(caseDef.behaviorRules) ? caseDef.behaviorRules.map((value, index) => [`behaviorRules[${index}]`, value]) : []),
    ['terminal.satisfied', caseDef.terminal?.satisfied],
    ['terminal.gaveUp', caseDef.terminal?.gaveUp],
  ];
  const knowledge = Array.isArray(caseDef.knowledge)
    ? caseDef.knowledge.filter((value) => typeof value === 'string').join('\n')
    : '';
  const hasCurrentDateAnchor = /当前日期\s*(?:是|为|：|:)\s*\d{4}-\d{2}-\d{2}/.test(knowledge);
  for (const [field, value] of fields) {
    if (typeof value !== 'string') continue;
    for (const match of value.matchAll(CALENDAR_RELATIVE_PATTERN)) {
      // 既有模糊指代评测可以声明当前日期与逐词绝对映射；未声明或映射被否定则 fail-closed。
      const anchored = hasCurrentDateAnchor && hasAffirmativeCalendarAnchor(knowledge, match[0]);
      if (!anchored) {
        errors.push(`${label}: ${field} 含日历相对词「${match[0]}」，日历敏感用例必须使用绝对日期`);
      }
    }
  }
}

export function lintCaseCatalog(catalog) {
  const errors = [];
  const blockedCaseIds = [];
  const seenCaseIds = new Set();
  const seenOrders = new Map();

  for (const suite of ['fixed', 'sim']) {
    if (!catalog.documents.some(({ document }) => document?.suite === suite)) {
      errors.push(`缺少 ${suite} 用例文档`);
    }
  }

  for (const { file, document } of catalog.documents) {
    errors.push(...schemaErrors(validateCaseSchema, document, `${file}: `));
    if (document === null || typeof document !== 'object' || !Array.isArray(document.cases)) continue;
    if (typeof document.chapter !== 'string' || document.chapter.trim() === '') {
      errors.push(`${file}: chapter 必须是非空文本`);
    }
    if (!Number.isSafeInteger(document.order) || document.order < 0) {
      errors.push(`${file}: order 必须是非负安全整数`);
    } else {
      const previous = seenOrders.get(document.order);
      if (previous !== undefined) errors.push(`${file}: order 重复：${document.order}（已用于 ${previous}）`);
      else seenOrders.set(document.order, file);
    }
    for (const caseDef of document.cases) {
      const label = `${file}:${String(caseDef?.caseId ?? '<unknown>')}`;
      if (caseDef.kind !== document.suite) errors.push(`${label}: kind=${String(caseDef.kind)} 与 suite=${String(document.suite)} 不一致`);
      if (typeof caseDef.caseId === 'string') {
        if (!/^[A-Za-z0-9][A-Za-z0-9._-]*$/.test(caseDef.caseId)) errors.push(`${label}: caseId 含非法字符`);
        if (seenCaseIds.has(caseDef.caseId)) errors.push(`${label}: caseId 重复：${caseDef.caseId}`);
        seenCaseIds.add(caseDef.caseId);
      }
      if (caseDef.blocked !== null && caseDef.blocked !== undefined) {
        if (typeof caseDef.blocked.reason !== 'string' || caseDef.blocked.reason.trim() === '') {
          errors.push(`${label}: blocked 用例必须给出非空 reason`);
        } else {
          blockedCaseIds.push(caseDef.caseId);
        }
      }
      if (caseDef.kind === 'sim') {
        if (caseDef.enabled === false) {
          if (caseDef.blocked === null || caseDef.blocked === undefined) errors.push(`${label}: enabled:false 必须同时登记 blocked.reason`);
          if (typeof caseDef.blockedBy !== 'string' || caseDef.blockedBy.trim() === '') errors.push(`${label}: enabled:false 必须给出非空 blockedBy`);
        } else if (caseDef.enabled === true) {
          if (caseDef.blocked !== null) errors.push(`${label}: enabled:true 不得同时标记 blocked`);
          if (caseDef.blockedBy !== null) errors.push(`${label}: enabled:true 的 blockedBy 必须为 null`);
        }
      }

      try {
        resolveFixtureDeclaration(caseDef.fixtureId);
      } catch (error) {
        errors.push(`${label}: ${error instanceof Error ? error.message : String(error)}`);
      }

      if (caseDef.kind === 'fixed') {
        try {
          const binding = resolveFixedOracle(caseDef.oracleId);
          const source = fixedCaseFromYaml(caseDef);
          lintFixedDefinition(caseDef.definition, label, errors);
          loadFixedCanary(caseDef.sourceCaseId);
          if (binding.sourceCaseId !== caseDef.sourceCaseId || source.id !== caseDef.sourceCaseId) {
            errors.push(`${label}: oracle/sourceCaseId 绑定不一致`);
          }
        } catch (error) {
          errors.push(`${label}: ${error instanceof Error ? error.message : String(error)}`);
        }
      } else if (caseDef.kind === 'sim') {
        lintSimCalendarFields(caseDef, label, errors);
        try {
          const oracle = resolveSimOracle(caseDef.oracleId);
          const source = loadSimCanary(caseDef.sourceCaseId);
          const projected = simCaseFromYaml(caseDef);
          if (oracle.id !== caseDef.oracleId) errors.push(`${label}: oracleId 绑定不一致`);
          if (source.id !== caseDef.caseId || projected.id !== caseDef.caseId) errors.push(`${label}: YAML caseId/sourceCaseId 绑定不一致`);
          for (const error of simTruthHygieneErrors(projected, oracle)) errors.push(`${label}: ${error}`);
        } catch (error) {
          errors.push(`${label}: ${error instanceof Error ? error.message : String(error)}`);
        }
      } else {
        errors.push(`${label}: kind 必须是 fixed 或 sim`);
      }
    }
  }

  return {
    ok: errors.length === 0,
    errors,
    caseCount: catalog.cases.length,
    blockedCaseIds,
  };
}

function main() {
  const report = lintCaseCatalog(loadCaseCatalog());
  if (!report.ok) {
    for (const error of report.errors) console.error(`[lint] ${error}`);
    process.exitCode = 1;
    return;
  }
  console.log(`[lint] ${report.caseCount} cases ok; blocked=${report.blockedCaseIds.length}${report.blockedCaseIds.length > 0 ? ` (${report.blockedCaseIds.join(', ')})` : ''}`);
}

if (process.argv[1] !== undefined && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href) {
  main();
}
