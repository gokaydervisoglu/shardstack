// The repository's shardstack config: where the app, Supabase and Playwright live, how to build and
// start the app, and which environment a shard server gets. Everything the harness needs to know about
// a repository comes from here; nothing about any one application is built into the package.
import { existsSync } from 'node:fs';
import path from 'node:path';
import { pathToFileURL } from 'node:url';

export const CONFIG_FILES = ['shardstack.config.ts', 'shardstack.config.mts', 'shardstack.config.mjs', 'shardstack.config.js', 'shardstack.config.json'];

/** Supabase services an E2E suite rarely needs; excluding them saves memory per shard. */
export const DEFAULT_EXCLUDES = ['studio', 'imgproxy', 'edge-runtime', 'logflare', 'vector', 'realtime'];

export const DEFAULTS = Object.freeze({
  app: { dir: '.', framework: 'next', build: 'next build', start: 'next start --hostname 127.0.0.1 --port {port}', readyPath: '/', readyTimeoutSec: 120 },
  supabase: { dir: 'supabase', exclude: DEFAULT_EXCLUDES, isolateNetwork: true },
  playwright: { config: 'playwright.config.ts', shardConfig: null },
  seed: null,
  ports: { app: 3100, supabase: 24000, step: 10 },
  shards: { max: 8, perShard: { ramGiB: 1.5, cpuThreads: 2.5, diskGiB: 0.6 }, reserve: { ramGiB: 4, diskGiB: 3 } },
  env: {},
  safety: { allowHosts: ['127.0.0.1', 'localhost', '::1'], passEnv: [], forbidEnv: [] },
  skips: 'reason',
  temperatureGuard: { maxC: 100 },
  timeoutMin: 60,
  outDir: '.shardstack',
});

/** Identity helper for typed config files. */
export const defineConfig = (config) => config;

const isObject = (value) => value !== null && typeof value === 'object' && !Array.isArray(value);

/** Deep merge of plain objects; arrays and scalars from `over` replace those of `base`. */
export function merge(base, over) {
  if (!isObject(base) || !isObject(over)) return over === undefined ? base : over;
  const out = { ...base };
  for (const [key, value] of Object.entries(over)) out[key] = value === undefined ? base[key] : merge(base[key], value);
  return out;
}

export class ConfigError extends Error {}

/**
 * Checks a merged config and returns a list of problems (empty when valid).
 * @param {any} c
 */
