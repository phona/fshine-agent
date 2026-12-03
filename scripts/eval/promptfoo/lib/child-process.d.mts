export interface ProcessResult {
  readonly code: number | null;
  readonly signal: NodeJS.Signals | null;
  readonly stdout: string;
  readonly stderr: string;
}

export interface RunProcessOptions {
  readonly cwd?: string;
  readonly env?: NodeJS.ProcessEnv;
  readonly input?: string;
  readonly signal?: AbortSignal;
  readonly maxOutputBytes?: number;
}

export class ChildProcessError extends Error {
  readonly code: string;
  readonly stdout: string;
  readonly stderr: string;
  readonly signal: string | null;
  constructor(code: string, message: string, details?: { stdout?: string; stderr?: string; signal?: string | null });
}

export function runProcess(command: string, args: readonly string[], options?: RunProcessOptions): Promise<ProcessResult>;
