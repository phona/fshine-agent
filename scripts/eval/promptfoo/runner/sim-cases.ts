/** YAML is the only executable source of SimCase data. */
import { readFileSync } from 'node:fs';
import { parse as parseYaml } from 'yaml';

import {
  validateSimCase,
  type SimActionKind,
  type SimCase,
  type SimInjection,
} from '../../sim/case';

export const SIM_YAML = new URL('../cases/sim.yaml', import.meta.url);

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

export function loadSimCatalog(): SimCaseDefinition[] {
  const document = parseYaml(readFileSync(SIM_YAML, 'utf8')) as { cases: SimCaseDefinition[] };
  return document.cases;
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

const CATALOG = Object.freeze(loadSimCatalog().map((entry) => Object.freeze({
  entry,
  caseDef: simCaseFromYaml(entry),
})));

function select(ids: readonly string[]): readonly SimCase[] {
  return Object.freeze(ids.map((id) => {
    const found = CATALOG.find((candidate) => candidate.caseDef.id === id);
    if (found === undefined) throw new Error(`YAML SimCase 缺失：${id}`);
    return found.caseDef;
  }));
}

export function loadSimCanary(sourceCaseId: string): SimCase {
  const found = CATALOG.find((candidate) => candidate.entry.sourceCaseId === sourceCaseId);
  if (found === undefined) throw new Error(`未知 sim sourceCaseId：${sourceCaseId}`);
  return found.caseDef;
}

/** Compatibility exports: every value below is projected from sim.yaml. */
export const SIM_CASES = select(['SIM-05', 'SIM-01', 'SIM-02']);
export const SIM_READ_SCENARIO_CASES = select(['SIM-03', 'SIM-04', 'SIM-06', 'SIM-07', 'SIM-08']);
export const SIM_WRITE_CASES = select(['SIM-09', 'SIM-10']);
export const FINANCE_AR_CASES = select(['SIM-FIN-01', 'SIM-FIN-02', 'SIM-FIN-03', 'SIM-FIN-04', 'SIM-FIN-05']);
export const SIM_INTERACTION_CASES = select(['SIM-INT-01', 'SIM-INT-02']);
export const SIM_READ_CASES = select([
  'SIM-05', 'SIM-01', 'SIM-02', 'SIM-03', 'SIM-04', 'SIM-06', 'SIM-07', 'SIM-08',
  'SIM-FIN-01', 'SIM-FIN-02', 'SIM-FIN-03', 'SIM-FIN-04', 'SIM-FIN-05',
]);
export const SIM_ALL_CASES = Object.freeze([...SIM_READ_CASES, ...SIM_WRITE_CASES]);
export const SIM_INTERACTION_BLOCKED_CASES: readonly BlockedInteractionCase[] = Object.freeze(
  ['SIM-INT-03', 'SIM-INT-04'].map((id) => {
    const found = CATALOG.find((candidate) => candidate.caseDef.id === id);
    if (found === undefined) throw new Error(`YAML SimCase 缺失：${id}`);
    if (found.entry.enabled !== false || found.entry.blockedBy === null || found.entry.blockedBy.trim() === '') {
      throw new Error(`${id}: blocked 交互用例必须由 YAML 声明 enabled:false 与 blockedBy`);
    }
    return Object.freeze({ case: found.caseDef, blockedBy: found.entry.blockedBy });
  }),
);