export function validate(c) {
  const problems = [];
  const str = (value, name) => { if (typeof value !== 'string' || !value.trim()) problems.push(`${name} must be a non-empty string`); };
  const int = (value, name, min, max) => { if (!Number.isInteger(value) || value < min || value > max) problems.push(`${name} must be an integer between ${min} and ${max}`); };
  str(c.app?.dir, 'app.dir');
  if (!['next', 'custom'].includes(c.app?.framework)) problems.push(`app.framework must be "next" or "custom"`);
  str(c.app?.build, 'app.build');
  str(c.app?.start, 'app.start');
  if (typeof c.app?.start === 'string' && !c.app.start.includes('{port}')) problems.push('app.start must contain {port}, where the shard\'s app port goes');
  if (typeof c.app?.readyPath !== 'string' || !c.app.readyPath.startsWith('/')) problems.push('app.readyPath must start with "/"');
  str(c.supabase?.dir, 'supabase.dir');
  if (!Array.isArray(c.supabase?.exclude)) problems.push('supabase.exclude must be an array of service names');
  str(c.playwright?.config, 'playwright.config');
  if (c.playwright?.shardConfig !== null && typeof c.playwright?.shardConfig !== 'string') problems.push('playwright.shardConfig must be a path or null');
  if (c.seed !== null && typeof c.seed !== 'string') problems.push('seed must be a command string or null');
  int(c.ports?.app, 'ports.app', 1024, 65000);
  int(c.ports?.supabase, 'ports.supabase', 1024, 64000);
  int(c.ports?.step, 'ports.step', 10, 100);
  int(c.shards?.max, 'shards.max', 1, 32);
  if (!isObject(c.env) || Object.values(c.env).some((v) => typeof v !== 'string')) problems.push('env must map variable names to strings');
  if (!['reason', 'file'].includes(c.skips)) problems.push('skips must be "reason" or "file"');
  for (const key of ['allowHosts', 'passEnv', 'forbidEnv']) if (!Array.isArray(c.safety?.[key])) problems.push(`safety.${key} must be an array`);
  if (!Number.isFinite(c.temperatureGuard?.maxC) || (c.temperatureGuard.maxC !== 0 && (c.temperatureGuard.maxC < 60 || c.temperatureGuard.maxC > 110))) {
    problems.push('temperatureGuard.maxC must be 0 (off) or between 60 and 110');
  }
  int(c.timeoutMin, 'timeoutMin', 1, 24 * 60);
  // A shard's Supabase block is `step` ports wide; app ports must not fall inside any block.
  if (Number.isInteger(c.ports?.app) && Number.isInteger(c.ports?.supabase) && Number.isInteger(c.ports?.step) && Number.isInteger(c.shards?.max)) {
    const lo = c.ports.supabase + c.ports.step;
    const hi = c.ports.supabase + c.ports.step * (c.shards.max + 1);
    if (c.ports.app + c.shards.max >= lo && c.ports.app + 1 < hi) problems.push('ports.app overlaps the Supabase port range of the shards');
  }
  return problems;
}

/** Finds the config file of a repository, or null. */
export function findConfigFile(root) {
  for (const name of CONFIG_FILES) if (existsSync(path.join(root, name))) return path.join(root, name);
  return null;
}

/**
 * Loads, merges with defaults and validates the config of `root`; paths are resolved against `root`.
 * @param {string} root
 */
export async function loadConfig(root) {
  const file = findConfigFile(root);
  if (!file) throw new ConfigError(`no shardstack config in ${root}: run "npx shardstack init" first`);
  let user;
  try {
    const mod = await import(pathToFileURL(file).href);
    user = mod.default ?? mod;
  } catch (error) {
    const hint = /\.m?ts$/.test(file) && /Unknown file extension|ERR_UNKNOWN_FILE_EXTENSION/.test(String(error)) ? ' (TypeScript configs need Node 22.18 or newer)' : '';
    throw new ConfigError(`could not load ${path.basename(file)}${hint}: ${error.message}`);
  }
  return resolveConfig(root, user, file);
}

/** playwright.config.ts → playwright.shard.config.ts, next to it (testDir resolves against the config's folder). */
export function defaultShardConfig(baseConfig) {
  const dir = path.dirname(baseConfig);
  const ext = /\.([cm]?[jt]s)$/.exec(baseConfig)?.[1] ?? 'ts';
  return path.join(dir, `playwright.shard.config.${ext}`);
}

/** Merges a user config with the defaults, validates it and adds absolute paths. */
export function resolveConfig(root, user, file = null) {
  const config = merge(structuredClone(DEFAULTS), isObject(user) ? user : {});
  const problems = validate(config);
  if (problems.length) throw new ConfigError(`invalid shardstack config${file ? ` (${path.basename(file)})` : ''}:\n${problems.map((p) => `  - ${p}`).join('\n')}`);
  const appDir = path.resolve(root, config.app.dir);
  return {
    ...config,
    file,
    root,
    paths: {
      app: appDir,
      supabase: path.resolve(root, config.supabase.dir),
      playwrightConfig: path.resolve(root, config.playwright.config),
      playwrightShardConfig: path.resolve(root, config.playwright.shardConfig ?? defaultShardConfig(config.playwright.config)),
      out: path.resolve(root, config.outDir),
      builds: path.join(appDir, '.shardstack-build'),
    },
  };
}
