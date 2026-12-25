// The environments shard processes start with, and the multi-layer safety checks that keep every
// shard confined to its own throwaway local database and ports.
// A shard server gets the config's `env` with {placeholders} filled in for that shard; the parent
// process environment is never passed through whole, only the names the config allows.
import { existsSync, readFileSync } from 'node:fs';
import path from 'node:path';
import { layoutServicePorts, servicePlaceholders } from './services.mjs';

/** Names every child process needs to work at all; always passed through. */
export const BASE_PASS = Object.freeze(['PATH', 'Path', 'PATHEXT', 'HOME', 'USERPROFILE', 'TMPDIR', 'TEMP', 'TMP', 'SystemRoot', 'ComSpec', 'LANG', 'LC_ALL', 'TZ', 'TERM',
  'DOCKER_HOST', 'DOCKER_CONTEXT', 'DOCKER_CONFIG', 'XDG_RUNTIME_DIR', 'CI', 'PLAYWRIGHT_BROWSERS_PATH', 'NODE_EXTRA_CA_CERTS',
  'HTTP_PROXY', 'HTTPS_PROXY', 'NO_PROXY', 'http_proxy', 'https_proxy', 'no_proxy', 'APPDATA', 'LOCALAPPDATA', 'ProgramFiles', 'ProgramData', 'npm_config_cache', 'NEXT_TELEMETRY_DISABLED']);

const BASE_PASS_SET = new Set(BASE_PASS);

/** The allow-listed part of `parent`. */
export function passThrough(parent, extra = []) {
  const names = new Set([...BASE_PASS, ...extra]);
  return Object.fromEntries(Object.entries(parent).filter(([name, value]) => names.has(name) && value !== undefined));
}

/** Only the user-requested `safety.passEnv` subset from `parent` (excluding `BASE_PASS` system vars). */
export function userPassEnvValues(parent, passEnv = [], shadowed = {}) {
  const out = {};
  for (const name of passEnv ?? []) {
    if (BASE_PASS_SET.has(name) || name in shadowed) continue;
    if (parent[name] !== undefined) out[name] = String(parent[name]);
  }
  return out;
}

/**
 * Computes stable absolute per-run and per-shard output paths under `outDir` (#34).
 * User artifacts belong in `shardOutputDir` (`.../shard-<n>/artifacts`), separate from ShardStack
 * control files (`report.json`, `status.json`, logs).
 */
export function shardOutputPaths(outDir, runId, shardIndex) {
  const runDir = path.resolve(outDir, 'runs', String(runId));
  const shardDir = path.join(runDir, `shard-${shardIndex}`);
  const shardOutputDir = path.join(shardDir, 'artifacts');
  return { runDir, shardDir, shardOutputDir };
}

/**
 * Values a shard's env templates can use.
 * When `provider` is omitted, defaults to the Supabase placeholder shape for backwards compatibility.
 */
export function placeholders(shard, stack, run, provider = null, config = null) {
  const app = `http://127.0.0.1:${shard.web}`;
  const outRoot = config?.paths?.out ?? run.outDir ?? path.resolve('.shardstack');
  const computed = shardOutputPaths(outRoot, run.runId, shard.index);
  const runDir = run.runDir ?? computed.runDir;
  const shardDir = run.shardDir ?? computed.shardDir;
  const shardOutputDir = run.shardOutputDir ?? computed.shardOutputDir;
  const base = {
    'app.url': app,
    'app.port': String(shard.web),
    port: String(shard.web),
    'shard.index': String(shard.index),
    'shard.total': String(run.total),
    'run.id': run.runId,
    'run.dir': runDir,
    'shard.dir': shardDir,
    'shard.outputDir': shardOutputDir,
  };
  if (provider) {
    return {
      ...base,
      ...provider.placeholders(shard, stack, config),
      ...(config ? servicePlaceholders(shard, config) : {}),
    };
  }
  return {
    ...base,
    'supabase.url': stack.url, 'supabase.dbUrl': stack.dbUrl, 'supabase.anonKey': stack.anonKey,
    'supabase.serviceRoleKey': stack.serviceRoleKey, 'supabase.publishableKey': stack.publishableKey,
    'supabase.secretKey': stack.secretKey, 'supabase.jwtSecret': stack.jwtSecret, 'supabase.mailUrl': stack.mailUrl,
    'db.url': stack.dbUrl,
    'db.host': '127.0.0.1',
    'db.port': String(shard.supabase?.db ?? shard.db?.port ?? ''),
    'db.container': shard.projectId ? `supabase_db_${shard.projectId}` : '',
    'db.network': shard.projectId ? `${shard.projectId}_net` : '',
  };
}

