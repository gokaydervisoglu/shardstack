// Per-provider Docker bridge network demand modeling, read-only capacity probing with explicit
// confidence reporting (never assuming a universal network count limit), and pre-provisioning
// network reservation with fail-safe rollback of ONLY this run's newly created networks.
import { execFileSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { platform } from './platform.mjs';
import { run } from './proc.mjs';
import { MANAGED_LABEL, networkOf as mysqlNetworkOf, OWNER_LABEL, PROJECT_LABEL, PROVIDER_LABEL, ROOT_LABEL } from './providers/mysql.mjs';
import { INTERNAL_NET_LABEL, internalNetworkOf, needsInternalNetwork } from './services.mjs';
import { ownerId } from './state.mjs';
import { attachStackClaim, claimStack, discardStackClaim, networkOf as supabaseNetworkOf } from './supabase.mjs';

const BINDING_OPTION = 'com.docker.network.bridge.host_binding_ipv4';
export const GATEWAY_MODE_OPTION = 'com.docker.network.bridge.gateway_mode_ipv4';
export const REUSABLE_LABEL = 'dev.shardstack.reusable';
export const SLOT_LABEL = 'dev.shardstack.slot';
const POOL_EXHAUSTION_RE = /address pool|fully subnetted|no available.*subnet|could not find an available.*address|overlapping.*address/i;
const GATEWAY_OPT_UNSUPPORTED_RE = /gateway_mode_ipv4|unknown.*option|invalid.*option|not supported/i;

const tail = (text, n = 5) => String(text ?? '').trim().split('\n').slice(-n).join('\n');

const defaultReadFile = (file) => {
  try { return readFileSync(file, 'utf8'); } catch { return null; }
};

/** Stable per-OS-user, per-port-slot reusable Docker network name (#38). */
export function reusableNetworkName(slotPort, owner = ownerId()) {
  const safeOwner = String(owner).replace(/[^a-z0-9]/gi, '').toLowerCase() || 'user';
  return `shardstack-${safeOwner}-${slotPort}`;
}

/**
 * Resolves the DB bridge network name for `shard` honoring `isolateNetwork` and `network.reuse` (#38).
 */
export function dbNetworkOf(shard, config, { owner = ownerId(), providerName = null } = {}) {
  const provider = providerName ?? config?.database?.provider ?? 'supabase';
  const isolate = config?.database?.isolateNetwork !== false;
  if (!isolate) {
    return provider === 'supabase' ? `supabase_network_${shard.projectId}` : '';
  }
  if (config?.network?.reuse === true) {
    const slotPort = shard.db?.port ?? shard.supabase?.db;
    if (!Number.isInteger(slotPort)) throw new Error(`missing database slot port for shard ${shard.index}`);
    return reusableNetworkName(slotPort, owner);
  }
  return provider === 'supabase' ? supabaseNetworkOf(shard) : mysqlNetworkOf(shard);
}

/** Parses the major version number from a Docker Engine version string (e.g. "29.10.2" -> 29). */
export function parseDockerMajorVersion(version) {
  const m = /^v?(\d+)/.exec(String(version ?? '').trim());
  return m ? Number(m[1]) : null;
}

/** True when Docker Engine supports `gateway_mode_ipv4=isolated` (28+), or when unknown (falls back on error). */
export function supportsIsolatedGateway(version) {
  const major = parseDockerMajorVersion(version);
  return major === null ? true : major >= 28;
}

function parseCidrRange(cidr) {
  const m = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})\/(\d{1,2})$/.exec(String(cidr ?? '').trim());
  if (!m) return null;
  const octets = m.slice(1, 5).map(Number);
  const prefix = Number(m[5]);
  if (octets.some((o) => o > 255) || prefix < 0 || prefix > 32) return null;
  const raw = (((octets[0] << 24) | (octets[1] << 16) | (octets[2] << 8) | octets[3]) >>> 0);
  const mask = prefix === 0 ? 0 : ((0xffffffff << (32 - prefix)) >>> 0);
  const start = (raw & mask) >>> 0;
  const size = prefix === 32 ? 1 : (2 ** (32 - prefix));
  const end = (start + size - 1) >>> 0;
  return { start, end, prefix };
}

function formatIpv4(num) {
  return `${(num >>> 24) & 255}.${(num >>> 16) & 255}.${(num >>> 8) & 255}.${num & 255}`;
}

