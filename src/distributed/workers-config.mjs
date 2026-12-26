// Operator-controlled worker inventory loader & validator for distributed runs (`--workers workers.json`, #11).
// Strict pure JSON (never executes repository code), rejects unsafe SSH options, option injection,
// duplicate IDs, non-absolute remote workspaces, and excessive global shard allocations.
import { existsSync, readFileSync } from 'node:fs';
import path from 'node:path';
import { ConfigError } from '../config.mjs';

const WORKER_ID_RE = /^[a-z0-9][a-z0-9_-]{0,31}$/;
const SSH_HOST_RE = /^[a-zA-Z0-9._:@%+-]+$/;
const SSH_USER_RE = /^[a-zA-Z0-9._-]+$/;
const SAFE_EXEC_RE = /^[^\s\0\r\n]+$/;
const POSIX_ABS_RE = /^\/[^\0\r\n]+$/;
const SSH_OPT_KEY_RE = /^[A-Za-z][A-Za-z0-9]*$/;
const ALLOWED_SSH_OPTIONS = new Set([
  'connecttimeout',
  'stricthostkeychecking',
  'identitiesonly',
  'identityfile',
  'serveraliveinterval',
  'serveralivecountmax',
  'connectionattempts',
  'addressfamily',
  'compression',
  'pubkeyauthentication',
  'preferredauthentications',
]);

const isPlainObject = (v) => v !== null && typeof v === 'object' && !Array.isArray(v);

function validateInt(value, label, min, max, problems) {
  if (!Number.isInteger(value) || value < min || value > max) {
    problems.push(`${label} must be an integer between ${min} and ${max}`);
  }
}

function validatePortOverrides(ports, label, problems) {
  if (ports === undefined || ports === null) return null;
  if (!isPlainObject(ports)) {
    problems.push(`${label}.ports must be an object`);
    return null;
  }
  const out = {};
  for (const key of ['app', 'database', 'supabase', 'step', 'services']) {
    if (ports[key] === undefined) continue;
    const min = key === 'step' ? 1 : 1024;
    const max = key === 'step' ? 1000 : 65535;
    validateInt(ports[key], `${label}.ports.${key}`, min, max, problems);
    out[key] = ports[key];
  }
  for (const key of Object.keys(ports)) {
    if (!['app', 'database', 'supabase', 'step', 'services'].includes(key)) {
      problems.push(`${label}.ports.${key} is not supported`);
    }
  }
  if (out.database !== undefined && out.supabase !== undefined) {
    problems.push(`${label}.ports cannot specify both database and supabase`);
  }
  return out;
}

