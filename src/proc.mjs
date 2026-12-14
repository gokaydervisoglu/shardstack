// Short-lived child processes whose output is returned, not printed (the Supabase CLI prints local keys).
import { spawn } from 'node:child_process';
import { isWindows } from './platform.mjs';

/**
 * Runs `bin args` and resolves with its exit code and output. On Windows the command goes through the
 * shell, so CLIs installed as .cmd shims (npm, Scoop) are found.
 * @param {string} bin @param {string[]} args @param {{ cwd?: string, env?: NodeJS.ProcessEnv, timeoutMs?: number }} [options]
 * @returns {Promise<{ code: number, out: string, err: string }>}
 */
export function run(bin, args, { cwd, env, timeoutMs } = {}) {
  return new Promise((resolve) => {
    const child = spawn(bin, args, { cwd, env, shell: isWindows, windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'], timeout: timeoutMs });
    let out = '';
    let err = '';
    child.stdout.on('data', (chunk) => { out += chunk; });
    child.stderr.on('data', (chunk) => { err += chunk; });
    child.on('error', (error) => resolve({ code: -1, out, err: `${err}${error.message}` }));
    child.on('close', (code, signal) => resolve({ code: code ?? (signal ? 128 : 1), out, err }));
  });
}

/** First line of `bin --version`-style output, or null when the tool is missing or fails. */
export async function versionOf(bin, args = ['--version'], options = {}) {
  const r = await run(bin, args, options);
  if (r.code !== 0) return null;
  return (r.out || r.err).trim().split('\n')[0] || null;
}
