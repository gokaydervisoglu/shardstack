// One app build and one app server per shard. For Next, the build goes to
// <app>/.shardstack-build/<run>/shard-<k>/next with its own type-check config, so the developer's .next,
// tsconfig.json and a running dev server are never touched. The only file Next rewrites outside that
// directory is next-env.d.ts; it is put back after the run.
import { existsSync, mkdirSync, readdirSync, readFileSync, rmSync, rmdirSync, unlinkSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { BUILD_DIR_ENV } from './next.mjs';
import { exited, startTree, stopTree } from './platform.mjs';

const UP = '../../../'; // <app>/.shardstack-build/<run>/shard-<k> is three levels below <app>
const NOT_SOURCE = new Set(['node_modules', '.next', '.shardstack-build', '.shardstack', 'next-env.d.ts', 'tsconfig.tsbuildinfo', 'out', 'coverage',
  'test-results', 'playwright-report', 'blob-report', '.git', '.turbo', '.vercel']);
const CODE_FILE = /\.(ts|tsx|mts|cts)$/;

/**
 * The shard's tsconfig: the app's own config, its source tree (top-level entries except build output)
 * and the shard's generated Next types. Other shards' builds are never in scope.
 * @param {Array<{ name: string, dir: boolean }>} entries top-level entries of the app directory
 */
export function shardTsconfig(entries) {
  const picked = entries.filter((e) => !NOT_SOURCE.has(e.name)).sort((a, b) => (a.name < b.name ? -1 : 1));
  const include = [
    ...picked.filter((e) => e.dir).flatMap((e) => [`${UP}${e.name}/**/*.ts`, `${UP}${e.name}/**/*.tsx`, `${UP}${e.name}/**/*.mts`]),
    ...picked.filter((e) => !e.dir && CODE_FILE.test(e.name)).map((e) => `${UP}${e.name}`),
    `${UP}next-env.d.ts`,
    './next/types/**/*.ts',
  ];
  return `${JSON.stringify({ extends: `${UP}tsconfig.json`, include, exclude: [`${UP}node_modules`] }, null, 2)}\n`;
}

export const buildRoot = (appDir) => path.join(appDir, '.shardstack-build');
export const buildDirOf = (appDir, runId, shard) => path.join(buildRoot(appDir), runId, `shard-${shard.index}`);

/** Creates the shard's build directory (and its tsconfig when the app has one). */
export function createBuildDir(appDir, runId, shard) {
  const dir = buildDirOf(appDir, runId, shard);
  rmSync(dir, { recursive: true, force: true });
  mkdirSync(dir, { recursive: true });
  if (existsSync(path.join(appDir, 'tsconfig.json'))) {
    const entries = readdirSync(appDir, { withFileTypes: true }).map((e) => ({ name: e.name, dir: e.isDirectory() }));
    writeFileSync(path.join(dir, 'tsconfig.json'), shardTsconfig(entries));
  }
  return dir;
}

/** Removes a run's build directories, and the build root once it is empty. */
export function removeBuilds(appDir, runId) {
  rmSync(path.join(buildRoot(appDir), runId), { recursive: true, force: true });
  try { if (!readdirSync(buildRoot(appDir)).length) rmdirSync(buildRoot(appDir)); } catch { /* not there */ }
}

/** next-env.d.ts as it was before the run (null: it did not exist). */
export const snapshotNextEnv = (appDir) => {
  const file = path.join(appDir, 'next-env.d.ts');
  return { file, content: existsSync(file) ? readFileSync(file, 'utf8') : null };
};

export function restoreNextEnv({ file, content }) {
  if (content === null) { if (existsSync(file)) unlinkSync(file); return; }
  if (!existsSync(file) || readFileSync(file, 'utf8') !== content) writeFileSync(file, content);
}

/** Starts the shard's app server (stays running until stopApp). */
export const startApp = ({ command, appDir, env, buildDir, logPath }) =>
  startTree(command, { cwd: appDir, env: buildDir ? { ...env, [BUILD_DIR_ENV]: buildDir } : env, logPath });
export const stopApp = (child) => stopTree(child);

/**
 * Waits until the app answers on `url` with anything below 500, the server exits, or `timeoutSec` passes.
 * @returns {Promise<void>}
 */
export async function waitForApp(url, { child, timeoutSec }) {
  const deadline = Date.now() + timeoutSec * 1000;
  let last = 'no answer';
  while (Date.now() < deadline) {
    if (child && (child.exitCode !== null || child.signalCode !== null)) throw new Error(`app server exited (code ${child.exitCode ?? child.signalCode}) before it answered on ${url}`);
    try {
      const res = await fetch(url, { redirect: 'manual', signal: AbortSignal.timeout(5000) });
      if (res.status < 500) return;
      last = `HTTP ${res.status}`;
    } catch (error) { last = error.cause?.code ?? error.message; }
    await new Promise((r) => setTimeout(r, 500));
  }
  throw new Error(`app did not answer on ${url} within ${timeoutSec}s (last: ${last})`);
}
