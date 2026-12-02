import { spawn } from 'node:child_process';

export class ChildProcessError extends Error {
  constructor(code, message, details = {}) {
    super(message);
    this.name = 'ChildProcessError';
    this.code = code;
    this.stdout = details.stdout ?? '';
    this.stderr = details.stderr ?? '';
    this.signal = details.signal ?? null;
  }
}

/**
 * Async process boundary used by the Promptfoo provider. Cancellation is passed
 * straight to spawn(); no shell and no synchronous process API are involved.
 */
export function runProcess(command, args, options = {}) {
  const {
    cwd = process.cwd(),
    env = process.env,
    input,
    signal,
    maxOutputBytes = 32 * 1024 * 1024,
  } = options;

  if (signal?.aborted) {
    return Promise.reject(new ChildProcessError('ABORTED', '子进程启动前已取消'));
  }

  return new Promise((resolve, reject) => {
    const child = spawn(command, args, {
      cwd,
      env,
      stdio: ['pipe', 'pipe', 'pipe'],
      signal,
      shell: false,
    });
    const stdout = [];
    const stderr = [];
    let stdoutBytes = 0;
    let stderrBytes = 0;
    let settled = false;

    const fail = (error) => {
      if (settled) return;
      settled = true;
      reject(error);
    };

    child.stdout.on('data', (chunk) => {
      stdoutBytes += chunk.length;
      if (stdoutBytes > maxOutputBytes) {
        child.kill('SIGKILL');
        fail(new ChildProcessError('OUTPUT_LIMIT', `子进程 stdout 超过 ${maxOutputBytes} bytes`, {
          stdout: Buffer.concat(stdout).toString('utf8'),
          stderr: Buffer.concat(stderr).toString('utf8'),
        }));
        return;
      }
      stdout.push(chunk);
    });
    child.stderr.on('data', (chunk) => {
      stderrBytes += chunk.length;
      if (stderrBytes > maxOutputBytes) {
        child.kill('SIGKILL');
        fail(new ChildProcessError('OUTPUT_LIMIT', `子进程 stderr 超过 ${maxOutputBytes} bytes`, {
          stdout: Buffer.concat(stdout).toString('utf8'),
          stderr: Buffer.concat(stderr).toString('utf8'),
        }));
        return;
      }
      stderr.push(chunk);
    });
    child.on('error', (error) => {
      const code = signal?.aborted || error?.name === 'AbortError' ? 'ABORTED' : (error?.code ?? 'SPAWN_ERROR');
      fail(new ChildProcessError(code, signal?.aborted ? '子进程已取消' : `子进程启动失败：${error.message}`, {
        stdout: Buffer.concat(stdout).toString('utf8'),
        stderr: Buffer.concat(stderr).toString('utf8'),
        signal: signal?.aborted ? 'ABORT' : null,
      }));
    });
    child.on('close', (code, exitSignal) => {
      if (settled) return;
      settled = true;
      resolve({
        code,
        signal: exitSignal,
        stdout: Buffer.concat(stdout).toString('utf8'),
        stderr: Buffer.concat(stderr).toString('utf8'),
      });
    });
    child.stdin.on('error', (error) => {
      // A child may close stdin before reading the request; its exit status and
      // stderr remain the authoritative result. EPIPE must not crash the parent.
      if (error?.code !== 'EPIPE') {
        fail(new ChildProcessError('STDIN_ERROR', `子进程 stdin 失败：${error.message}`));
      }
    });
    child.stdin.end(input ?? '');
  });
}
