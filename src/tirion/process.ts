import { spawn } from 'node:child_process';

export type ProcessFailure = 'cancelled' | 'timeout' | 'output-limit' | 'launch' | 'signal';
export type ProcessResult = { code: number | null; stdout: string; failure?: ProcessFailure };
export type Invocation = {
  cwd: string; env: NodeJS.ProcessEnv; timeoutMs: number; signal?: AbortSignal;
  onSpawn?: (pid: number) => void;
  cleanGroup?: boolean;
};
export type Runner = (args: string[], options: Invocation) => Promise<ProcessResult>;

// Only used with a trusted absolute program and an explicit, non-inherited env.
// A separate process group lets the watchdog stop owned descendants as well.
export function runBounded(executable: string, args: string[], options: Invocation): Promise<ProcessResult> {
  const { cwd, env, signal, timeoutMs } = options;
  if (signal?.aborted) return Promise.resolve({ code: null, stdout: '', failure: 'cancelled' });
  return new Promise(resolve => {
    // Node forwards NODE_V8_COVERAGE even with an explicit environment unless
    // the key is present. Do not give a probe the parent's coverage write path.
    const child = spawn(executable, args, {
      cwd, env: { ...env, NODE_V8_COVERAGE: undefined }, shell: false, detached: true,
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    let failure: ProcessFailure | undefined;
    const output: Buffer[] = [];
    let bytes = 0;
    let errors = 0;
    function killGroup() {
      if (child.pid) {
        try {
          process.kill(-child.pid, 'SIGKILL');
        } catch {
          if (child.exitCode === null && child.signalCode === null) child.kill('SIGKILL');
        }
      }
    }
    function stop(reason: ProcessFailure) {
      if (failure) return;
      failure = reason;
      killGroup();
      child.stdout.destroy();
      child.stderr.destroy();
    }
    const abort = () => stop('cancelled');
    signal?.addEventListener('abort', abort, { once: true });
    const deadline = setTimeout(() => stop('timeout'), timeoutMs);
    child.stdout.on('data', (chunk: Buffer) => {
      bytes += chunk.length;
      if (bytes > 256 * 1024) stop('output-limit');
      else output.push(chunk);
    });
    // Drain, count and discard diagnostics. They can contain provider details.
    child.stderr.on('data', (chunk: Buffer) => {
      errors += chunk.length;
      if (errors > 64 * 1024) stop('output-limit');
    });
    child.once('error', () => stop('launch'));
    if (child.pid && options.onSpawn) {
      try { options.onSpawn(child.pid); } catch { stop('launch'); }
    }
    child.once('close', (code, termination) => {
      if (options.cleanGroup && !failure) killGroup();
      clearTimeout(deadline);
      signal?.removeEventListener('abort', abort);
      if (termination) failure ??= 'signal';
      resolve({ code, failure, stdout: failure ? '' : Buffer.concat(output).toString('utf8') });
    });
  });
}