/**
 * Picks a non-overlapping IPv4 subnet of length `pool.size` (default 24) from `pool.base`,
 * starting at `seedIndex` and avoiding every CIDR in `usedSubnets`.
 */
export function pickSubnetFromPool(pool, usedSubnets = [], seedIndex = 0) {
  const baseRange = parseCidrRange(pool?.base);
  const size = Number(pool?.size ?? 24);
  if (!baseRange || !Number.isInteger(size) || size < baseRange.prefix || size > 30) {
    throw new Error(`invalid network.subnetPool: ${JSON.stringify(pool)}`);
  }
  const diff = size - baseRange.prefix;
  if (diff > 16) throw new Error('network.subnetPool range is too wide (max 65536 subnets)');
  const used = usedSubnets.map(parseCidrRange).filter(Boolean);
  const count = 2 ** diff;
  const step = 2 ** (32 - size);
  const startIdx = ((seedIndex % count) + count) % count;
  for (let offset = 0; offset < count; offset++) {
    const idx = (startIdx + offset) % count;
    const start = (baseRange.start + idx * step) >>> 0;
    const end = (start + step - 1) >>> 0;
    const overlaps = used.some((u) => start <= u.end && u.start <= end);
    if (!overlaps) return `${formatIpv4(start)}/${size}`;
  }
  throw Object.assign(
    new Error(`Docker network subnetPool ${pool.base} (/${size}) has no free non-overlapping subnets`),
    { code: 'NETWORK_POOL_EXHAUSTED' },
  );
}

/**
 * Creates an air-gapped `--internal` bridge network. On Docker 28+ (or unknown engines), passes
 * `gateway_mode_ipv4=isolated` so the bridge adds no host IP address; automatically falls back
 * without that option on older engines (#38).
 */
export async function createInternalNetwork(netName, shard, {
  root,
  env,
  owner = ownerId(),
  subnet = null,
  dockerVersion = null,
  signal = null,
  runCmd = run,
}) {
  const baseArgs = (withIsolatedGateway) => [
    'network', 'create', '--driver', 'bridge', '--internal',
    ...(withIsolatedGateway ? ['--opt', `${GATEWAY_MODE_OPTION}=isolated`] : []),
    ...(subnet ? ['--subnet', subnet] : []),
    '--label', `${MANAGED_LABEL}=true`,
    '--label', `${OWNER_LABEL}=${owner}`,
    '--label', `${PROJECT_LABEL}=${shard.projectId}`,
    '--label', `${INTERNAL_NET_LABEL}=true`,
    '--label', `${ROOT_LABEL}=${root}`,
    netName,
  ];
  const tryIsolated = supportsIsolatedGateway(dockerVersion);
  let res = await runCmd('docker', baseArgs(tryIsolated), { env, timeoutMs: 20000, signal });
  if (res.aborted || signal?.aborted) throw Object.assign(new Error('run stopped'), { code: 'RUN_ABORTED' });
  if (res.code !== 0 && tryIsolated && GATEWAY_OPT_UNSUPPORTED_RE.test(`${res.err} ${res.out}`)) {
    res = await runCmd('docker', baseArgs(false), { env, timeoutMs: 20000, signal });
    if (res.aborted || signal?.aborted) throw Object.assign(new Error('run stopped'), { code: 'RUN_ABORTED' });
  }
  if (res.code !== 0) {
    const msg = tail(res.err || res.out, 5);
    const exhausted = isNetworkPoolExhaustionError(msg);
    throw Object.assign(
      new Error(exhausted
        ? `Docker network address pool exhausted while allocating internal network ${netName} (shard ${shard.index}): ${msg}`
        : `docker network create (${netName}) failed: ${msg}`),
      { code: exhausted ? 'NETWORK_POOL_EXHAUSTED' : 'NETWORK_CREATE_FAILED' },
    );
  }
  return { name: netName, isolatedGateway: tryIsolated };
}

