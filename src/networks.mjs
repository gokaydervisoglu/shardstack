// Per-provider Docker bridge network demand modeling, read-only capacity probing with explicit
// confidence reporting (never assuming a universal network count limit), and pre-provisioning
// network reservation with fail-safe rollback of ONLY this run's newly created networks.
import { readFileSync } from 'node:fs';
import { platform } from './platform.mjs';
import { run } from './proc.mjs';
import { MANAGED_LABEL, networkOf as mysqlNetworkOf, OWNER_LABEL, PROJECT_LABEL, PROVIDER_LABEL, ROOT_LABEL } from './providers/mysql.mjs';
import { INTERNAL_NET_LABEL, internalNetworkOf, needsInternalNetwork } from './services.mjs';
import { ownerId } from './state.mjs';
import { attachStackClaim, claimStack, discardStackClaim, networkOf as supabaseNetworkOf } from './supabase.mjs';

const BINDING_OPTION = 'com.docker.network.bridge.host_binding_ipv4';
const POOL_EXHAUSTION_RE = /address pool|fully subnetted|no available.*subnet|could not find an available.*address|overlapping.*address/i;

const tail = (text, n = 5) => String(text ?? '').trim().split('\n').slice(-n).join('\n');

const defaultReadFile = (file) => {
  try { return readFileSync(file, 'utf8'); } catch { return null; }
};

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
  } else {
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
  const needInternal = needsInternalNetwork(config);
  if (!isolate && !needInternal) {
    return { created: new Set(), rollback: async () => [] };
  }

  const created = []; // { name, shard, isSupabaseClaim }
  const rollback = async () => {
    const rollbackErrors = [];
    for (const item of [...created].reverse()) {
      const rm = await runCmd('docker', ['network', 'rm', item.name], { env, timeoutMs: 15000 });
      if (rm.code !== 0 && !/not found|no such/i.test(`${rm.err} ${rm.out}`)) {
        rollbackErrors.push(`network rm ${item.name}: ${tail(rm.err || rm.out, 2)}`);
      }
      if (item.isSupabaseClaim) {
        try { discardClaim(item.shard); }
        catch (err) { rollbackErrors.push(`claim cleanup ${item.shard.projectId}: ${err.message}`); }
      }
    }
    created.length = 0;
    return rollbackErrors;
  };

  try {
    for (const shard of layout) {
      if (signal?.aborted) throw Object.assign(new Error('run stopped'), { code: 'RUN_ABORTED' });

      if (isolate) {
        const isSupabase = provider.name === 'supabase';
        const netName = isSupabase ? supabaseNetworkOf(shard) : mysqlNetworkOf(shard);
        let claimed = false;
        if (isSupabase) {
          const claimFile = claimSupabase(shard.projectId);
          attachClaim(shard, claimFile);
          claimed = true;
        }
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
          if (claimed) discardClaim(shard);
          throw Object.assign(new Error('run stopped'), { code: 'RUN_ABORTED' });
        }
        if (res.code !== 0) {
          if (claimed) discardClaim(shard);
          const msg = tail(res.err || res.out, 5);
          const exhausted = isNetworkPoolExhaustionError(msg);
          throw Object.assign(
            new Error(exhausted
              ? `Docker network address pool exhausted while allocating ${netName} (shard ${shard.index}/${layout.length}): ${msg}`
              : `docker network create (${netName}) failed: ${msg}`),
            { code: exhausted ? 'NETWORK_POOL_EXHAUSTED' : 'NETWORK_CREATE_FAILED' },
          );
        }
        created.push({ name: netName, shard, isSupabaseClaim: claimed });
      }

      if (needInternal) {
        if (signal?.aborted) throw Object.assign(new Error('run stopped'), { code: 'RUN_ABORTED' });
        const intName = internalNetworkOf(shard);
        const res = await runCmd('docker', [
          'network', 'create', '--driver', 'bridge', '--internal',
          '--label', `${MANAGED_LABEL}=true`,
          '--label', `${OWNER_LABEL}=${owner}`,
          '--label', `${PROJECT_LABEL}=${shard.projectId}`,
          '--label', `${INTERNAL_NET_LABEL}=true`,
          '--label', `${ROOT_LABEL}=${config.root}`,
          intName,
        ], { env, timeoutMs: 20000, signal });
        if (res.aborted || signal?.aborted) throw Object.assign(new Error('run stopped'), { code: 'RUN_ABORTED' });
        if (res.code !== 0) {
          const msg = tail(res.err || res.out, 5);
          const exhausted = isNetworkPoolExhaustionError(msg);
          throw Object.assign(
            new Error(exhausted
              ? `Docker network address pool exhausted while allocating internal network ${intName} (shard ${shard.index}/${layout.length}): ${msg}`
              : `docker network create (${intName}) failed: ${msg}`),
            { code: exhausted ? 'NETWORK_POOL_EXHAUSTED' : 'NETWORK_CREATE_FAILED' },
          );
        }
        created.push({ name: intName, shard, isSupabaseClaim: false });
      }
    }
    return { created: new Set(created.map((c) => c.name)), rollback };
  } catch (error) {
    const rolledBackCount = created.length;
    const rollbackErrors = await rollback();
    error.rolledBack = rolledBackCount;
    error.rollbackErrors = rollbackErrors;
    throw error;
  }
}
