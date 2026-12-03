import type { SimCase } from '../case';
import type { SimOracle } from '../oracle';
import { findCaseLeaks } from '../simulator';
import { normalizeForMatch } from '../contamination';

/**
 * Shared Sim truth-hygiene contract for the root CI guard and Promptfoo lint.
 * Truth patterns stay Oracle-side; YAML must register them as forbidden knowledge
 * and must not leak them through simulator-visible authoring fields.
 */
export function simTruthHygieneErrors(caseDef: SimCase, oracle: SimOracle): string[] {
  const errors: string[] = [];
  for (const pattern of oracle.truthPatterns) {
    if (!caseDef.forbiddenKnowledge.includes(pattern)) {
      errors.push(`forbiddenKnowledge 缺真值 ${pattern}`);
    }
  }
  const leaks = findCaseLeaks(caseDef, oracle.truthPatterns, normalizeForMatch);
  if (leaks.length > 0) errors.push(`用例字段泄漏真值：${leaks.join('、')}`);
  return errors;
}