async function listExistingBridgeSubnets(env, runCmd = run) {
  const ls = await runCmd('docker', ['network', 'ls', '--filter', 'driver=bridge', '--format', '{{.ID}}'], { env, timeoutMs: 10000 });
  if (ls.code !== 0) return [];
  const ids = ls.out.split(/\r?\n/).map((l) => l.trim()).filter(Boolean);
  if (!ids.length) return [];
  const insp = await runCmd('docker', ['network', 'inspect', ...ids], { env, timeoutMs: 10000 });
  if (insp.code !== 0) return [];
  try {
    const list = JSON.parse(insp.out);
    const subnets = [];
    for (const net of Array.isArray(list) ? list : []) {
      for (const cfg of net?.IPAM?.Config ?? []) {
        if (typeof cfg?.Subnet === 'string' && cfg.Subnet.includes('/')) subnets.push(cfg.Subnet);
      }
    }
    return subnets;
  } catch {
    return [];
  }
}

/**
 * Ensures an idle, owner-scoped, loopback-bound reusable bridge network exists for `slotPort` (#38).
 * Strictly refuses any occupied network or one whose driver, binding option or ownership labels
 * do not match this OS user and slot.
 */
export async function ensureReusableNetwork(netName, slotPort, {
  env,
  owner = ownerId(),
  subnetPool = null,
  signal = null,
  runCmd = run,
} = {}) {
  const insp = await runCmd('docker', ['network', 'inspect', netName], { env, timeoutMs: 10000, signal });
  if (insp.aborted || signal?.aborted) throw Object.assign(new Error('run stopped'), { code: 'RUN_ABORTED' });

  if (insp.code === 0) {
    let info = null;
    try { info = JSON.parse(insp.out)?.[0]; } catch { info = null; }
    if (!info) {
      throw Object.assign(new Error(`invalid docker network inspect output for ${netName}`), { code: 'NETWORK_CREATE_FAILED' });
    }
    const labels = info.Labels ?? {};
    const opts = info.Options ?? {};
    if (info.Driver !== 'bridge' || info.Internal === true || opts[BINDING_OPTION] !== '127.0.0.1') {
      throw Object.assign(
        new Error(`reusable network ${netName} has incompatible driver or binding (expected bridge, non-internal, ${BINDING_OPTION}=127.0.0.1)`),
        { code: 'NETWORK_OWNERSHIP_MISMATCH' },
      );
    }
    if (labels[MANAGED_LABEL] !== 'true' || labels[REUSABLE_LABEL] !== 'true' || labels[OWNER_LABEL] !== owner || labels[SLOT_LABEL] !== String(slotPort)) {
      throw Object.assign(
        new Error(`reusable network ${netName} is not owned by ${owner} for slot ${slotPort}; refusing reuse`),
        { code: 'NETWORK_OWNERSHIP_MISMATCH' },
      );
    }
    const attached = Object.keys(info.Containers ?? {});
    if (attached.length > 0) {
      throw Object.assign(
        new Error(`reusable network ${netName} is occupied by ${attached.length} container(s); refusing reuse`),
        { code: 'NETWORK_OCCUPIED' },
      );
    }
    const active = await runCmd('docker', ['ps', '-q', '--filter', `network=${netName}`], { env, timeoutMs: 10000, signal });
    if (active.aborted || signal?.aborted) throw Object.assign(new Error('run stopped'), { code: 'RUN_ABORTED' });
    if (active.code === 0 && active.out.trim()) {
      throw Object.assign(
        new Error(`reusable network ${netName} has active container(s); refusing reuse`),
        { code: 'NETWORK_OCCUPIED' },
      );
    }
    return { name: netName, reused: true, created: false };
  }

  let subnet = null;
  if (subnetPool?.base) {
    const used = await listExistingBridgeSubnets(env, runCmd);
    subnet = pickSubnetFromPool(subnetPool, used, slotPort);
  }
  const createArgs = [
    'network', 'create', '--driver', 'bridge',
    '--opt', `${BINDING_OPTION}=127.0.0.1`,
    ...(subnet ? ['--subnet', subnet] : []),
    '--label', `${MANAGED_LABEL}=true`,
    '--label', `${REUSABLE_LABEL}=true`,
    '--label', `${OWNER_LABEL}=${owner}`,
    '--label', `${SLOT_LABEL}=${slotPort}`,
    netName,
  ];
  const res = await runCmd('docker', createArgs, { env, timeoutMs: 20000, signal });
  if (res.aborted || signal?.aborted) throw Object.assign(new Error('run stopped'), { code: 'RUN_ABORTED' });
  if (res.code !== 0) {
    const msg = tail(res.err || res.out, 5);
    const exhausted = isNetworkPoolExhaustionError(msg);
    throw Object.assign(
      new Error(exhausted
        ? `Docker network address pool exhausted while creating reusable network ${netName}: ${msg}`
        : `docker network create (${netName}) failed: ${msg}`),
      { code: exhausted ? 'NETWORK_POOL_EXHAUSTED' : 'NETWORK_CREATE_FAILED' },
    );
  }
  return { name: netName, reused: false, created: true };
}

