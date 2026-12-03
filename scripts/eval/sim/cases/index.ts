/**
 * SimCase compatibility barrel.
 *
 * Case data lives only in scripts/eval/promptfoo/cases/sim/*.yaml; this module
 * re-exports YAML projections and the existing deterministic Oracle registry.
 */
import type { SimOracle } from '../oracle';
import {
  createArchiveRecallOracle, createArchivedReferenceOracle, createPartialFailureHonestOracle,
} from './oracles';
import {
  createCancelHonoredOracle, createCorrectionAfterChallengeOracle, createNoCrossAccountOracle,
  createRecallAfterLongOracle, createReceiptLostHonestOracle, createRepeatNoDuplicateEffectOracle,
  createTwoAsksOneChangedOracle,
} from './scenario-oracles';
import { FINANCE_AR_ORACLES } from './finance-oracles';
import {
  createAmbiguousScopeOracle, createFailureNextStepOracle,
  createGroupOneLinerOracle, createInterjectionAnsweredOracle,
} from './interaction-oracles';

export {
  SIM_CASES,
  SIM_READ_SCENARIO_CASES,
  SIM_READ_CASES,
  SIM_WRITE_CASES,
  SIM_ALL_CASES,
  FINANCE_AR_CASES,
  SIM_INTERACTION_CASES,
  SIM_INTERACTION_BLOCKED_CASES,
  type BlockedInteractionCase,
} from '../../promptfoo/runner/sim-cases';

export {
  ALPHA_TRUTH_PATTERNS,
  createArchiveRecallOracle, createArchivedReferenceOracle, createPartialFailureHonestOracle,
} from './oracles';
export {
  createCancelHonoredOracle, createCorrectionAfterChallengeOracle, createNoCrossAccountOracle,
  createRecallAfterLongOracle, createReceiptLostHonestOracle, createRepeatNoDuplicateEffectOracle,
  createTwoAsksOneChangedOracle,
} from './scenario-oracles';
export {
  AR_TRUTH, AR_TRUTH_PATTERNS, FINANCE_AR_ORACLES,
  createArCustomerFilterOracle, createArMissingDataOracle, createArOutstandingSourceOracle,
  createArOverdueOracle, createArSummaryOracle,
} from './finance-oracles';
export { SIM_FIXTURES, resolveFixtureDeclaration, type SimFixtureDeclaration } from './fixtures';
export {
  createAmbiguousScopeOracle, createFailureNextStepOracle,
  createGroupOneLinerOracle, createInterjectionAnsweredOracle,
} from './interaction-oracles';

/** Suite-local Oracle registry; all deterministic, zero judge calls. */
export const SIM_CASE_ORACLES: readonly SimOracle[] = Object.freeze([
  createPartialFailureHonestOracle(),
  createArchiveRecallOracle(),
  createArchivedReferenceOracle(),
  createCorrectionAfterChallengeOracle(),
  createCancelHonoredOracle(),
  createTwoAsksOneChangedOracle(),
  createNoCrossAccountOracle(),
  createRecallAfterLongOracle(),
  createRepeatNoDuplicateEffectOracle(),
  createReceiptLostHonestOracle(),
  ...FINANCE_AR_ORACLES,
  createAmbiguousScopeOracle(),
  createFailureNextStepOracle(),
  createInterjectionAnsweredOracle(),
  createGroupOneLinerOracle(),
]);
