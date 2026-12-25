// The repository's shardstack config: where the app, database and Playwright live, how to build,
// migrate, seed and start the app, and which environment a shard server gets. Everything the harness
// needs to know about a repository comes from here; nothing about any one application is built in.
import { existsSync, readFileSync } from 'node:fs';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { getProvider, PROVIDER_NAMES } from './providers/index.mjs';
import { DEFAULT_EXCLUDES } from './providers/supabase.mjs';
import { normalizeRunner, validateRunner } from './runners/index.mjs';
import { publishedServiceNames, servicePortRange, validateNetworkAndServices } from './services.mjs';

export const CONFIG_FILES = ['shardstack.config.ts', 'shardstack.config.mts', 'shardstack.config.mjs', 'shardstack.config.js', 'shardstack.config.json'];
export { DEFAULT_EXCLUDES };

export const DEFAULTS = Object.freeze({
  name: null,
  app: { dir: '.', framework: 'next', build: 'next build', start: 'next start --hostname 127.0.0.1 --port {port}', readyPath: '/', readyTimeoutSec: 120 },
  supabase: {
    dir: 'supabase',
    exclude: DEFAULT_EXCLUDES,
    isolateNetwork: true,
    auth: { redirectMode: 'preserve', originMap: {}, adaptEmailTemplates: true },
  },
  network: { internal: false, dbAlias: 'db', poolCapacity: null, reuse: false, subnetPool: null },
  services: {},
  dockerTracking: { allowCleanup: false },
  runner: { type: 'playwright' },
  playwright: { config: 'playwright.config.ts', shardConfig: null },
  preflight: null,
  migrate: null,
  seed: null,
  ports: { app: 3100, supabase: 24000, step: 10, services: 38000, autoReplan: false },
  shards: { max: 8, setupConcurrency: null, perShard: { ramGiB: 1.5, cpuThreads: 2.5, diskGiB: 0.6 }, reserve: { ramGiB: 4, diskGiB: 3, networks: 2 } },
  scheduler: { mode: 'independent', waitTimeoutSec: 600, pollIntervalMs: 500, scope: null },
  env: {},
  safety: { allowHosts: ['127.0.0.1', 'localhost', '::1'], passEnv: [], forbidEnv: [] },
  skips: 'reason',
  strictCleanup: true,
  failFastSetup: true,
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
 * Resolves the active database provider and normalized `database` / `ports` / `shards.perShard`
 * sections without breaking legacy `supabase` / `ports.supabase` configs.
 */
function normalizeProviderConfig(c, rawUser = null) {
  const problems = [];
  const hasUserDb = rawUser && rawUser.database !== undefined;
  const hasUserSupabase = rawUser && rawUser.supabase !== undefined;
  if (hasUserDb && hasUserSupabase) {
    problems.push('specify either database or supabase, not both');
  }
  const hasUserPortDb = rawUser?.ports?.database !== undefined;
  const hasUserPortSb = rawUser?.ports?.supabase !== undefined;
  if (hasUserPortDb && hasUserPortSb) {
    problems.push('specify either ports.database or ports.supabase, not both');
  }

  let providerName = 'supabase';
  if (c.database !== undefined) {
    if (!isObject(c.database)) {
      problems.push('database must be an object with a provider field');
      return { provider: null, database: c.database, ports: c.ports, problems };
    }
    if (typeof c.database.provider !== 'string' || !c.database.provider.trim()) {
      problems.push(`database.provider must be one of: ${PROVIDER_NAMES.join(', ')}`);
      return { provider: null, database: c.database, ports: c.ports, problems };
    }
    providerName = c.database.provider;
  }

  const provider = getProvider(providerName);
  if (!provider) {
    problems.push(`database.provider "${providerName}" is not supported (supported: ${PROVIDER_NAMES.join(', ')})`);
    return { provider: null, database: c.database, ports: c.ports, problems };
  }

  const rawDb = c.database !== undefined ? c.database : (providerName === 'supabase' ? c.supabase : {});
  const database = merge(structuredClone(provider.defaultConfig), isObject(rawDb) ? rawDb : {});
  database.provider = providerName;

  const userPorts = rawUser?.ports ?? {};
  const ports = { ...c.ports };
  if (providerName === 'supabase') {
    const basePort = hasUserPortDb ? userPorts.database : (c.ports?.database ?? c.ports?.supabase ?? provider.defaultPorts.database);
    ports.database = basePort;
    ports.supabase = basePort;
    ports.step = (rawUser && userPorts.step !== undefined) ? userPorts.step : (c.ports?.step ?? provider.defaultPorts.step);
  } else {
    const basePort = hasUserPortDb ? userPorts.database
      : hasUserPortSb ? userPorts.supabase
      : (c.ports?.database ?? provider.defaultPorts.database);
    ports.database = basePort;
    ports.step = (rawUser && userPorts.step !== undefined) ? userPorts.step
      : (!rawUser && c.ports?.step !== undefined && c.ports?.database !== undefined) ? c.ports.step
      : provider.defaultPorts.step;
  }

  return { provider, database, ports, problems };
}

/**
 * Checks a merged config and returns a list of problems (empty when valid).
 * @param {any} c
 * @param {any} [rawUser]
 */
export function validate(c, rawUser = null) {
  const { provider, database, ports, problems } = normalizeProviderConfig(c, rawUser);
  const str = (value, name) => { if (typeof value !== 'string' || !value.trim()) problems.push(`${name} must be a non-empty string`); };
  const int = (value, name, min, max) => { if (!Number.isInteger(value) || value < min || value > max) problems.push(`${name} must be an integer between ${min} and ${max}`); };

  if (c.name !== null && c.name !== undefined) {
    if (typeof c.name !== 'string' || !c.name.trim()) problems.push('name must be a non-empty string or null');
    else if (c.name.trim().length > 120) problems.push('name must be at most 120 characters');
  }
  if (c.dockerTracking !== undefined) {
    if (!isObject(c.dockerTracking)) problems.push('dockerTracking must be an object');
    else if (c.dockerTracking.allowCleanup !== undefined && typeof c.dockerTracking.allowCleanup !== 'boolean') {
      problems.push('dockerTracking.allowCleanup must be a boolean');
    }
  }

  str(c.app?.dir, 'app.dir');
  if (!['next', 'custom'].includes(c.app?.framework)) problems.push(`app.framework must be "next" or "custom"`);
  if (c.app?.build === null) {
    if (c.app?.framework !== 'custom') problems.push('app.build may only be null when app.framework is "custom"');
  } else {
    str(c.app?.build, 'app.build');
  }
  if (c.app?.start === null) {
    if (c.app?.framework !== 'custom') problems.push('app.start may only be null when app.framework is "custom"');
  } else {
    str(c.app?.start, 'app.start');
    if (typeof c.app?.start === 'string' && !c.app.start.includes('{port}')) problems.push('app.start must contain {port}, where the shard\'s app port goes');
    if (c.app?.build === null && typeof c.app?.start === 'string' && c.app.start.includes('{buildDir}')) {
      problems.push('app.start cannot use {buildDir} when app.build is null');
    }
  }
  if (typeof c.app?.readyPath !== 'string' || !c.app.readyPath.startsWith('/')) problems.push('app.readyPath must start with "/"');
  int(c.app?.readyTimeoutSec, 'app.readyTimeoutSec', 1, 3600);

  if (provider) {
    const prefix = c.database !== undefined ? 'database' : 'supabase';
    provider.validateConfig(database, problems, prefix);
  }
  validateNetworkAndServices(c, rawUser, problems);
  validateRunner(c.runner, problems);

  const runnerType = c.runner?.type ?? 'playwright';
  if (runnerType === 'playwright') {
    str(c.playwright?.config, 'playwright.config');
    if (c.playwright?.shardConfig !== null && typeof c.playwright?.shardConfig !== 'string') problems.push('playwright.shardConfig must be a path or null');
  }
  if (c.preflight !== null && c.preflight !== undefined) {
    if (typeof c.preflight === 'string') {
      if (!c.preflight.trim()) problems.push('preflight must be a non-empty command string, an array of command strings, or null');
    } else if (Array.isArray(c.preflight)) {
      if (!c.preflight.length || c.preflight.some((cmd) => typeof cmd !== 'string' || !cmd.trim())) {
        problems.push('preflight array must contain non-empty command strings');
      }
    } else {
      problems.push('preflight must be a non-empty command string, an array of command strings, or null');
    }
  }
  if (c.migrate !== null && (typeof c.migrate !== 'string' || !c.migrate.trim())) problems.push('migrate must be a non-empty command string or null');
  if (c.seed !== null && (typeof c.seed !== 'string' || !c.seed.trim())) problems.push('seed must be a non-empty command string or null');

  int(ports?.app, 'ports.app', 1024, 65000);
  const minStep = provider?.defaultPorts.minStep ?? 10;
  const dbPortName = (rawUser?.ports?.supabase !== undefined && rawUser?.ports?.database === undefined) ? 'ports.supabase' : 'ports.database';
  int(ports?.database, dbPortName, 1024, 64000);
  int(ports?.step, 'ports.step', minStep, 100);
  if (publishedServiceNames(c.services).length || rawUser?.ports?.services !== undefined) {
    int(ports?.services, 'ports.services', 1024, 64000);
  }
  if (typeof ports?.autoReplan !== 'boolean') problems.push('ports.autoReplan must be a boolean');
  int(c.shards?.max, 'shards.max', 1, 32);
  if (c.shards?.setupConcurrency !== null && c.shards?.setupConcurrency !== undefined) {
    int(c.shards.setupConcurrency, 'shards.setupConcurrency', 1, 32);
  }
  if (c.shards?.reserve?.networks !== undefined) {
    int(c.shards.reserve.networks, 'shards.reserve.networks', 0, 64);
  }

  if (!isObject(c.scheduler)) {
    problems.push('scheduler must be an object');
  } else {
    if (!['independent', 'exclusive', 'shared'].includes(c.scheduler.mode)) {
      problems.push('scheduler.mode must be "independent", "exclusive" or "shared"');
    }
    int(c.scheduler.waitTimeoutSec, 'scheduler.waitTimeoutSec', 0, 24 * 3600);
    int(c.scheduler.pollIntervalMs, 'scheduler.pollIntervalMs', 25, 10000);
    if (c.scheduler.scope !== null && (typeof c.scheduler.scope !== 'string' || !/^[a-zA-Z0-9_.-]{1,64}$/.test(c.scheduler.scope))) {
      problems.push('scheduler.scope must be null or 1..64 safe identifier characters ([a-zA-Z0-9_.-])');
    }
  }

  if (!isObject(c.env) || Object.values(c.env).some((v) => typeof v !== 'string')) problems.push('env must map variable names to strings');
  if (typeof c.strictCleanup !== 'boolean') problems.push('strictCleanup must be a boolean');
  if (typeof c.failFastSetup !== 'boolean') problems.push('failFastSetup must be a boolean');
  if (!['reason', 'file'].includes(c.skips)) problems.push('skips must be "reason" or "file"');
  for (const key of ['allowHosts', 'passEnv', 'forbidEnv']) if (!Array.isArray(c.safety?.[key])) problems.push(`safety.${key} must be an array`);
  if (!Number.isFinite(c.temperatureGuard?.maxC) || (c.temperatureGuard.maxC !== 0 && (c.temperatureGuard.maxC < 60 || c.temperatureGuard.maxC > 110))) {
    problems.push('temperatureGuard.maxC must be 0 (off) or between 60 and 110');
  }
  int(c.timeoutMin, 'timeoutMin', 1, 24 * 60);

  if (provider && Number.isInteger(ports?.app) && Number.isInteger(ports?.database) && Number.isInteger(ports?.step) && Number.isInteger(c.shards?.max)) {
    const [lo, hi] = provider.portRange(ports, c.shards.max);
    const hasAppServer = c.app?.start !== null;
    const appLo = ports.app + 1;
    const appHi = ports.app + c.shards.max;
    if (hasAppServer && appHi >= lo && appLo <= hi) {
      problems.push(`ports.app overlaps the ${provider.name} port range of the shards (${lo}..${hi})`);
    }
    if (hi > 65535) problems.push(`${provider.name} port range exceeds 65535 (${lo}..${hi}); lower ports.database, ports.step or shards.max`);
    if (hasAppServer && appHi > 65535) problems.push(`ports.app range exceeds 65535 (${appLo}..${appHi})`);
    const svcRange = servicePortRange(ports, c.services, c.shards.max);
    if (svcRange) {
      const [sLo, sHi] = svcRange;
      if (sHi > 65535) problems.push(`ports.services range exceeds 65535 (${sLo}..${sHi})`);
      if (hasAppServer && sHi >= appLo && sLo <= appHi) problems.push(`ports.services (${sLo}..${sHi}) overlaps ports.app (${appLo}..${appHi})`);
      if (sHi >= lo && sLo <= hi) problems.push(`ports.services (${sLo}..${sHi}) overlaps ${provider.name} port range (${lo}..${hi})`);
    }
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
    if (file.endsWith('.json')) {
      user = JSON.parse(readFileSync(file, 'utf8'));
    } else {
      const mod = await import(pathToFileURL(file).href);
      user = mod.default ?? mod;
    }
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
  const rawUser = isObject(user) ? user : {};
  const config = merge(structuredClone(DEFAULTS), rawUser);
  const problems = validate(config, rawUser);
  if (problems.length) throw new ConfigError(`invalid shardstack config${file ? ` (${path.basename(file)})` : ''}:\n${problems.map((p) => `  - ${p}`).join('\n')}`);

  const { provider, database, ports } = normalizeProviderConfig(config, rawUser);
  const shards = {
    ...config.shards,
    perShard: rawUser.shards?.perShard
      ? merge(structuredClone(provider.defaultPerShard), rawUser.shards.perShard)
      : structuredClone(provider.defaultPerShard),
  };

  const appDir = path.resolve(root, config.app.dir);
  const runner = normalizeRunner(config.runner);
  const pwConfigRel = typeof config.playwright?.config === 'string' ? config.playwright.config : 'playwright.config.ts';
  const playwrightConfig = path.resolve(root, pwConfigRel);
  const providerPaths = provider.resolvePaths(root, database);
  const portPinned = {
    app: rawUser?.ports?.app !== undefined,
    database: rawUser?.ports?.database !== undefined || rawUser?.ports?.supabase !== undefined,
    services: rawUser?.ports?.services !== undefined,
  };

  return {
    ...config,
    database,
    runner,
    supabase: provider.name === 'supabase' ? { dir: database.dir, exclude: database.exclude, isolateNetwork: database.isolateNetwork, auth: database.auth } : config.supabase,
    ports,
    portPinned,
    shards,
    file,
    root,
    paths: {
      app: appDir,
      ...providerPaths,
      runnerDir: runner.dir ? path.resolve(root, runner.dir) : null,
      playwrightConfig,
      playwrightShardConfig: path.resolve(root, config.playwright?.shardConfig ?? defaultShardConfig(pwConfigRel)),
      out: path.resolve(root, config.outDir),
      builds: path.join(appDir, '.shardstack-build'),
    },
  };
}
