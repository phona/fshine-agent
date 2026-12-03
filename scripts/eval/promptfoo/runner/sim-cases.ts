/** Chaptered YAML is the only executable source of SimCase data. */
import {
  validateSimCase,
  type SimActionKind,
  type SimCase,
  type SimInjection,
} from '../../sim/case';
import { resolveFixtureDeclaration, type SimFixturePool } from '../../sim/cases/fixtures';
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

export interface SimDirectoryItem {
  readonly entry: SimCaseDefinition;
  readonly caseDef: SimCase;
  readonly pool: SimFixturePool;
}

interface SimCatalogItem extends SimDirectoryItem {
  readonly chapter: string;
  readonly order: number;
}

export interface SimDirectories {
  readonly simCases: readonly SimCase[];
  readonly readScenarioCases: readonly SimCase[];
  readonly writeCases: readonly SimCase[];
  readonly financeCases: readonly SimCase[];
  readonly interactionCases: readonly SimCase[];
  readonly runnableCases: readonly SimCase[];
  readonly readCases: readonly SimCase[];
  readonly allCases: readonly SimCase[];
  readonly blockedCases: readonly SimCase[];
  readonly interactionBlockedCases: readonly BlockedInteractionCase[];
}

function loadSimChapters(root?: string): SimChapterDocument[] {
  return loadCaseDocuments<SimChapterDocument>(root)
    .filter(({ document }) => document.suite === 'sim')
    .map(({ document }) => document);
}

export function loadSimCatalog(root?: string): SimCaseDefinition[] {
  return loadSimChapters(root).flatMap((document) => document.cases);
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

function loadCatalogItems(root?: string): SimCatalogItem[] {
  return loadSimChapters(root).flatMap((document) => document.cases.map((entry) => ({
    chapter: document.chapter,
    order: document.order,
    entry,
    caseDef: simCaseFromYaml(entry),
    pool: resolveFixtureDeclaration(entry.fixtureId).pool,
  })));
}

const CATALOG = Object.freeze(loadCatalogItems().map((item) => Object.freeze(item)));

function isRunnable(item: SimDirectoryItem): boolean {
  return item.entry.enabled !== false && (item.entry.blocked === null || item.entry.blocked === undefined);
}

function casesOf(items: readonly SimDirectoryItem[]): readonly SimCase[] {
  return Object.freeze(items.map((item) => item.caseDef));
}

/**
 * Derive every compatibility directory from YAML membership plus the fixture's
 * declared runner pool. Chapter names and case ids are deliberately absent here:
 * adding or renaming a YAML chapter cannot leave a runner pool stale.
 */
export function deriveSimDirectories(items: readonly SimDirectoryItem[]): SimDirectories {
  const runnable = items.filter(isRunnable);
  const simCases = casesOf(runnable.filter((item) => item.pool === 'read'));
  const financeCases = casesOf(runnable.filter((item) => item.pool === 'finance'));
  const interactionCases = casesOf(runnable.filter((item) => item.pool === 'interaction'));
  const readCases = casesOf(runnable.filter((item) => item.pool === 'read' || item.pool === 'finance'));
  const writeCases = casesOf(items.filter((item) => item.pool === 'write'));
  const allCases = casesOf(items.filter((item) => item.pool !== 'interaction'));
  const blockedCases = casesOf(items.filter((item) => !isRunnable(item)));
  const interactionBlockedCases = Object.freeze(
    items
      .filter((item) => item.pool === 'interaction' && !isRunnable(item))
      .map((item) => {
        if (item.entry.enabled !== false || item.entry.blockedBy === null || item.entry.blockedBy.trim() === '') {
          throw new Error(`${item.caseDef.id}: blocked 交互用例必须由 YAML 声明 enabled:false 与 blockedBy`);
        }
        return Object.freeze({ case: item.caseDef, blockedBy: item.entry.blockedBy });
      }),
  );
  return Object.freeze({
    simCases,
    readScenarioCases: simCases,
    writeCases,
    financeCases,
    interactionCases,
    runnableCases: casesOf(runnable),
    readCases,
    allCases,
    blockedCases,
    interactionBlockedCases,
  });
}

export function loadSimCanary(sourceCaseId: string): SimCase {
  const found = CATALOG.find((candidate) => candidate.entry.sourceCaseId === sourceCaseId);
  if (found === undefined) throw new Error(`未知 sim sourceCaseId：${sourceCaseId}`);
  return found.caseDef;
}

const DIRECTORIES = deriveSimDirectories(CATALOG);

// Compatibility exports are projections, never a second case catalog.
export const SIM_CASES = DIRECTORIES.simCases;
export const SIM_READ_SCENARIO_CASES = DIRECTORIES.readScenarioCases;
export const SIM_WRITE_CASES = DIRECTORIES.writeCases;
export const FINANCE_AR_CASES = DIRECTORIES.financeCases;
export const SIM_INTERACTION_CASES = DIRECTORIES.interactionCases;
export const SIM_RUNNABLE_CASES = DIRECTORIES.runnableCases;
export const SIM_READ_CASES = DIRECTORIES.readCases;
export const SIM_ALL_CASES = DIRECTORIES.allCases;
export const SIM_BLOCKED_CASES = DIRECTORIES.blockedCases;
export const SIM_INTERACTION_BLOCKED_CASES = DIRECTORIES.interactionBlockedCases;
