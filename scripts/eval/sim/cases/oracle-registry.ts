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

/** Suite-local Oracle registry; all deterministic except explicitly judge-backed interaction oracles. */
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
