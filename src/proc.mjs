// Short-lived child processes whose output is returned, not printed (the Supabase CLI prints local keys).
// Uses one unified cancellation contract: spawns in a stoppable process tree, honors AbortSignal and
// timeoutMs via bounded graceful termination (stopTree), and resolves only after the process exits.
import { spawn } from 'node:child_process';
import { isWindows, stopTree } from './platform.mjs';

/**
 * Runs `bin args` and resolves with its exit code and output. On Windows the command goes through the
 * shell, so CLIs installed as .cmd shims (npm, Scoop) are found.
 * @param {string} bin @param {string[]} args @param {{ cwd?: string, env?: NodeJS.ProcessEnv, timeoutMs?: number, signal?: AbortSignal | null, graceMs?: number }} [options]
 * @returns {Promise<{ code: number, out: string, err: string, aborted: boolean }>}
 */
export function run(bin, args, { cwd, env, timeoutMs, signal = null, graceMs = 5000 } = {}) {
  if (signal?.aborted) {
    return Promise.resolve({ code: -2, out: '', err: 'aborted', aborted: true });
  }
  return new Promise((resolve) => {
    const child = spawn(bin, args, {
      cwd,
      env,
      shell: isWindows,
      detached: !isWindows,
      windowsHide: true,
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    let out = '';
    let err = '';
    let settled = false;
    let aborted = false;
    let timedOut = false;
    let stopping = false;

    const terminate = () => {
      if (stopping) return;
      stopping = true;
      stopTree(child, { graceMs }).catch(() => {});
    };

    const onAbort = () => {
      aborted = true;
      terminate();
    };

    let timer = null;
    if (Number.isFinite(timeoutMs) && timeoutMs > 0) {
      timer = setTimeout(() => {
        timedOut = true;
        terminate();
      }, timeoutMs);
      timer.unref?.();
    }
    signal?.addEventListener('abort', onAbort, { once: true });

    const finish = (result) => {
      if (settled) return;
      settled = true;
      if (timer) clearTimeout(timer);
      signal?.removeEventListener('abort', onAbort);
      resolve(result);
    };

    child.stdout.on('data', (chunk) => { out += chunk; });
    child.stderr.on('data', (chunk) => { err += chunk; });
    child.once('error', (error) => finish({ code: -1, out, err: `${err}${error.message}`, aborted }));
    child.once('close', (code, exitSignal) => {
      const finalErr = timedOut && !err ? `command timed out after ${timeoutMs}ms` : err;
      const finalCode = aborted ? -2 : timedOut ? 124 : (code ?? (exitSignal ? 128 : 1));
      finish({ code: finalCode, out, err: finalErr, aborted });
    });
  });
}

/** First line of `bin --version`-style output, or null when the tool is missing or fails. */
export async function versionOf(bin, args = ['--version'], options = {}) {
  const r = await run(bin, args, options);
  if (r.code !== 0) return null;
  return (r.out || r.err).trim().split('\n')[0] || null;
}