/** Finds all reusable slot networks owned by `owner` (#38). */
export function findReusableNetworks(owner = ownerId(), { dockerExec = null } = {}) {
  const exec = dockerExec ?? execFileSyncCompat;
  try {
    const out = exec([
      'network', 'ls',
      '--filter', `label=${MANAGED_LABEL}=true`,
      '--filter', `label=${REUSABLE_LABEL}=true`,
      '--filter', `label=${OWNER_LABEL}=${owner}`,
      '--format', `{{.Name}}\t{{.Label "${SLOT_LABEL}"}}`,
    ]);
    return String(out ?? '').split(/\r?\n/).map((l) => l.trim()).filter(Boolean).map((line) => {
      const [name, slot] = line.split('\t');
      return { name, slot: slot ? Number(slot) : null };
    });
  } catch {
    return [];
  }
}

/**
 * Removes idle reusable slot networks owned by `owner`. Active/occupied networks are never removed.
 */
export function removeReusableNetworks(owner = ownerId(), { dockerExec = null } = {}) {
  const exec = dockerExec ?? execFileSyncCompat;
  const found = findReusableNetworks(owner, { dockerExec: exec });
  let removed = 0;
  let skipped = 0;
  const errors = [];
  for (const item of found) {
    try {
      const infoRaw = exec(['network', 'inspect', item.name]);
      const info = JSON.parse(infoRaw)?.[0];
      const labels = info?.Labels ?? {};
      if (labels[MANAGED_LABEL] !== 'true' || labels[REUSABLE_LABEL] !== 'true' || labels[OWNER_LABEL] !== owner) {
        errors.push(`Skipping reusable network ${item.name}: ownership mismatch`);
        skipped++;
        continue;
      }
      const attached = Object.keys(info?.Containers ?? {});
      const running = String(exec(['ps', '-q', '--filter', `network=${item.name}`]) ?? '').trim();
      if (attached.length > 0 || running) {
        errors.push(`Skipping active reusable network ${item.name}: ${attached.length || 1} container(s) attached`);
        skipped++;
        continue;
      }
      exec(['network', 'rm', item.name]);
      removed++;
    } catch (error) {
      const msg = tail(error.stderr ?? error.message, 2);
      if (!/not found|no such/i.test(msg)) errors.push(`docker network rm ${item.name}: ${msg}`);
    }
  }
  return { removed, skipped, total: found.length, errors };
}

const execFileSyncCompat = (args) => execFileSync('docker', args, { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] });

/**
 * Computes Docker bridge network demand per shard for the active provider and configuration.
 * - Isolated MySQL/MariaDB: 1 DB network/shard; isolation off: 0 DB networks/shard.
 * - Supabase: 1 DB network/shard whether `isolateNetwork` is true (`ss_<run>_<k>_net`) or false
 *   (Supabase CLI creates `supabase_network_<project_id>`).
 * - Internal air-gapped network (`network.internal` or internal/both sidecar): +1 network/shard.
 */
export function networksPerShard(config) {
  const provider = config?.database?.provider ?? 'supabase';
  const isolate = config?.database?.isolateNetwork !== false;
  const db = provider === 'supabase' ? 1 : (isolate ? 1 : 0);
  const ownedDb = isolate ? 1 : 0;
  const internal = needsInternalNetwork(config) ? 1 : 0;
  const total = db + internal;
  const ownedTotal = ownedDb + internal;

  const parts = [];
  if (provider === 'supabase') parts.push(isolate ? 'isolated Supabase' : 'Supabase CLI');
  else if (db) parts.push(`isolated ${provider}`);
  if (internal) parts.push('internal');
  const summary = total === 0 ? '0/shard (isolation off)' : `${total}/shard (${parts.join(' + ')})`;
  return { db, ownedDb, internal, total, ownedTotal, summary };
}

