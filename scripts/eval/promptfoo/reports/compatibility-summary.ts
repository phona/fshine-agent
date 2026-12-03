export type CompatibilityVerdict = 'PASS' | 'FAIL' | 'INCONCLUSIVE' | 'BLOCKED';

export interface CompatibilityRow {
  readonly caseId: string;
  readonly trial: number;
  readonly kind?: string;
  readonly verdict: CompatibilityVerdict;
  readonly success: boolean;
  readonly error: string | null;
  /** Original judge-produced codes, copied from the preserved sidecar summary. */
  readonly failureCodes?: readonly string[];
  /** Artifact-relative directory that exists; omitted when no sidecar was produced. */
  readonly evidenceDir?: string;
}

export interface CaseCompatibilityCounts {
  total: number;
  passed: number;
  failed: number;
  inconclusive: number;
  blocked: number;
  assertionFailures: number;
}

export interface CompatibilitySummary {
  readonly schemaVersion: 1;
  readonly generatedAt: string;
  readonly total: number;
  readonly passed: number;
  readonly failed: number;
  readonly inconclusive: number;
  readonly blocked: number;
  readonly assertionFailures: number;
  readonly errors: number;
  readonly byCase: Readonly<Record<string, CaseCompatibilityCounts>>;
  readonly rows: readonly CompatibilityRow[];
}

interface ResultLike {
  readonly success?: boolean;
  readonly error?: string;
  readonly repeatIndex?: number;
  readonly caseId?: string;
  readonly metadata?: { readonly fshineResult?: Record<string, unknown> } | null;
  readonly response?: { readonly metadata?: { readonly fshineResult?: Record<string, unknown> } | null } | null;
  readonly providerResponse?: { readonly metadata?: { readonly fshineResult?: Record<string, unknown> } | null } | null;
  readonly testCase?: { readonly metadata?: { readonly fshineCase?: Record<string, unknown> } | null } | null;
  readonly test?: { readonly metadata?: { readonly fshineCase?: Record<string, unknown> } | null } | null;
}

function resultMetadata(result: ResultLike): Record<string, unknown> | null {
  return result.metadata?.fshineResult
    ?? result.response?.metadata?.fshineResult
    ?? result.providerResponse?.metadata?.fshineResult
    ?? null;
}

function testMetadata(result: ResultLike): Record<string, unknown> | null {
  return result.testCase?.metadata?.fshineCase
    ?? result.test?.metadata?.fshineCase
    ?? null;
}

/** Keep every Promptfoo result row; this report never re-judges business behavior. */
export function buildCompatibilitySummary(evaluation: { readonly results?: readonly ResultLike[] } | null | undefined): CompatibilitySummary {
  const results = Array.isArray(evaluation?.results) ? evaluation.results : [];
  const rows: CompatibilityRow[] = results.map((result) => {
    const metadata = resultMetadata(result);
    const testCase = testMetadata(result);
    const error = typeof result.error === 'string' ? result.error : null;
    const rawVerdict = metadata?.['verdict'];
    const verdict: CompatibilityVerdict = rawVerdict === 'PASS' || rawVerdict === 'FAIL'
      || rawVerdict === 'INCONCLUSIVE' || rawVerdict === 'BLOCKED'
      ? rawVerdict
      : result.success === true ? 'PASS' : error === null ? 'FAIL' : 'INCONCLUSIVE';
    return {
      caseId: String(metadata?.['caseId'] ?? testCase?.['caseId'] ?? result.caseId ?? 'UNKNOWN'),
      trial: Number(metadata?.['trial'] ?? ((Number(result.repeatIndex) || 0) + 1)),
      ...(typeof metadata?.['kind'] === 'string' ? { kind: metadata['kind'] } : {}),
      verdict,
      success: result.success === true,
      error,
    };
  });
  const byCase: Record<string, CaseCompatibilityCounts> = {};
  for (const row of rows) {
    const entry = byCase[row.caseId] ?? {
      total: 0, passed: 0, failed: 0, inconclusive: 0, blocked: 0, assertionFailures: 0,
    };
    entry.total += 1;
    if (row.success && row.verdict === 'PASS') entry.passed += 1;
    if (!row.success && row.verdict === 'FAIL') entry.failed += 1;
    if (row.verdict === 'INCONCLUSIVE') entry.inconclusive += 1;
    if (row.verdict === 'BLOCKED') entry.blocked += 1;
    if (!row.success && row.verdict === 'PASS') entry.assertionFailures += 1;
    byCase[row.caseId] = entry;
  }
  const sum = (key: Exclude<keyof CaseCompatibilityCounts, 'total'>) =>
    Object.values(byCase).reduce((total, entry) => total + entry[key], 0);
  return {
    schemaVersion: 1,
    generatedAt: new Date().toISOString(),
    total: rows.length,
    passed: sum('passed'),
    failed: sum('failed'),
    inconclusive: sum('inconclusive'),
    blocked: sum('blocked'),
    assertionFailures: sum('assertionFailures'),
    errors: rows.filter((row) => row.error !== null).length,
    byCase,
    rows,
  };
}
