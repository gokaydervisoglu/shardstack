// How a run is laid out: the ports and names of every shard, how many shards the machine can carry,
// and which spec files each shard runs.

import { layoutServicePorts } from './services.mjs';

/** Supabase services and their offset inside a shard's port block. */
export const SUPABASE_PORTS = Object.freeze({ inspector: 0, api: 1, db: 2, shadow: 3, pooler: 4, studio: 5, inbucket: 6, smtp: 7, pop3: 8, analytics: 9 });

/**
 * Ports and project id of each shard.
 * - When `countOrSpecs` is a number `count`, shard k (1-based) owns global `index = k` and host-local
 *   `slotIndex = k` (100% backwards-compatible).
 * - When `countOrSpecs` is an array of `{ index, slotIndex }`, global identity (`projectId`) uses
 *   `index` (`1..99`) while host-local ports (`web`, DB, Supabase, sidecars) use `slotIndex` (`1..32`).
 * @param {number | Array<{ index: number, slotIndex?: number }>} countOrSpecs
 * @param {string} runId
 * @param {{ app: number, database?: number, supabase?: number, step: number, services?: number }} ports
 * @param {{ layoutPorts: (index: number, ports: any) => Record<string, any> } | null} [provider]
 */
export function layoutShards(countOrSpecs, runId, ports, provider = null, services = null) {
  if (!/^[a-z0-9]{8}$/.test(runId)) throw new Error(`invalid run id: ${runId}`);
  const specs = Array.isArray(countOrSpecs)
    ? countOrSpecs.map((spec) => {
      const index = spec?.index;
      const slotIndex = spec?.slotIndex ?? spec?.index;
      if (!Number.isInteger(index) || index < 1 || index > 99) {
        throw new Error(`invalid global shard index: ${index} (expected 1..99)`);
      }
      if (!Number.isInteger(slotIndex) || slotIndex < 1 || slotIndex > 32) {
        throw new Error(`invalid local slotIndex: ${slotIndex} (expected 1..32)`);
      }
      return { index, slotIndex };
    })
    : Array.from({ length: countOrSpecs }, (_, i) => ({ index: i + 1, slotIndex: i + 1 }));

  return specs.map(({ index, slotIndex }) => {
    const extra = provider
      ? provider.layoutPorts(slotIndex, ports)
      : defaultSupabaseLayout(slotIndex, ports);
    const svcPorts = layoutServicePorts(slotIndex, ports, services);
    const withServices = Object.keys(svcPorts).length ? { services: svcPorts } : {};
    return { index, slotIndex, projectId: `ss_${runId}_${index}`, web: ports.app + slotIndex, ...extra, ...withServices };
  });
}

function defaultSupabaseLayout(index, ports) {
  const basePort = ports.database ?? ports.supabase;
  const base = basePort + index * ports.step;
  const supabase = Object.fromEntries(Object.entries(SUPABASE_PORTS).map(([name, offset]) => [name, base + offset]));
  return { supabase, db: { host: '127.0.0.1', port: supabase.db } };
}

/** The project ids this package creates; anything else on the machine is never touched. */
export const OWN_PROJECT_ID = /^ss_[a-z0-9]{8}_\d{1,2}$/;
export const runIdOfProject = (projectId) => projectId.split('_')[1];

/**
 * Computes the automatic shard count along with the individual per-resource ceilings and which
 * factor(s) reduced the plan below `shards.max`.
 */
export function explainAutoShardCount({ cpuThreads, availableGiB, freeGiB, freeWatches = Infinity, freeNetworks = Infinity, networksPerShard = 0 }, shards) {
  const per = shards.perShard;
  const reserve = shards.reserve;
  const limits = {
    max: shards.max,
    cpu: Math.floor(cpuThreads / per.cpuThreads),
    ram: Math.floor((availableGiB - reserve.ramGiB) / per.ramGiB),
    disk: Math.floor((freeGiB - reserve.diskGiB) / per.diskGiB),
    watches: Number.isFinite(freeWatches) ? Math.floor((freeWatches - WATCH_RESERVE) / WATCHES_PER_SHARD) : Infinity,
    networks: (networksPerShard > 0 && Number.isFinite(freeNetworks)) ? Math.floor(freeNetworks / networksPerShard) : Infinity,
  };
  const rawMin = Math.min(...Object.values(limits));
  const rawAvailable = Math.max(0, rawMin);
  const count = Math.max(1, rawMin);
  const limitingFactors = Object.entries(limits)
    .filter(([key, value]) => key !== 'max' && value < shards.max && value === rawMin)
    .map(([key]) => key);
  const insufficientNetworks = Number.isFinite(limits.networks) && limits.networks < 1;
  return { count, rawMin, rawAvailable, limits, limitingFactors, insufficientNetworks };
}

/**
 * The largest shard count the machine carries: bounded by CPU threads, free memory, free disk,
 * free file-watch instances and (when known) available Docker networks; never below one and never
 * above `max`.
 */
export function autoShardCount(probe, shards) {
  return explainAutoShardCount(probe, shards).count;
}

/** inotify instances a shard holds (its app server and Playwright) and those always left to the developer. */
export const WATCHES_PER_SHARD = 3;
export const WATCH_RESERVE = 6;

/** Estimated duration of a test that has no recorded timing yet. */
export const DEFAULT_TEST_MS = 15000;

