// Supabase database provider: wraps the Supabase CLI stack lifecycle behind the unified provider
// contract while preserving every existing Supabase feature and default.
import path from 'node:path';
import { readFileSync } from 'node:fs';
import { fill } from '../env.mjs';
import { layoutServicePorts, servicePlaceholders } from '../services.mjs';
import {
  CONFIG_NAMES,
  createWorkdir,
  extractSupabaseAuthMeta,
  isExactHttpOrigin,
  shardConfigText,
  findStale,
  removeStack,
  removeStale,
  stackCredentials,
  startStack,
  supabaseConfigFile,
  validateTemplatePaths,
} from '../supabase.mjs';
import { dbNetworkOf } from '../networks.mjs';
import { run } from '../proc.mjs';

/** Supabase services an E2E suite rarely needs; excluding them saves memory per shard. */
export const DEFAULT_EXCLUDES = ['studio', 'imgproxy', 'edge-runtime', 'logflare', 'vector', 'realtime'];

/** Supabase services and their offset inside a shard's port block. */
export const SUPABASE_PORTS = Object.freeze({
  inspector: 0, api: 1, db: 2, shadow: 3, pooler: 4, studio: 5, inbucket: 6, smtp: 7, pop3: 8, analytics: 9,
});

/** Oldest Supabase CLI known to take `start --network-id` and `status -o env`. */
export const MIN_SUPABASE_CLI = '2.0.0';

function compareVersions(a, b) {
  const pa = String(a).replace(/^v/, '').split(/[.-]/).map((n) => parseInt(n, 10) || 0);
  const pb = String(b).replace(/^v/, '').split(/[.-]/).map((n) => parseInt(n, 10) || 0);
  for (let i = 0; i < 3; i++) if ((pa[i] ?? 0) !== (pb[i] ?? 0)) return (pa[i] ?? 0) - (pb[i] ?? 0);
  return 0;
}

export function resolveAuthOriginMap(originMap, shard, appUrl, config = null) {
  if (!originMap || typeof originMap !== 'object' || Array.isArray(originMap)) return {};
  const values = {
    'app.url': appUrl,
    ...(config ? servicePlaceholders(shard, config) : {}),
  };
  const out = {};
  for (const [from, rawTo] of Object.entries(originMap)) {
    const resolved = fill(rawTo, values);
    if (!isExactHttpOrigin(resolved)) {
      throw new Error(`supabase.auth.originMap["${from}"] resolved to "${resolved}", which is not a valid http(s)://host[:port] origin`);
    }
    out[from] = resolved;
  }
  return out;
}

