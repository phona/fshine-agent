export interface EvidenceFile {
  readonly path: string;
  readonly sha256: string;
  readonly bytes: number;
}

export interface ResultGuards {
  readonly oracleBound: boolean;
  readonly fixtureBound: boolean;
  readonly evidenceComplete: boolean;
  readonly protocolValid: boolean;
  readonly notBlocked: boolean;
}

export interface ResultEvidence {
  readonly root: string;
  readonly envelope: string;
  readonly manifestSha256: string;
  readonly files: readonly EvidenceFile[];
}

export interface ResultEnvelope {
  readonly schemaVersion: 1;
  readonly caseId: string;
  readonly trial: number;
  readonly kind: 'fixed' | 'sim' | 'exploration';
  readonly oracleId: string;
  readonly fixtureId: string;
  readonly status: 'completed' | 'inconclusive' | 'blocked';
  readonly verdict: 'PASS' | 'FAIL' | 'INCONCLUSIVE' | 'BLOCKED';
  readonly oracleVerdict: 'PASS' | 'FAIL' | 'INCONCLUSIVE' | 'BLOCKED';
  readonly reply: string;
  readonly guards: ResultGuards;
  readonly evidence: ResultEvidence;
  readonly error: { readonly code: string; readonly message: string } | null;
}

export interface SidecarResult {
  readonly envelope: ResultEnvelope;
  readonly envelopePath: string;
  readonly sha256: string;
  readonly fileCount: number;
}

export const PROMPTFOO_ROOT: string;
export const REPO_ROOT: string;
export const CASE_FILES: readonly string[];
export const DEFAULT_OUTPUT_ROOT: string;

export interface LoadedCaseDocument<T = unknown> {
  readonly file: string;
  readonly document: T;
}

export function discoverCaseFiles(root?: string): string[];
export function loadCaseDocuments<T = unknown>(root?: string): LoadedCaseDocument<T>[];

export function sha256Hex(value: string | Uint8Array): string;
export function isInsideRoot(root: string, target: string): boolean;
export function assertInsideRoot(root: string, target: string, label?: string): string;
export function repoRelative(absolutePath: string): string;
export function safeSegment(value: string, label: string): string;
export function caseTrialDir(outRoot: string, caseId: string, trial: number): string;
export function collectEvidenceFiles(root: string, directory: string): EvidenceFile[];
export function writeEnvelopeSidecar(sidecarDir: string, envelope: ResultEnvelope): SidecarResult;
export function readJson<T = unknown>(filePath: string): T;
export function fileExists(filePath: string): boolean;