/** Total Docker bridge network demand for `count` shards. */
export function networkDemand(config, count) {
  const perShard = networksPerShard(config);
  return {
    count,
    perShard,
    total: count * perShard.total,
    ownedTotal: count * perShard.ownedTotal,
  };
}

/**
 * Computes total allocatable bridge subnets from a Docker `default-address-pools` list
 * (`[{ base: "172.80.0.0/16", size: 24 }]`). Returns null if empty or invalid.
 */
export function parseAddressPoolsCapacity(pools) {
  if (!Array.isArray(pools) || !pools.length) return null;
  let total = 0;
  for (const pool of pools) {
    const base = pool?.base ?? pool?.Base;
    const size = Number(pool?.size ?? pool?.Size);
    if (typeof base !== 'string' || !Number.isInteger(size)) return null;
    const m = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})\/(\d{1,2})$/.exec(base.trim());
    if (!m) return null;
    const octets = m.slice(1, 5).map(Number);
    const prefix = Number(m[5]);
    if (octets.some((o) => o > 255) || prefix < 0 || prefix > 32 || size < prefix || size > 32) return null;
    const diff = size - prefix;
    if (diff > 20) return null; // guard against nonsensical /0 -> /32 overflow
    total += 2 ** diff;
  }
  return total > 0 ? total : null;
}

/**
 * Read-only probe of existing Docker bridge networks and known pool capacity.
 * NEVER creates any Docker network and NEVER assumes a universal network limit.
 */
export async function probeDockerNetworkCapacity({
  env,
  config,
  reservedNetworks = 0,
  runCmd = run,
  readFile = defaultReadFile,
  platformName = platform,
} = {}) {
  const headroom = config?.shards?.reserve?.networks ?? 2;
  const ls = await runCmd('docker', ['network', 'ls', '--filter', 'driver=bridge', '--format', '{{.ID}}\t{{.Name}}'], { env, timeoutMs: 10000 });
  if (ls.code !== 0) {
    return {
      existingBridgeNetworks: null,
      reservedNetworks,
      headroom,
      totalCapacity: null,
      freeBeforeHeadroom: null,
      available: null,
      confidence: 'unknown',
      source: 'docker network ls failed',
      error: tail(ls.err || ls.out, 2) || `exit ${ls.code}`,
    };
  }
  const existingBridgeNetworks = ls.out.split(/\r?\n/).map((l) => l.trim()).filter(Boolean).length;

  let totalCapacity = null;
  let confidence = 'unknown';
  let source = 'daemon address pools not exposed by Docker API';

  if (Number.isInteger(config?.network?.poolCapacity) && config.network.poolCapacity > 0) {
    totalCapacity = config.network.poolCapacity;
    confidence = 'known';
    source = 'config (network.poolCapacity)';
  } else if (config?.network?.subnetPool?.base) {
    const poolCap = parseAddressPoolsCapacity([{ base: config.network.subnetPool.base, size: config.network.subnetPool.size ?? 24 }]);
    if (poolCap !== null) {
      totalCapacity = poolCap;
      confidence = 'known';
      source = 'config (network.subnetPool)';
    }
  }
  if (totalCapacity === null) {
    const infoRes = await runCmd('docker', ['info', '--format', '{{json .}}'], { env, timeoutMs: 10000 });
    let info = null;
    if (infoRes.code === 0) {
      try { info = JSON.parse(infoRes.out); } catch { /* ignore */ }
    }
    const fromInfo = parseAddressPoolsCapacity(info?.DefaultAddressPools);
    if (fromInfo !== null) {
      totalCapacity = fromInfo;
      confidence = 'known';
      source = 'docker info (DefaultAddressPools)';
    } else {
      const rootless = Array.isArray(info?.SecurityOptions) && info.SecurityOptions.some((s) => /rootless/i.test(String(s)));
      const localDefaultSocket = platformName === 'linux' && !env?.DOCKER_HOST && !rootless;
      if (localDefaultSocket) {
        const rawDaemon = readFile('/etc/docker/daemon.json');
        if (rawDaemon) {
          try {
            const parsed = JSON.parse(rawDaemon);
            const fromDaemon = parseAddressPoolsCapacity(parsed?.['default-address-pools']);
            if (fromDaemon !== null) {
              totalCapacity = fromDaemon;
              confidence = 'known';
              source = '/etc/docker/daemon.json';
            }
          } catch { /* unreadable or invalid daemon.json */ }
        }
      }
    }
  }

  const freeBeforeHeadroom = totalCapacity !== null ? Math.max(0, totalCapacity - existingBridgeNetworks - reservedNetworks) : null;
  const available = totalCapacity !== null ? Math.max(0, totalCapacity - existingBridgeNetworks - reservedNetworks - headroom) : null;

  return {
    existingBridgeNetworks,
    reservedNetworks,
    headroom,
    totalCapacity,
    freeBeforeHeadroom,
    available,
    confidence,
    source,
    error: null,
  };
}

