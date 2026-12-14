// Next.js integration. A Next build inlines the app's public addresses, so every shard needs its own
// build. withShardBuild() points Next at the shard's build directory and type-check config, and only
// while shardstack runs that build: `next dev` and a normal `next build` are unchanged.
import { existsSync, realpathSync } from 'node:fs';
import path from 'node:path';

export const BUILD_DIR_ENV = 'SHARDSTACK_BUILD_DIR';

/**
 * @template T
 * @param {T | ((phase: string, ctx: any) => T | Promise<T>)} config the app's own Next config (object or function)
 * @returns {T | ((phase: string, ctx: any) => Promise<T>)}
 */
export function withShardBuild(config) {
  const dir = process.env[BUILD_DIR_ENV];
  if (!dir) return config;
  const shard = shardSettings(dir, process.cwd());
  const apply = (resolved) => ({
    ...resolved,
    distDir: shard.distDir,
    ...(shard.tsconfigPath ? { typescript: { ...(resolved?.typescript ?? {}), tsconfigPath: shard.tsconfigPath } } : {}),
  });
  if (typeof config === 'function') return async (...args) => apply(await config(...args));
  return apply(config);
}

/**
 * Checks the build directory the harness handed over and returns Next's distDir and tsconfigPath for it,
 * both relative to the app directory. Only directories under <app>/.shardstack-build are accepted.
 */
export function shardSettings(dir, appDir) {
  const root = path.join(appDir, '.shardstack-build');
  let real;
  try { real = realpathSync(dir); } catch { throw new Error(`${BUILD_DIR_ENV}: ${dir} does not exist`); }
  const realRoot = existsSync(root) ? realpathSync(root) : root;
  if (!real.startsWith(realRoot + path.sep)) throw new Error(`${BUILD_DIR_ENV} must be a directory under ${root}`);
  const rel = path.relative(realpathSync(appDir), real).split(path.sep).join('/');
  // A JavaScript app has no tsconfig; the harness writes one for the shard only when the app has its own.
  const tsconfigPath = existsSync(path.join(real, 'tsconfig.json')) ? `${rel}/tsconfig.json` : null;
  return { distDir: `${rel}/next`, tsconfigPath };
}