/** Fills {name} placeholders; an unknown name is an error, so a typo never reaches a server as text. */
export function fill(template, values) {
  return template.replace(/\{([a-zA-Z0-9_.-]+)\}/g, (whole, name) => {
    if (!(name in values)) throw new Error(`unknown placeholder ${whole} (known: ${Object.keys(values).map((k) => `{${k}}`).join(', ')})`);
    return values[name];
  });
}

export const fillEnv = (env, values) => Object.fromEntries(Object.entries(env).map(([name, template]) => [name, fill(template, values)]));

/** Redacts URL userinfo (`scheme://user:pass@host`) and optional known secret literals from diagnostic text. */
export function redactSecrets(text, secrets = []) {
  let out = String(text ?? '');
  out = out.replace(/([a-z][a-z0-9+.-]*:\/\/)([^/\s"'`@]+)@/gi, '$1***@');
  for (const secret of secrets) {
    if (secret && secret.length >= 6) out = out.replaceAll(secret, '***');
  }
  return out;
}

const KNOWN_URI_SCHEMES = new Set([
  'http:', 'https:', 'ws:', 'wss:',
  'postgres:', 'postgresql:',
  'mysql:', 'mysql2:', 'mariadb:',
  'mongodb:', 'mongodb+srv:',
  'redis:', 'rediss:',
  'amqp:', 'amqps:',
]);

const DB_URI_SCHEMES = new Set([
  'postgres:', 'postgresql:',
  'mysql:', 'mysql2:', 'mariadb:',
]);

const SOCKET_QUERY_KEYS = new Set(['socket', 'socketpath', 'unix_socket', 'unixsocket']);

const DB_URL_VAR = /^(?:DIRECT_URL|(?:.*_)?(?:DATABASE|DB|MYSQL|MARIADB|PG|POSTGRES|SUPABASE_DB)_?(?:URL|URI))$/i;
const DB_HOST_VAR = /^(?:PGHOST|PGHOSTADDR|(?:.*_)?(?:DB|DATABASE|MYSQL|MARIADB|PG|POSTGRES)_?HOST(?:NAME)?)$/i;
const DB_PORT_VAR = /^(?:PGPORT|MYSQL_TCP_PORT|MARIADB_TCP_PORT|(?:.*_)?(?:DB|DATABASE|MYSQL|MARIADB|PG|POSTGRES)_?(?:TCP_)?PORT)$/i;
const DB_SOCKET_VAR = /^(?:MYSQL_UNIX_PORT|(?:.*_)?(?:DB|DATABASE|MYSQL|MARIADB|PG|POSTGRES)_?(?:SOCKET|SOCKET_PATH|UNIX_PORT|UNIX_SOCKET))$/i;
const DB_SERVICE_VAR = /^(?:PGSERVICE|PGSERVICEFILE|PGPASSFILE|MYSQL_HOME|MYSQL_DEFAULTS_FILE)$/i;
const DB_CONN_VAR = /^(?:DATABASE_URL|DATABASE_URI|DB_URL|DB_URI|DIRECT_URL|POSTGRES_URL|PGHOST|PGHOSTADDR|PGPORT|PGDATABASE|PGUSER|PGPASSWORD|PGURL|PGSERVICE|PGSERVICEFILE|PGPASSFILE|MYSQL_URL|MYSQL_HOST|MYSQL_PORT|MYSQL_TCP_PORT|MYSQL_UNIX_PORT|MYSQL_HOME|MARIADB_URL|MARIADB_HOST|MARIADB_PORT|MARIADB_TCP_PORT|(?:.*_)?SUPABASE_(?:URL|DB_URL|SERVICE_ROLE_KEY)|(?:.*_)?(?:DATABASE|DB|MYSQL|MARIADB|POSTGRES)_?(?:URL|URI|HOST|HOSTNAME|PORT|TCP_PORT|SOCKET|SOCKET_PATH|UNIX_PORT))$/i;

const normalizeHost = (host) => String(host).trim().toLowerCase().replace(/^\[|\]$/g, '');

/**
 * Extracts whitespace/quote/semicolon/paren-delimited candidate URI tokens (supporting `jdbc:` prefix).
 * Intentionally does NOT split on `,` so multi-host failover URIs (`host1:33101,host2:3306`) stay intact.
 */
function extractUriTokens(text) {
  const tokens = [];
  const raw = String(text).split(/[\s"';)]+/);
  for (let part of raw) {
    part = part.replace(/^[('"`]+/, '').replace(/,+$/, '');
    if (!part.includes('://')) continue;
    // Handle inline shell assignment tokens like `DATABASE_URL=mysql://...`
    const eq = part.indexOf('=');
    const schemePos = part.indexOf('://');
    if (eq > 0 && eq < schemePos && /^[A-Za-z_][A-Za-z0-9_]*$/.test(part.slice(0, eq))) {
      part = part.slice(eq + 1).replace(/^['"]+/, '');
    }
    const jdbc = part.toLowerCase().startsWith('jdbc:');
    const normalized = jdbc ? part.slice(5) : part;
    const colon = normalized.indexOf('://');
    if (colon <= 0) continue;
    const scheme = `${normalized.slice(0, colon).toLowerCase()}:`;
    if (KNOWN_URI_SCHEMES.has(scheme)) tokens.push({ raw: part, normalized, scheme });
  }
  return tokens;
}

/** Detects multi-host URI authority (e.g. `mysql://u:p@127.0.0.1:33101,prod.db:3306/db`). */
function authorityOf(uri) {
  const afterScheme = uri.slice(uri.indexOf('://') + 3);
  const end = afterScheme.search(/[/?#]/);
  const auth = end === -1 ? afterScheme : afterScheme.slice(0, end);
  const at = auth.lastIndexOf('@');
  return at === -1 ? auth : auth.slice(at + 1);
}

/** Parses Go/MySQL-style `@tcp(host:port)` and `@unix(path)` network specs. */
function inspectDsnNetworkSpecs(name, text, allowed, dbPorts, containerTargets, problems) {
  for (const m of text.matchAll(/@unix\(([^)]*)\)/gi)) {
    problems.push(`${name} uses a Unix socket (@unix(${m[1] ? '...' : ''})), which bypasses shard port isolation`);
  }
  for (const m of text.matchAll(/@tcp\(([^)]+)\)/gi)) {
    const inside = m[1].trim();
    if (inside.includes(',')) {
      problems.push(`${name} lists multiple @tcp(...) hosts; a shard must connect to one local database`);
      continue;
    }
    const ipv6 = /^\[([^\]]+)\]:(\d+)$/.exec(inside);
    const ipv4 = /^([^:]+):(\d+)$/.exec(inside);
    const match = ipv6 ?? ipv4;
    if (!match) {
      problems.push(`${name} contains an unparseable @tcp(...) target`);
      continue;
    }
    const host = normalizeHost(match[1]);
    const port = Number(match[2]);
    const containerPorts = containerTargets.get(host);
    if (containerPorts) {
      if (!containerPorts.has(port)) {
        problems.push(`${name} targets port ${port} on shard container ${host}, expected ${[...containerPorts].join(', ')}`);
      }
      continue;
    }
    if (!allowed.has(host)) problems.push(`${name} points to ${host}, which is not in safety.allowHosts`);
    if (dbPorts && !dbPorts.has(port)) {
      problems.push(`${name} targets port ${port}, which is not this shard's allocated database port (${[...dbPorts].join(', ')})`);
    }
  }
}

/** Parses semicolon- or space-delimited key=value connection strings (e.g. libpq or ODBC/MySQL DSN). */
function inspectKeyValueDsn(name, text, allowed, dbPorts, containerTargets, problems) {
  if (!/(?:^|[;\s])(?:host|hostaddr|server|addr|socket|unix_socket|socketpath|service)\s*=/i.test(text)) return;
  if (/^[a-z][a-z0-9+.-]*:\/\//i.test(text.trim())) return;
  const hosts = [];
  const ports = [];
  let hasSocket = false;
  let hasService = false;
  for (const m of text.matchAll(/(?:^|[;\s])([A-Za-z_][A-Za-z0-9_]*)\s*=\s*("[^"]*"|'[^']*'|[^;\s]+)/g)) {
    const key = m[1].toLowerCase();
    const val = m[2].replace(/^['"]|['"]$/g, '');
    if (key === 'socket' || key === 'unix_socket' || key === 'socketpath') { if (val) hasSocket = true; }
    else if (key === 'service') { if (val) hasService = true; }
    else if (key === 'host' || key === 'hostaddr' || key === 'server' || key === 'addr') hosts.push(val);
    else if (key === 'port') ports.push(val);
  }
  if (hasSocket) problems.push(`${name} specifies a Unix socket, which bypasses shard port isolation`);
  if (hasService) problems.push(`${name} specifies a database service profile, which cannot be verified as local`);
  const normalizedHosts = [];
  for (const rawHost of hosts) {
    if (!rawHost || rawHost.startsWith('/')) {
      problems.push(`${name} points to a Unix socket host, which bypasses shard port isolation`);
    } else if (rawHost.includes(',')) {
      problems.push(`${name} lists multiple database hosts; a shard must connect to one local database`);
    } else {
      const host = normalizeHost(rawHost);
      normalizedHosts.push(host);
      if (!containerTargets.has(host) && !allowed.has(host)) {
        problems.push(`${name} points to ${host}, which is not in safety.allowHosts`);
      }
    }
  }
  if (normalizedHosts.length && dbPorts) {
    const allContainer = normalizedHosts.every((h) => containerTargets.has(h));
    const expectedPorts = allContainer
      ? new Set(normalizedHosts.flatMap((h) => [...(containerTargets.get(h) ?? [])]))
      : dbPorts;
    if (!ports.length) {
      problems.push(`${name} omits an explicit port and would fall back to the default database port`);
    } else {
      for (const portVal of ports) {
        const port = Number(portVal);
        if (!Number.isInteger(port) || !expectedPorts.has(port)) {
          problems.push(`${name} targets port ${portVal}, which is not this shard's allocated database port (${[...expectedPorts].join(', ')})`);
        }
      }
    }
  }
}

/** Classifies a split DB host/port variable into its client family so cross-family vars never authorize each other. */
function splitVarFamily(name) {
  const up = String(name).toUpperCase();
  if (/^PG(?:HOST|HOSTADDR|PORT)$/.test(up) || /(?:^|_)POSTGRES/.test(up) || /_PG_?(?:HOST|PORT)/.test(up)) return 'pg';
  if (/(?:^|_)MYSQL_?/.test(up)) return 'mysql';
  if (/(?:^|_)MARIADB_?/.test(up)) return 'mariadb';
  return 'generic';
}

/** Structurally inspects one variable value for host, socket and shard-port safety violations. */
function inspectValue(name, rawValue, allowed, shardContext, problems) {
  const value = String(rawValue);
  const trimmed = value.trim();
  const dbPorts = shardContext?.dbPorts ? new Set(shardContext.dbPorts) : null;
  const containerTargets = new Map();
  for (const entry of shardContext?.dbContainers ?? []) {
    if (entry?.host) containerTargets.set(normalizeHost(entry.host), new Set(entry.ports ?? []));
  }

  // 1. Structural URI parsing (handles IPv6, jdbc:, auth, query params, multi-host, ports).
  const tokens = extractUriTokens(value);
  for (const token of tokens) {
    const isDbScheme = DB_URI_SCHEMES.has(token.scheme);
    if (isDbScheme && authorityOf(token.normalized).includes(',')) {
      problems.push(`${name} lists multiple database hosts in a single URL; a shard must connect to one local database`);
      continue;
    }
    let url;
    try {
      url = new URL(token.normalized);
    } catch {
      if (isDbScheme || DB_URL_VAR.test(name)) {
        problems.push(`${name} contains an unparseable database URL and cannot be verified as local`);
      }
      continue;
    }
    const isDb = DB_URI_SCHEMES.has(url.protocol);
    const host = normalizeHost(url.hostname);
    const containerPorts = isDb ? containerTargets.get(host) : null;
    if (!host) {
      if (isDb) problems.push(`${name} has no host (would connect via a local Unix socket)`);
    } else if (!containerPorts && !allowed.has(host)) {
      problems.push(`${name} points to ${host}, which is not in safety.allowHosts`);
    }
    if (isDb) {
      const overrideHosts = [];
      for (const [k, v] of url.searchParams.entries()) {
        const lk = k.toLowerCase();
        if (SOCKET_QUERY_KEYS.has(lk) && v) {
          problems.push(`${name} sets query parameter "${k}", which connects via a Unix socket and bypasses shard port isolation`);
        }
        if ((lk === 'host' || lk === 'hostaddr') && v) {
          if (v.startsWith('/')) {
            problems.push(`${name} sets query parameter "${k}" to a Unix socket path`);
          } else if (v.includes(',')) {
            problems.push(`${name} sets query parameter "${k}" to multiple hosts`);
          } else {
            const qHost = normalizeHost(v);
            overrideHosts.push(qHost);
            if (!containerTargets.has(qHost) && !allowed.has(qHost)) {
              problems.push(`${name} query parameter "${k}" points to ${qHost}, which is not in safety.allowHosts`);
            }
            if (host && qHost !== host && (containerPorts || containerTargets.has(qHost))) {
              problems.push(`${name} query parameter "${k}" (${qHost}) conflicts with URL host (${host})`);
            }
          }
        }
        if (lk === 'service' && v) {
          problems.push(`${name} sets query parameter "service", which cannot be verified as local`);
        }
      }
      // Effective destination ports: if any query host/hostaddr overrides to a non-container host,
      // enforce host shard ports (`dbPorts`) rather than container-internal ports.
      const effectivePorts = overrideHosts.length
        ? (overrideHosts.every((h) => containerTargets.has(h))
          ? new Set(overrideHosts.flatMap((h) => [...(containerTargets.get(h) ?? [])]))
          : dbPorts)
        : (containerPorts ?? dbPorts);
      for (const [k, v] of url.searchParams.entries()) {
        if (k.toLowerCase() === 'port' && v && effectivePorts) {
          const qp = Number(v);
          if (!Number.isInteger(qp) || !effectivePorts.has(qp)) {
            problems.push(`${name} query parameter "port" targets ${v}, which is not this shard's allocated database port (${[...effectivePorts].join(', ')})`);
          }
        }
      }
      if (effectivePorts) {
        if (!url.port) {
          problems.push(`${name} omits an explicit port and would fall back to the default database port; use {db.url} or {db.port}`);
        } else {
          const port = Number(url.port);
          if (!effectivePorts.has(port)) {
            problems.push(`${name} targets port ${port}, which is not this shard's allocated database port (${[...effectivePorts].join(', ')})`);
          }
        }
      }
    }
  }

  // Catch malformed URLs in database URL variables even if the scheme was mangled.
  if (!tokens.length && DB_URL_VAR.test(name) && trimmed.includes('://')) {
    problems.push(`${name} contains an unrecognized or unparseable URL scheme and cannot be verified as local`);
  }

  // 2. Non-URL DSN formats (@tcp, @unix, key=value).
  inspectDsnNetworkSpecs(name, value, allowed, dbPorts, containerTargets, problems);
  inspectKeyValueDsn(name, value, allowed, dbPorts, containerTargets, problems);

  // 3. Split database host / port / socket / service-profile variables (non-URI).
  if (!tokens.length && trimmed) {
    if (DB_SOCKET_VAR.test(name)) {
      problems.push(`${name} sets a Unix socket, which bypasses shard port isolation`);
    } else if (DB_SERVICE_VAR.test(name)) {
      problems.push(`${name} configures an external database profile/defaults file, which cannot be verified as local`);
    } else if (DB_HOST_VAR.test(name)) {
      if (trimmed.startsWith('/')) {
        problems.push(`${name} points to a Unix socket path, which bypasses shard port isolation`);
      } else if (trimmed.includes(',')) {
        problems.push(`${name} lists multiple database hosts`);
      } else {
        const host = normalizeHost(trimmed);
        if (!containerTargets.has(host) && !allowed.has(host)) problems.push(`${name} points to ${host}, which is not in safety.allowHosts`);
      }
    } else if (DB_PORT_VAR.test(name) && dbPorts) {
      const port = Number(trimmed);
      const family = splitVarFamily(name);
      const allowedContainerPorts = shardContext?.containerFamilies?.get(family) ?? null;
      const validContainerPort = Boolean(allowedContainerPorts && allowedContainerPorts.has(port));
      if (!Number.isInteger(port) || (!dbPorts.has(port) && !validContainerPort)) {
        problems.push(`${name} targets port ${trimmed}, which is not this shard's allocated database port (${[...dbPorts].join(', ')})`);
      }
    }
  }
}

/**
 * Problems that would let a shard reach something other than its own throwaway local stack:
 * - forbidden variables set
 * - remote hosts in URIs, DSNs, query params or split *_HOST variables
 * - multi-host database URIs or external service/defaults profile variables
 * - Unix socket overrides (?socket=, DB_SOCKET, PGHOST=/...)
 * - when `shardContext` is provided: database ports that do not match this shard's allocated port(s),
 *   and standalone split DB host variables without a corresponding explicit port variable
 * @param {Record<string, string>} env
 * @param {{ allowHosts: string[], forbidEnv: string[], passEnv?: string[] }} safety
 * @param {{ dbPorts?: number[] } | null} [shardContext]
 */
export function envProblems(env, safety, shardContext = null) {
  const allowed = new Set(safety.allowHosts.map(normalizeHost));
  const containerMap = new Map();
  for (const e of shardContext?.dbContainers ?? []) {
    if (e?.host) containerMap.set(normalizeHost(e.host), new Set(e.ports ?? []));
  }
  const problems = [];
  const hostsByFamily = new Map(); // family -> [{ name, host }]
  const portsByFamily = new Set();

  for (const [name, value] of Object.entries(env)) {
    const trimmed = String(value ?? '').trim();
    if (!trimmed || extractUriTokens(trimmed).length) continue;
    if (DB_HOST_VAR.test(name) && !trimmed.startsWith('/')) {
      const fam = splitVarFamily(name);
      const list = hostsByFamily.get(fam) ?? [];
      list.push({ name, host: normalizeHost(trimmed) });
      hostsByFamily.set(fam, list);
    }
    if (DB_PORT_VAR.test(name)) portsByFamily.add(splitVarFamily(name));
  }

  // Only authorize a container-internal port for a split port var when ALL split host vars in
  // the SAME connection family point to a valid shard DB container.
  const containerFamilies = new Map();
  for (const [fam, entries] of hostsByFamily.entries()) {
    if (entries.length && entries.every((e) => containerMap.has(e.host))) {
      containerFamilies.set(fam, new Set(entries.flatMap((e) => [...(containerMap.get(e.host) ?? [])])));
    }
  }
  const effectiveContext = shardContext ? { ...shardContext, containerFamilies } : null;

  for (const [name, value] of Object.entries(env)) {
    if (safety.forbidEnv.includes(name) && value) problems.push(`${name} is set, but the config forbids it in a shard`);
    inspectValue(name, value, allowed, effectiveContext, problems);
  }

  if (shardContext?.dbPorts) {
    for (const [fam, entries] of hostsByFamily.entries()) {
      if (!portsByFamily.has(fam)) {
        problems.push(`${entries.map((e) => e.name).join(', ')} set without an explicit shard database port variable (e.g. DB_PORT: '{db.port}')`);
      }
    }
  }
  return problems;
}

/**
 * Validates expanded shell command templates (`migrate`, `seed`, `app.build`, `app.start`) for
 * embedded remote or non-shard database URLs / DSNs.
 */
export function commandProblems(commands, safety, shardContext = null) {
  const allowed = new Set(safety.allowHosts.map(normalizeHost));
  const problems = [];
  for (const [name, cmd] of Object.entries(commands)) {
    if (!cmd) continue;
    inspectValue(name, cmd, allowed, shardContext, problems);
  }
  return problems;
}

/**
 * Checks safety.passEnv for database connection variables that could leak a live database from the
 * developer's shell unless shadowed by config.env.
 */
export function passEnvProblems(passEnv, configEnv, safety) {
  const problems = [];
  const shadowed = new Set(Object.keys(configEnv));
  for (const name of passEnv ?? []) {
    if (safety.forbidEnv.includes(name)) {
      problems.push(`${name} is listed in both safety.passEnv and safety.forbidEnv`);
      continue;
    }
    if ((DB_CONN_VAR.test(name) || DB_SERVICE_VAR.test(name)) && !shadowed.has(name)) {
      problems.push(`safety.passEnv forwards database variable ${name} from the parent shell; define it in env with placeholders instead`);
    }
  }
  return problems;
}

const DOTENV_FILES = [
  '.env', '.env.local',
  '.env.development', '.env.development.local',
  '.env.test', '.env.test.local',
  '.env.production', '.env.production.local',
];

/** Parses KEY=VALUE entries of a .env file without expanding secrets into logs. */
export function parseDotEnv(text) {
  const entries = {};
  for (const rawLine of String(text).split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line || line.startsWith('#')) continue;
    const m = /^(?:export\s+)?([A-Za-z_][A-Za-z0-9_]*)\s*=\s*(.*)$/.exec(line);
    if (!m) continue;
    let val = m[2].trim();
    if ((val.startsWith('"') && val.endsWith('"')) || (val.startsWith("'") && val.endsWith("'"))) {
      val = val.slice(1, -1);
    } else {
      const comment = val.indexOf(' #');
      if (comment !== -1) val = val.slice(0, comment).trim();
    }
    entries[m[1]] = val;
  }
  return entries;
}

/**
 * Inspects .env* files in `dirs` for unshadowed database variables that could be loaded by dotenv /
 * Prisma / Next.js at runtime and point a shard at a live or non-shard database.
 * Fails closed if an existing .env* file cannot be read; secret values are never printed.
 */
export function dotEnvProblems(dirs, configEnv, safety, shardContext = null, root = null) {
  const allowed = new Set(safety.allowHosts.map(normalizeHost));
  const shadowed = new Set(Object.keys(configEnv));
  const seenFiles = new Set();
  const problems = [];

  for (const dir of dirs) {
    for (const file of DOTENV_FILES) {
      const full = path.join(dir, file);
      if (seenFiles.has(full) || !existsSync(full)) continue;
      seenFiles.add(full);
      const label = root ? path.relative(root, full) || file : file;
      let parsed;
      try {
        parsed = parseDotEnv(readFileSync(full, 'utf8'));
      } catch (error) {
        problems.push(`${label}: cannot read file to verify database safety (${error.code ?? error.message})`);
        continue;
      }
      for (const [name, value] of Object.entries(parsed)) {
        if (!value || shadowed.has(name)) continue;
        if (safety.forbidEnv.includes(name)) {
          problems.push(`${label} sets forbidden variable ${name} (override or clear it in shardstack env)`);
          continue;
        }
        const looksLikeDbUri = extractUriTokens(value).some((t) => DB_URI_SCHEMES.has(t.scheme));
        if (!DB_CONN_VAR.test(name) && !DB_SERVICE_VAR.test(name) && !looksLikeDbUri) continue;
        const localProblems = [];
        inspectValue(name, value, allowed, shardContext, localProblems);
        for (const p of localProblems) {
          problems.push(`${label}: ${p} (not overridden in shardstack env; runtime dotenv could read it)`);
        }
      }
    }
  }
  return problems;
}

const LOCAL_HOSTS = new Set(['localhost', '127.0.0.1', '::1', '0.0.0.0']);

/**
 * Literal local app or database addresses inside test sources. A shard has its own ports, so such a
 * spec would talk to the developer's own app or database instead.
 * @param {Record<string, string>} files relative path → source
 */
export function hardcodedAddresses(files) {
  const found = [];
  for (const [file, source] of Object.entries(files)) {
    source.split('\n').forEach((line, i) => {
      if (/^\s*(\/\/|\*)/.test(line)) return;
      for (const token of extractUriTokens(line)) {
        try {
          const url = new URL(token.normalized);
          if (LOCAL_HOSTS.has(normalizeHost(url.hostname))) found.push({ file, line: i + 1, literal: redactSecrets(token.raw) });
        } catch { /* ignore non-URL tokens */ }
      }
    });
  }
  return found;
}

/**
 * The environment every child process of a run starts from: the allow-listed parent variables, with
 * local node_modules/.bin folders first on PATH (so `next`, `supabase`, `prisma` and `playwright`
 * are found the way npm scripts find them, including in monorepos).
 */
export function baseEnv(parent, { root, appDir, passEnv, extraBinDirs = [] }) {
  const env = passThrough(parent, passEnv);
  const key = Object.keys(env).find((k) => k.toUpperCase() === 'PATH') ?? 'PATH';
  const bins = [...new Set([
    path.join(appDir, 'node_modules', '.bin'),
    ...extraBinDirs.map((d) => path.join(d, 'node_modules', '.bin')),
    path.join(root, 'node_modules', '.bin'),
  ])];
  env[key] = [...bins, env[key]].filter(Boolean).join(path.delimiter);
  return env;
}

/**
 * Placeholder values for checks made before any stack exists (doctor, listing the suite).
 * Supports both legacy `dryPlaceholders(ports)` and provider-aware `dryPlaceholders(config, provider)`.
 */
export function dryPlaceholders(portsOrConfig, provider = null) {
  if (provider) {
    const config = portsOrConfig;
    const ports = config.ports ?? portsOrConfig;
    const svcPorts = layoutServicePorts(1, ports, config.services);
    const shard = {
      index: 1, projectId: 'ss_dryrun00_1', web: ports.app + 1,
      ...provider.layoutPorts(1, ports),
      ...(Object.keys(svcPorts).length ? { services: svcPorts } : {}),
    };
    const creds = provider.dryCredentials(shard, config);
    return placeholders(shard, creds, { runId: 'dryrun00', total: 1, outDir: config?.paths?.out ?? path.resolve(config?.outDir ?? '.shardstack') }, provider, config);
  }
  const ports = portsOrConfig;
  const basePort = ports.database ?? ports.supabase;
  const shard = { index: 1, web: ports.app + 1, supabase: { db: basePort + ports.step + 2 } };
  const api = basePort + ports.step + 1;
  const stack = {
    url: `http://127.0.0.1:${api}`, dbUrl: `postgresql://postgres:postgres@127.0.0.1:${api + 1}/postgres`,
    anonKey: 'shardstack-dry-run', serviceRoleKey: 'shardstack-dry-run', publishableKey: 'shardstack-dry-run',
    secretKey: 'shardstack-dry-run', jwtSecret: 'shardstack-dry-run', mailUrl: `http://127.0.0.1:${api + 5}`,
  };
  return placeholders(shard, stack, { runId: 'dryrun00', total: 1, outDir: path.resolve('.shardstack') });
}