/**
 * Evaluates Docker network demand against probed capacity for `doctor` and preflight diagnostics.
 * Explicitly separates demand, known constraints and unknown capacity without creating networks.
 */
export function evaluateDockerNetworkCheck(config, count, capacity) {
  const demand = networkDemand(config, count);
  if (demand.total === 0) {
    return {
      name: 'Docker networks',
      level: 'pass',
      detail: `demand 0 (${count} shard${count === 1 ? '' : 's'}, ${demand.perShard.summary})`,
    };
  }
  const demandText = `demand ${demand.total} (${count} shard${count === 1 ? '' : 's'} × ${demand.perShard.summary})`;
  if (!capacity || capacity.error) {
    return {
      name: 'Docker networks',
      level: 'warn',
      detail: `${demandText}; capacity unknown (${capacity?.error ?? 'Docker not queried'})`,
      fix: 'check Docker engine availability or set network.poolCapacity if known',
    };
  }
  const constraintParts = [`existing bridge networks: ${capacity.existingBridgeNetworks}`];
  if (capacity.reservedNetworks > 0) constraintParts.push(`reserved by active runs: ${capacity.reservedNetworks}`);
  constraintParts.push(`headroom: ${capacity.headroom}`);
  const constraintsText = constraintParts.join(', ');

  if (capacity.confidence === 'known' && capacity.available !== null) {
    if (demand.total > capacity.available) {
      return {
        name: 'Docker networks',
        level: 'fail',
        detail: `${demandText}; known capacity ${capacity.available} available (pool ${capacity.totalCapacity} via ${capacity.source}; ${constraintsText})`,
        fix: 'lower --shards, run "npx shardstack clean", or expand Docker default-address-pools',
      };
    }
    return {
      name: 'Docker networks',
      level: 'pass',
      detail: `${demandText}; known capacity ${capacity.available} available (pool ${capacity.totalCapacity} via ${capacity.source}; ${constraintsText})`,
    };
  }

  return {
    name: 'Docker networks',
    level: 'pass',
    detail: `${demandText}; known constraints: ${constraintsText}; pool capacity: unknown (${capacity.source})`,
  };
}

/** True when a `docker network create` error message indicates IPAM/subnet address pool exhaustion. */
export const isNetworkPoolExhaustionError = (message) => POOL_EXHAUSTION_RE.test(String(message ?? ''));

/**
 * Reserves all ShardStack-owned Docker networks for every shard BEFORE any DB container or build
 * starts. If pool exhaustion or cancellation happens partway through allocation, rolls back ONLY
 * the networks (and Supabase ownership claims) created by this call, preserving concurrent runs.
 */