/** Validates an in-memory workers configuration object and returns normalized defaults. */
export function validateWorkersConfig(raw, { source = 'workers.json' } = {}) {
  const problems = [];
  if (!isPlainObject(raw)) {
    throw new ConfigError(`invalid workers config (${source}): root must be a JSON object`);
  }
  if (!Array.isArray(raw.workers) || raw.workers.length < 1 || raw.workers.length > 16) {
    throw new ConfigError(`invalid workers config (${source}): workers must be an array of 1 to 16 entries`);
  }

  const leaseTtlSec = raw.leaseTtlSec ?? 60;
  const heartbeatIntervalSec = raw.heartbeatIntervalSec ?? 10;
  const prepareTimeoutSec = raw.prepareTimeoutSec ?? 60;
  const teardownTimeoutSec = raw.teardownTimeoutSec ?? 45;
  validateInt(leaseTtlSec, 'leaseTtlSec', 15, 600, problems);
  validateInt(heartbeatIntervalSec, 'heartbeatIntervalSec', 2, 120, problems);
  validateInt(prepareTimeoutSec, 'prepareTimeoutSec', 10, 600, problems);
  validateInt(teardownTimeoutSec, 'teardownTimeoutSec', 5, 600, problems);
  if (Number.isInteger(leaseTtlSec) && Number.isInteger(heartbeatIntervalSec) && heartbeatIntervalSec >= leaseTtlSec / 2) {
    problems.push('heartbeatIntervalSec must be less than half of leaseTtlSec');
  }

  const seenIds = new Set();
  let localCount = 0;
  const workers = [];
  let explicitSum = 0;

  for (let i = 0; i < raw.workers.length; i++) {
    const entry = raw.workers[i];
    const label = `workers[${i}]`;
    if (!isPlainObject(entry)) {
      problems.push(`${label} must be an object`);
      continue;
    }
    const id = entry.id;
    if (typeof id !== 'string' || !WORKER_ID_RE.test(id)) {
      problems.push(`${label}.id must match ${WORKER_ID_RE}`);
    } else if (seenIds.has(id)) {
      problems.push(`duplicate worker id "${id}"`);
    } else {
      seenIds.add(id);
    }

    const transport = entry.transport;
    if (transport !== 'local' && transport !== 'ssh') {
      problems.push(`${label}.transport must be "local" or "ssh"`);
      continue;
    }
    if (transport === 'local') {
      localCount++;
      if (localCount > 1) problems.push('at most one "local" worker is allowed');
    }

    const maxShards = entry.maxShards === undefined || entry.maxShards === null ? null : entry.maxShards;
    if (maxShards !== null) {
      validateInt(maxShards, `${label}.maxShards`, 1, 32, problems);
      if (Number.isInteger(maxShards)) explicitSum += maxShards;
    }

    const ports = validatePortOverrides(entry.ports, label, problems);

    if (transport === 'local') {
      workers.push({
        id,
        transport: 'local',
        maxShards,
        ports,
      });
      continue;
    }

    const host = entry.host;
    if (typeof host !== 'string' || !host || host.startsWith('-') || !SSH_HOST_RE.test(host)) {
      problems.push(`${label}.host must be a safe non-empty SSH hostname or alias (no leading "-", whitespace or shell characters)`);
    }
    const workspace = entry.workspace;
    if (typeof workspace !== 'string' || !POSIX_ABS_RE.test(workspace)) {
      problems.push(`${label}.workspace must be an absolute POSIX path`);
    }
    let user = null;
    if (entry.user !== undefined && entry.user !== null) {
      if (typeof entry.user !== 'string' || !entry.user || entry.user.startsWith('-') || !SSH_USER_RE.test(entry.user)) {
        problems.push(`${label}.user must be a safe SSH username`);
      } else {
        user = entry.user;
      }
    }
    let port = null;
    if (entry.port !== undefined && entry.port !== null) {
      validateInt(entry.port, `${label}.port`, 1, 65535, problems);
      port = entry.port;
    }
    const nodePath = entry.nodePath ?? 'node';
    if (typeof nodePath !== 'string' || !nodePath || nodePath.startsWith('-') || !SAFE_EXEC_RE.test(nodePath)) {
      problems.push(`${label}.nodePath must be a safe executable name or path`);
    }
    const shardstackBin = entry.shardstackBin ?? (typeof workspace === 'string' ? path.posix.join(workspace, 'node_modules/shardstack/bin/shardstack.mjs') : '');
    if (typeof shardstackBin !== 'string' || !POSIX_ABS_RE.test(shardstackBin)) {
      problems.push(`${label}.shardstackBin must be an absolute POSIX path`);
    }

    let identityFile = null;
    if (entry.identityFile !== undefined && entry.identityFile !== null) {
      if (typeof entry.identityFile !== 'string' || !POSIX_ABS_RE.test(entry.identityFile)) {
        problems.push(`${label}.identityFile must be an absolute POSIX path`);
      } else {
        identityFile = entry.identityFile;
      }
    }

    const sshOptions = [];
    if (entry.sshOptions !== undefined) {
      if (!Array.isArray(entry.sshOptions)) {
        problems.push(`${label}.sshOptions must be an array of "Key=Value" strings`);
      } else {
        for (const opt of entry.sshOptions) {
          if (typeof opt !== 'string' || opt.startsWith('-') || /[\0\r\n]/.test(opt) || !opt.includes('=')) {
            problems.push(`${label}.sshOptions entry "${opt}" must be formatted as "Key=Value"`);
            continue;
          }
          const eq = opt.indexOf('=');
          const key = opt.slice(0, eq).trim();
          const val = opt.slice(eq + 1);
          if (!SSH_OPT_KEY_RE.test(key) || !val.trim()) {
            problems.push(`${label}.sshOptions entry "${opt}" has an invalid key or empty value`);
            continue;
          }
          if (!ALLOWED_SSH_OPTIONS.has(key.toLowerCase())) {
            problems.push(`${label}.sshOptions option "${key}" is not allowed (allowlist: ${[...ALLOWED_SSH_OPTIONS].join(', ')})`);
            continue;
          }
          sshOptions.push(`${key}=${val}`);
        }
      }
    }

    workers.push({
      id,
      transport: 'ssh',
      host,
      user,
      port,
      identityFile,
      workspace,
      nodePath,
      shardstackBin,
      sshOptions,
      maxShards,
      ports,
    });
  }

  if (explicitSum > 99) {
    problems.push(`total explicit worker maxShards (${explicitSum}) exceeds global limit (99)`);
  }
  if (problems.length) {
    throw new ConfigError(`invalid workers config (${source}):\n${problems.map((p) => `  - ${p}`).join('\n')}`);
  }
  return {
    workers,
    leaseTtlSec,
    heartbeatIntervalSec,
    prepareTimeoutSec,
    teardownTimeoutSec,
  };
}

/** Loads and validates `workers.json` from disk. */
export function loadWorkersConfig(filePath, { baseDir = process.cwd() } = {}) {
  const abs = path.resolve(baseDir, filePath);
  if (!existsSync(abs)) {
    throw new ConfigError(`workers config not found: ${abs}`);
  }
  let parsed;
  try {
    parsed = JSON.parse(readFileSync(abs, 'utf8'));
  } catch (error) {
    throw new ConfigError(`could not parse workers config (${path.basename(abs)}): ${error.message}`);
  }
  return validateWorkersConfig(parsed, { source: abs });
}