/**
 * Distributes the tests over `count` shards. Tests of one spec file in one Playwright project stay
 * together (they may share state through beforeAll or serial mode); groups go, longest first, to the
 * shard with the least planned time. Tests without a recorded duration count as the median of the
 * known ones, or DEFAULT_TEST_MS when none is known.
 * @param {Array<{ key: string, project: string, file: string }>} tests
 * @param {Record<string, number>} timings test key → milliseconds
 * @param {number} count
 */
export function planShards(tests, timings, count) {
  const known = tests.map((t) => timings[t.key]).filter((ms) => Number.isFinite(ms) && ms > 0).sort((a, b) => a - b);
  const estimate = known.length ? known[Math.floor(known.length / 2)] : DEFAULT_TEST_MS;
  const groups = new Map();
  for (const t of tests) {
    const id = `${t.project}\u0000${t.file}`;
    if (!groups.has(id)) groups.set(id, { project: t.project, file: t.file, tests: [], ms: 0, untimed: 0 });
    const group = groups.get(id);
    group.tests.push(t.key);
    const ms = timings[t.key];
    if (Number.isFinite(ms) && ms > 0) group.ms += ms;
    else { group.ms += estimate; group.untimed++; }
  }
  const shards = Array.from({ length: count }, (_, i) => ({ index: i + 1, ms: 0, groups: [], tests: [] }));
  const ordered = [...groups.values()].sort((a, b) => b.ms - a.ms || a.project.localeCompare(b.project) || a.file.localeCompare(b.file));
  for (const group of ordered) {
    const target = shards.reduce((best, s) => (s.ms < best.ms ? s : best), shards[0]);
    target.ms += group.ms;
    target.groups.push({ project: group.project, file: group.file });
    target.tests.push(...group.tests);
  }
  return { shards, untimed: [...groups.values()].reduce((n, g) => n + g.untimed, 0), estimateMs: estimate };
}

/**
 * Builds a capacity-aware static distributed shard plan across workers, preserving global shard
 * identity (`index: 1..N`) while assigning each worker contiguous local slots (`slotIndex: 1..K_w`).
 * Trims allocations proportionally (round-robin from the largest workers) when fewer test groups
 * or an explicit global `--shards` limit is smaller than total cluster capacity.
 * @param {Array<{ key: string, project: string, file: string }>} tests
 * @param {Record<string, number>} timings
 * @param {Array<{ workerId: string, shards: number }>} workerAllocations
 * @param {{ requestedShards?: number }} [options]
 */
export function planDistributedShards(tests, timings, workerAllocations, { requestedShards } = {}) {
  const groupCount = new Set(tests.map((t) => `${t.project}\u0000${t.file}`)).size;
  if (groupCount < 1) throw new Error('cannot build distributed plan with zero test groups');
  const active = workerAllocations
    .filter((w) => w && typeof w.workerId === 'string' && Number.isInteger(w.shards) && w.shards > 0)
    .map((w) => ({ workerId: w.workerId, shards: Math.min(32, w.shards) }));
  const clusterCapacity = active.reduce((sum, w) => sum + w.shards, 0);
  if (clusterCapacity < 1) throw new Error('no worker has available shard capacity');
  if (requestedShards !== undefined && requestedShards > Math.min(99, clusterCapacity)) {
    throw new Error(`--shards ${requestedShards} exceeds cluster capacity (${Math.min(99, clusterCapacity)})`);
  }

  const targetTotal = Math.max(1, Math.min(requestedShards ?? clusterCapacity, groupCount, 99));
  let total = active.reduce((sum, w) => sum + w.shards, 0);
  while (total > targetTotal) {
    // Reduce from the worker currently holding the most shards (ties broken from the end).
    let pick = active[0];
    for (const w of active) {
      if (w.shards > pick.shards) pick = w;
    }
    if (pick.shards <= 0) break;
    pick.shards--;
    total--;
  }

  const usedWorkers = active.filter((w) => w.shards > 0);
  const basePlan = planShards(tests, timings, targetTotal);
  const shards = [];
  const byWorker = new Map();
  let cursor = 0;
  for (const w of usedWorkers) {
    const workerShards = [];
    for (let slotIndex = 1; slotIndex <= w.shards; slotIndex++) {
      const assigned = basePlan.shards[cursor++];
      const entry = {
        index: assigned.index,
        slotIndex,
        workerId: w.workerId,
        ms: assigned.ms,
        groups: assigned.groups,
        tests: assigned.tests,
      };
      shards.push(entry);
      workerShards.push(entry);
    }
    byWorker.set(w.workerId, workerShards);
  }
  return {
    totalShards: shards.length,
    clusterCapacity,
    untimed: basePlan.untimed,
    estimateMs: basePlan.estimateMs,
    shards,
    byWorker,
  };
}

/** Spec files of one shard per Playwright project, the form the shard config reads. */
export function filesByProject(shard) {
  const out = {};
  for (const g of shard.groups) (out[g.project] ??= []).push(g.file);
  return out;
}

/** Keeps the tests of the named spec files (`login` or `login.spec.ts` or a path); unknown names are an error. */
export function selectFiles(tests, names) {
  if (!names?.length) return tests;
  const stem = (file) => file.split(/[\\/]/).pop().replace(/\.(spec|test)\.[cm]?[jt]sx?$/, '');
  const matches = (t, name) => t.file === name || t.file.endsWith(`/${name}`) || stem(t.file) === name || stem(t.file) === stem(name);
  const missing = names.filter((name) => !tests.some((t) => matches(t, name)));
  if (missing.length) throw new Error(`--files: no spec file matches ${missing.join(', ')}`);
  return tests.filter((t) => names.some((name) => matches(t, name)));
}