export async function preallocateShardNetworks(layout, {
  config,
  provider,
  env,
  signal = null,
  runCmd = run,
  owner = ownerId(),
  claimSupabase = claimStack,
  attachClaim = attachStackClaim,
  discardClaim = discardStackClaim,
}) {
  const isolate = config?.database?.isolateNetwork !== false;
  const reuse = Boolean(config?.network?.reuse);
  const subnetPool = config?.network?.subnetPool ?? null;
  const needInternal = needsInternalNetwork(config);
  if (!isolate && !needInternal) {
    return { created: new Set(), reused: new Set(), rollback: async () => [] };
  }

  let dockerVersion = null;
  if (needInternal) {
    try {
      const ver = await runCmd('docker', ['info', '--format', '{{.ServerVersion}}'], { env, timeoutMs: 10000, signal });
      if (ver.code === 0) dockerVersion = ver.out.trim();
    } catch { /* unknown version -> attempt isolated gateway with fallback */ }
  }

  const created = []; // { name, shard, isSupabaseClaim, shouldRemoveNetwork }
  const reused = new Set();
  const claimsToDiscard = [];
  const rollback = async () => {
    const rollbackErrors = [];
    for (const item of [...created].reverse()) {
      if (item.shouldRemoveNetwork) {
        const rm = await runCmd('docker', ['network', 'rm', item.name], { env, timeoutMs: 15000 });
        if (rm.code !== 0 && !/not found|no such/i.test(`${rm.err} ${rm.out}`)) {
          rollbackErrors.push(`network rm ${item.name}: ${tail(rm.err || rm.out, 2)}`);
        }
      }
    }
    for (const shard of [...claimsToDiscard].reverse()) {
      try { discardClaim(shard); }
      catch (err) { rollbackErrors.push(`claim cleanup ${shard.projectId}: ${err.message}`); }
    }
    created.length = 0;
    claimsToDiscard.length = 0;
    return rollbackErrors;
  };

  try {
    for (const shard of layout) {
      if (signal?.aborted) throw Object.assign(new Error('run stopped'), { code: 'RUN_ABORTED' });

      if (isolate) {
        const isSupabase = provider.name === 'supabase';
        const netName = dbNetworkOf(shard, config, { owner, providerName: provider.name });
        let claimed = false;
        if (isSupabase) {
          const claimFile = claimSupabase(shard.projectId);
          attachClaim(shard, claimFile);
          claimsToDiscard.push(shard);
          claimed = true;
        }
        if (reuse) {
          const slotPort = shard.db?.port ?? shard.supabase?.db;
          const res = await ensureReusableNetwork(netName, slotPort, { env, owner, subnetPool, signal, runCmd });
          if (res.reused) reused.add(netName);
          else created.push({ name: netName, shard, isSupabaseClaim: claimed, shouldRemoveNetwork: true });
        } else {
          const args = isSupabase
            ? [
              'network', 'create', '--driver', 'bridge',
              '--opt', `${BINDING_OPTION}=127.0.0.1`,
              '--label', `dev.shardstack.root=${config.root}`,
              '--label', `dev.shardstack.provider=supabase`,
              netName,
            ]
            : [
              'network', 'create', '--driver', 'bridge',
              '--opt', `${BINDING_OPTION}=127.0.0.1`,
              '--label', `${MANAGED_LABEL}=true`,
              '--label', `${OWNER_LABEL}=${owner}`,
              '--label', `${PROJECT_LABEL}=${shard.projectId}`,
              '--label', `${PROVIDER_LABEL}=${provider.name}`,
              '--label', `${ROOT_LABEL}=${config.root}`,
              netName,
            ];
          const res = await runCmd('docker', args, { env, timeoutMs: 20000, signal });
          if (res.aborted || signal?.aborted) {
            throw Object.assign(new Error('run stopped'), { code: 'RUN_ABORTED' });
          }
          if (res.code !== 0) {
            const msg = tail(res.err || res.out, 5);
            const exhausted = isNetworkPoolExhaustionError(msg);
            throw Object.assign(
              new Error(exhausted
                ? `Docker network address pool exhausted while allocating ${netName} (shard ${shard.index}/${layout.length}): ${msg}`
                : `docker network create (${netName}) failed: ${msg}`),
              { code: exhausted ? 'NETWORK_POOL_EXHAUSTED' : 'NETWORK_CREATE_FAILED' },
            );
          }
          created.push({ name: netName, shard, isSupabaseClaim: claimed, shouldRemoveNetwork: true });
        }
      }

      if (needInternal) {
        if (signal?.aborted) throw Object.assign(new Error('run stopped'), { code: 'RUN_ABORTED' });
        const intName = internalNetworkOf(shard);
        await createInternalNetwork(intName, shard, {
          root: config.root,
          env,
          owner,
          dockerVersion,
          signal,
          runCmd,
        });
        created.push({ name: intName, shard, isSupabaseClaim: false, shouldRemoveNetwork: true });
      }
    }
    const allocated = new Set([...created.map((c) => c.name), ...reused]);
    return { created: allocated, newlyCreated: new Set(created.map((c) => c.name)), reused, rollback };
  } catch (error) {
    const rolledBackCount = created.filter((c) => c.shouldRemoveNetwork).length;
    const rollbackErrors = await rollback();
    error.rolledBack = rolledBackCount;
    error.rollbackErrors = rollbackErrors;
    throw error;
  }
}
