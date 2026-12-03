/** Chaptered YAML is the only executable source of SimCase data. */
import {
  validateSimCase,
  type SimActionKind,
  type SimCase,
  type SimInjection,
} from '../../sim/case';
import { loadCaseDocuments } from '../lib/paths.mjs';

export interface SimCaseDefinition {
  readonly caseId: string;
  readonly kind: 'sim';
  readonly title: string;
  readonly sourceCaseId: string;
  readonly fixtureId: string;
  readonly oracleId: string;
  readonly enabled: boolean;
  readonly blockedBy: string | null;
  readonly blocked: { readonly reason: string } | null;
  readonly injection?: SimInjection;
  readonly goal: string;
  readonly persona: string;
  readonly knowledge: readonly string[];
  readonly initialMessage: string;
  readonly behaviorRules: readonly string[];
  readonly forbiddenKnowledge: readonly string[];
  readonly allowedActions: readonly SimActionKind[];
  readonly terminal: { readonly satisfied: string; readonly gaveUp: string };
  readonly limits: { readonly maxUserTurns: number; readonly maxWaitTurns: number; readonly maxWallMs: number };
  readonly trials: number;
}

export interface BlockedInteractionCase {
  readonly case: SimCase;
  readonly blockedBy: string;
}

interface SimChapterDocument {
  readonly suite: string;
  readonly chapter: string;
  readonly order: number;
  readonly cases: SimCaseDefinition[];
}

interface SimCatalogItem {
  readonly chapter: string;
  readonly order: number;
  readonly entry: SimCaseDefinition;
  readonly caseDef: SimCase;
}

function loadSimChapters(): SimChapterDocument[] {
  return loadCaseDocuments<SimChapterDocument>()
    .filter(({ document }) => document.suite === 'sim')
    .map(({ document }) => document);
}

export function loadSimCatalog(): SimCaseDefinition[] {
  return loadSimChapters().flatMap((document) => document.cases);
}

/** Project one YAML entry into the existing SimCase shape without copying data. */
export function simCaseFromYaml(caseDef: SimCaseDefinition): SimCase {
  if (caseDef.sourceCaseId !== caseDef.caseId) {
    throw new Error(`${caseDef.caseId}: Sim YAML sourceCaseId 必须与 caseId 相同`);
  }
  const projected: SimCase = {
    id: caseDef.caseId,
    goal: caseDef.goal,
    persona: caseDef.persona,
    knowledge: caseDef.knowledge,
    initialMessage: caseDef.initialMessage,
    behaviorRules: caseDef.behaviorRules,
    forbiddenKnowledge: caseDef.forbiddenKnowledge,
    allowedActions: caseDef.allowedActions,
    terminal: caseDef.terminal,
    fixtureId: caseDef.fixtureId,
    oracleId: caseDef.oracleId,
    limits: { ...caseDef.limits, trials: caseDef.trials },
    ...(caseDef.injection === undefined ? {} : { injection: caseDef.injection }),
  };
  const validation = validateSimCase(projected);
  if (!validation.ok) throw new Error(`SimCase 无效：${validation.errors.join('; ')}`);
  return projected;
}

function loadCatalogItems(): SimCatalogItem[] {
  return loadSimChapters().flatMap((document) => document.cases.map((entry) => ({
    chapter: document.chapter,
    order: document.order,
    entry,
    caseDef: simCaseFromYaml(entry),
  })));
}

const CATALOG = Object.freeze(loadCatalogItems().map((item) => Object.freeze(item)));

function isRunnable(item: SimCatalogItem): boolean {
  return item.entry.enabled !== false && (item.entry.blocked === null || item.entry.blocked === undefined);
}

function selectChapters(chapters: readonly string[], runnableOnly: boolean): readonly SimCase[] {
  const selected = chapters.flatMap((chapter) => {
    const cases = CATALOG.filter((item) => item.chapter === chapter && (!runnableOnly || isRunnable(item)));
    if (cases.length === 0) throw new Error(`Sim YAML 缺少可派生章节：${chapter}`);
    return cases;
  });
  return Object.freeze(selected.map((item) => item.caseDef));
}

export function loadSimCanary(sourceCaseId: string): SimCase {
  const found = CATALOG.find((candidate) => candidate.entry.sourceCaseId === sourceCaseId);
  if (found === undefined) throw new Error(`未知 sim sourceCaseId：${sourceCaseId}`);
  return found.caseDef;
}

/** Compatibility exports are derived from chapter metadata and runnable/blocked state. */
export const SIM_CASES = selectChapters(['recall'], true);
export const SIM_READ_SCENARIO_CASES = selectChapters(['lifecycle'], true);
export const SIM_WRITE_CASES = selectChapters(['write-blocked'], false);
export const FINANCE_AR_CASES = selectChapters(['finance'], true);
export const SIM_INTERACTION_CASES = selectChapters(['interaction'], true);
export const SIM_READ_CASES = selectChapters(['recall', 'lifecycle', 'finance'], true);
export const SIM_ALL_CASES = Object.freeze([...SIM_READ_CASES, ...SIM_WRITE_CASES]);
export const SIM_INTERACTION_BLOCKED_CASES: readonly BlockedInteractionCase[] = Object.freeze(
  CATALOG
    .filter((item) => item.chapter === 'interaction' && !isRunnable(item))
    .map((item) => {
      if (item.entry.enabled !== false || item.entry.blockedBy === null || item.entry.blockedBy.trim() === '') {
        throw new Error(`${item.caseDef.id}: blocked 交互用例必须由 YAML 声明 enabled:false 与 blockedBy`);
      }
      return Object.freeze({ case: item.caseDef, blockedBy: item.entry.blockedBy });
    }),
);