export const supabaseProvider = {
  name: 'supabase',
  cleanupKey: 'supabase',
  defaultConfig: Object.freeze({
    provider: 'supabase',
    dir: 'supabase',
    exclude: DEFAULT_EXCLUDES,
    isolateNetwork: true,
    auth: Object.freeze({
      redirectMode: 'preserve',
      originMap: Object.freeze({}),
      adaptEmailTemplates: true,
    }),
  }),
  defaultPorts: Object.freeze({ database: 24000, step: 10, minStep: 10 }),
  defaultPerShard: Object.freeze({ ramGiB: 1.5, cpuThreads: 2.5, diskGiB: 0.6 }),

  validateConfig(db, problems, prefix = 'supabase') {
    if (typeof db?.dir !== 'string' || !db.dir.trim()) problems.push(`${prefix}.dir must be a non-empty string`);
    if (!Array.isArray(db?.exclude)) problems.push(`${prefix}.exclude must be an array of service names`);
    if (typeof db?.isolateNetwork !== 'boolean') problems.push(`${prefix}.isolateNetwork must be a boolean`);
    if (db?.auth !== undefined) {
      if (!db.auth || typeof db.auth !== 'object' || Array.isArray(db.auth)) {
        problems.push(`${prefix}.auth must be an object`);
      } else {
        if (db.auth.redirectMode !== undefined && !['preserve', 'legacy'].includes(db.auth.redirectMode)) {
          problems.push(`${prefix}.auth.redirectMode must be "preserve" or "legacy"`);
        }
        if (db.auth.adaptEmailTemplates !== undefined && typeof db.auth.adaptEmailTemplates !== 'boolean') {
          problems.push(`${prefix}.auth.adaptEmailTemplates must be a boolean`);
        }
        if (db.auth.originMap !== undefined) {
          if (!db.auth.originMap || typeof db.auth.originMap !== 'object' || Array.isArray(db.auth.originMap)) {
            problems.push(`${prefix}.auth.originMap must map origin strings to target origin strings`);
          } else {
            for (const [from, to] of Object.entries(db.auth.originMap)) {
              if (!isExactHttpOrigin(from)) {
                problems.push(`${prefix}.auth.originMap key "${from}" must be an http(s)://host[:port] origin`);
              }
              if (typeof to !== 'string' || !to.trim()) {
                problems.push(`${prefix}.auth.originMap["${from}"] must be a non-empty origin string or placeholder`);
              } else if (!to.includes('{') && !isExactHttpOrigin(to)) {
                problems.push(`${prefix}.auth.originMap["${from}"] must be an http(s)://host[:port] origin or placeholder template`);
              }
            }
          }
        }
      }
    }
  },

  resolvePaths(root, db) {
    return { supabase: path.resolve(root, db.dir) };
  },

  layoutPorts(index, ports) {
    const basePort = ports.database ?? ports.supabase;
    const base = basePort + index * ports.step;
    const supabase = Object.fromEntries(Object.entries(SUPABASE_PORTS).map(([name, offset]) => [name, base + offset]));
    return { supabase, db: { host: '127.0.0.1', port: supabase.db } };
  },

  portRange(ports, maxShards) {
    const basePort = ports.database ?? ports.supabase;
    const lo = basePort + ports.step;
    const hi = basePort + ports.step * (maxShards + 1) - 1;
    return [lo, hi];
  },

  portSummary(shard) {
    return `supabase ${shard.supabase.api}`;
  },

  allowedDbPorts(shard) {
    return [shard.supabase.db, shard.supabase.pooler, shard.supabase.shadow];
  },

  shardDbContainers(shard) {
    return [{ host: `supabase_db_${shard.projectId}`, ports: [5432] }];
  },

  async checkTools(env, cwd) {
    const r = await run('supabase', ['--version'], { env, cwd, timeoutMs: 20000 });
    if (r.code !== 0) {
      return [{ name: 'Supabase CLI', level: 'fail', detail: 'supabase command not found', fix: 'npm install --save-dev supabase (or install the CLI globally)' }];
    }
    const version = r.out.trim().split('\n')[0];
    if (compareVersions(version, MIN_SUPABASE_CLI) < 0) {
      return [{ name: 'Supabase CLI', level: 'fail', detail: `${version} is older than ${MIN_SUPABASE_CLI}`, fix: 'update the Supabase CLI' }];
    }
    return [{ name: 'Supabase CLI', level: 'pass', detail: version }];
  },

  checkFiles(config) {
    const rel = (p) => path.relative(config.root, p) || '.';
    try {
      const file = supabaseConfigFile(config.paths.supabase);
      if (file) {
        const text = readFileSync(file, 'utf8');
        const appUrl = `http://127.0.0.1:${config.ports.app + 1}`;
        const svcPorts = layoutServicePorts(1, config.ports, config.services);
        const shard = {
          projectId: 'ss_dryrun00_1',
          ...this.layoutPorts(1, config.ports),
          ...(Object.keys(svcPorts).length ? { services: svcPorts } : {}),
        };
        const auth = config.database?.auth ?? {};
        const originMap = resolveAuthOriginMap(auth.originMap, shard, appUrl, config);
        shardConfigText(file, text, shard, appUrl, {
          redirectMode: auth.redirectMode ?? 'preserve',
          originMap,
          adaptEmailTemplates: auth.adaptEmailTemplates !== false,
        });
        if (auth.adaptEmailTemplates !== false) {
          const meta = extractSupabaseAuthMeta(file, text);
          if (meta.templates.length) validateTemplatePaths(config.paths.supabase, config.root, meta.templates);
        }
      }
      return [file
        ? { name: 'Supabase project', level: 'pass', detail: rel(file) }
        : { name: 'Supabase project', level: 'fail', detail: `no ${CONFIG_NAMES.slice(0, 2).join(' or ')} in ${rel(config.paths.supabase)}`, fix: 'set supabase.dir (or database.dir) in the shardstack config, or run "supabase init"' }];
    } catch (error) {
      return [{ name: 'Supabase project', level: 'fail', detail: error.message }];
    }
  },

  dryCredentials(shard, config = null) {
    return {
      url: `http://127.0.0.1:${shard.supabase.api}`,
      dbUrl: `postgresql://postgres:postgres@127.0.0.1:${shard.supabase.db}/postgres`,
      anonKey: 'shardstack-dry-run',
      serviceRoleKey: 'shardstack-dry-run',
      publishableKey: 'shardstack-dry-run',
      secretKey: 'shardstack-dry-run',
      jwtSecret: 'shardstack-dry-run',
      mailUrl: `http://127.0.0.1:${shard.supabase.inbucket}`,
      container: `supabase_db_${shard.projectId}`,
      network: dbNetworkOf(shard, config, { providerName: 'supabase' }),
    };
  },

  placeholders(shard, creds, config = null) {
    const parsed = safeParseUrl(creds.dbUrl);
    return {
      'supabase.url': creds.url,
      'supabase.dbUrl': creds.dbUrl,
      'supabase.anonKey': creds.anonKey,
      'supabase.serviceRoleKey': creds.serviceRoleKey,
      'supabase.publishableKey': creds.publishableKey,
      'supabase.secretKey': creds.secretKey,
      'supabase.jwtSecret': creds.jwtSecret,
      'supabase.mailUrl': creds.mailUrl,
      'db.url': creds.dbUrl,
      'db.host': parsed?.hostname || '127.0.0.1',
      'db.port': parsed?.port || String(shard.supabase.db),
      'db.name': parsed?.pathname?.replace(/^\//, '') || 'postgres',
      'db.user': parsed?.username ? decodeURIComponent(parsed.username) : 'postgres',
      'db.password': parsed?.password ? decodeURIComponent(parsed.password) : 'postgres',
      'db.container': creds.container ?? `supabase_db_${shard.projectId}`,
      'db.network': creds.network ?? dbNetworkOf(shard, config, { providerName: 'supabase' }),
    };
  },

  envHint: 'shard values must point to this machine; use {supabase.url}, {supabase.dbUrl} and {app.url}',

  prepare(shard, { config, workdir, appUrl }) {
    const auth = config.database?.auth ?? {};
    const originMap = resolveAuthOriginMap(auth.originMap, shard, appUrl, config);
    createWorkdir(shard, {
      supabaseDir: config.paths.supabase,
      workdir,
      appUrl,
      root: config.root,
      auth: {
        redirectMode: auth.redirectMode ?? 'preserve',
        originMap,
        adaptEmailTemplates: auth.adaptEmailTemplates !== false,
      },
    });
  },

  async start(shard, { config, workdir, env, signal = null, isAborted = null, preallocatedNetworks = null }) {
    await startStack(shard, {
      root: config.root,
      workdir,
      exclude: config.database.exclude,
      isolateNetwork: config.database.isolateNetwork,
      env,
      signal,
      isAborted,
      preallocatedNetworks,
      networkName: dbNetworkOf(shard, config, { providerName: 'supabase' }),
      reuseNetwork: Boolean(config.network?.reuse),
      subnetPool: config.network?.subnetPool ?? null,
    });
  },

  async credentials(shard, { workdir, env, signal = null, isAborted = null }) {
    return stackCredentials(shard, { workdir, env, signal, isAborted });
  },

  async remove(shard, { workdir, env, reuseNetwork = false }) {
    await removeStack(shard, { workdir, env, reuseNetwork });
  },

  findStale(liveRunIds) {
    if (!liveRunIds) return { containers: [], volumes: [], networks: [], errors: [] };
    return findStale(liveRunIds);
  },
  removeStale,
};

function safeParseUrl(value) {
  try { return new URL(value); } catch { return null; }
}
