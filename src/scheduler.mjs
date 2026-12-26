// Host-level concurrent project scheduler (#21).
// Coordinates multiple ShardStack repositories sharing one host, OS account, temporary directory
// and Docker engine without requiring distributed execution. Supports:
//   - "independent" (default): zero host-wide blocking; each run manages its own resources.
//   - "exclusive": admits one coordinated run at a time in FIFO order with bounded waiting.
//   - "shared": admits concurrent runs atomically within host CPU, RAM, Docker network and port
//     budgets, replanning automatic (unpinned) ports around active reservations in FIFO order.
import { createHash, randomBytes } from 'node:crypto';
import { mkdirSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { networksPerShard } from './networks.mjs';
import { WATCH_RESERVE, WATCHES_PER_SHARD } from './plan.mjs';
import { abortableSleep, checkPortFree, isProcessAlive, processStartTime } from './platform.mjs';
import { detectRangeOverlaps, effectivePortPlan, probeActivePorts, resolvePortPlan } from './ports.mjs';
import { run } from './proc.mjs';
import { acquireDirLock, canonicalPath, LockedError, ownerId, readJson, registryDir, writeJson } from './state.mjs';

export class SchedulerTimeoutError extends Error {}
export class PortConflictError extends Error {
  constructor(message, conflicts = []) {
    super(message);
    this.code = 'PORT_CONFLICT';
    this.conflicts = conflicts;
  }
}

const SYNC_WAIT_BUF = new Int32Array(new SharedArrayBuffer(4));
const sleepSync = (ms) => { if (ms > 0) Atomics.wait(SYNC_WAIT_BUF, 0, 0, ms); };
const round2 = (n) => Math.round(n * 100) / 100;

/**
 * Resolves the host coordination scope directory.
 * Coordination boundary: OS user (`ownerId`), canonical temporary directory (`os.tmpdir()`),
 * and Docker engine identity (or explicit `scheduler.scope` under the same OS user & tmpdir).
 */
export async function resolveSchedulerScope({ config, env = process.env, baseDir = null, dockerEngineId = undefined, runCmd = run } = {}) {
  const owner = ownerId();
  const rootDir = baseDir ?? registryDir();
  const tmpCanon = canonicalPath(os.tmpdir());
  let dockerId = dockerEngineId;
  if (dockerId === undefined) {
    const info = await runCmd('docker', ['info', '--format', '{{.ID}}'], { env, timeoutMs: 5000 });
    const id = info.code === 0 ? info.out.trim().split('\n')[0] : '';
    dockerId = (id && id !== '<no value>') ? `engine:${id}` : `endpoint:${env?.DOCKER_HOST || env?.DOCKER_CONTEXT || 'default'}`;
  }
  const explicit = config?.scheduler?.scope ?? null;
  const rawKey = explicit ? `explicit:${owner}:${explicit}` : `host:${owner}:${tmpCanon}:${dockerId}`;
  const scopeId = createHash('sha256').update(rawKey).digest('hex').slice(0, 16);
  const scopeDir = path.join(rootDir, 'scheduler', scopeId);
  return { scopeId, scopeDir, owner, tmpDir: tmpCanon, dockerId, explicitScope: explicit };
}

function emptyState() {
  return { schemaVersion: 1, nextSeq: 1, active: [], queue: [] };
}

function normalizeState(raw) {
  if (!raw || typeof raw !== 'object') return emptyState();
  return {
    schemaVersion: 1,
    nextSeq: Number.isInteger(raw.nextSeq) && raw.nextSeq >= 1 ? raw.nextSeq : 1,
    active: Array.isArray(raw.active) ? raw.active : [],
    queue: Array.isArray(raw.queue) ? raw.queue : [],
  };
}

function pruneDead(state, probe = {}) {
  const aliveEntry = (entry) => entry && Number.isInteger(entry.pid) && isProcessAlive(entry.pid, entry.processStart ?? null, probe);
  state.active = state.active.filter(aliveEntry);
  state.queue = state.queue.filter(aliveEntry);
}

/**
 * Runs `fn(state)` atomically under the scope's short-lived mutex lock, pruning dead entries
 * before invoking `fn` and persisting `state.json` atomically before releasing the mutex.
 */
export function withSchedulerState(scopeDir, fn, { probe = {}, maxWaitMs = 5000, partialGraceMs = 100 } = {}) {
  mkdirSync(scopeDir, { recursive: true, mode: 0o700 });
  const mutexDir = path.join(scopeDir, 'mutex.lock.d');
  const stateFile = path.join(scopeDir, 'state.json');
  const deadline = Date.now() + maxWaitMs;
  let release = null;

  while (!release) {
    try {
      release = acquireDirLock(mutexDir, { scope: 'scheduler-mutex' }, {
        label: 'scheduler',
        dirMode: 0o700,
        partialGraceMs,
        probe,
      });
    } catch (error) {
      if (!(error instanceof LockedError) || Date.now() >= deadline) throw error;
      sleepSync(15);
    }
  }

  try {
    const state = normalizeState(readJson(stateFile, null));
    pruneDead(state, probe);
    const result = fn(state);
    writeJson(stateFile, state, { dirMode: 0o700 });
    return result;
  } finally {
    release();
  }
}

/** Read-only snapshot of live active reservations & queue in `scopeDir` (never mutates or locks). */
export function inspectSchedulerState(scopeDir, { probe = {} } = {}) {
  const state = normalizeState(readJson(path.join(scopeDir, 'state.json'), null));
  pruneDead(state, probe);
  return state;
}

/**
 * Synchronous port plan resolution used inside the scheduler critical section against reserved
 * ShardStack ports and pre-probed external occupied host ports so two concurrent runs can never
 * reserve overlapping ports.
 */
function pickPortsSync({ count, shardSpecs = null, runId, config, provider, allowReplan, blockedPorts, rangeProbe = {} }) {
  const planTarget = Array.isArray(shardSpecs) && shardSpecs.length ? shardSpecs : count;
  const maxSlot = Array.isArray(shardSpecs) && shardSpecs.length
    ? Math.max(...shardSpecs.map((s) => s.slotIndex ?? s.index))
    : count;
  let effectivePorts = { ...config.ports };
  const initialPlan = effectivePortPlan(planTarget, runId, config, provider, effectivePorts);
  const overlaps = detectRangeOverlaps(initialPlan.entries, rangeProbe);
  const blocked = (entries) => entries.filter((e) => blockedPorts.has(e.port));
  const initialConflicts = blocked(initialPlan.entries);

  if (!initialConflicts.length) {
    return { ok: true, layout: initialPlan.layout, entries: initialPlan.entries, effectivePorts, conflicts: [], replanned: [], overlaps };
  }
  const hasPinned = initialConflicts.some((c) => c.pinned);
  if (!allowReplan || hasPinned) {
    return { ok: false, layout: initialPlan.layout, entries: initialPlan.entries, effectivePorts, conflicts: initialConflicts, replanned: [], overlaps };
  }

  // Replan only conflicting unpinned groups deterministically, preferring non-ephemeral ranges.
  const groups = [...new Set(initialConflicts.map((c) => c.group))];
  const replanned = [];
  const allGroups = ['app', 'database', 'services'];
  const inRanges = (lo, hi) => {
    if (overlaps.ephemeralRange && hi >= overlaps.ephemeralRange[0] && lo <= overlaps.ephemeralRange[1]) return true;
    return overlaps.reservedRanges.some(([rLo, rHi]) => hi >= rLo && lo <= rHi);
  };
  const groupRange = (group, ports) => {
    if (group === 'app') return config.app?.start === null ? null : [ports.app + 1, ports.app + count];
    if (group === 'database') return provider.portRange(ports, count);
    if (group === 'services') {
      const names = Object.entries(config.services ?? {}).filter(([, s]) => Number.isInteger(s?.port) && s.port > 0);
      return names.length ? [(ports.services ?? 38000) + 1, (ports.services ?? 38000) + count * names.length] : null;
    }
    return null;
  };
  const setBase = (group, ports, base) => {
    const next = { ...ports };
    if (group === 'app') next.app = base;
    else if (group === 'database') { next.database = base; if (provider.name === 'supabase') next.supabase = base; }
    else next.services = base;
    return next;
  };

  for (const group of groups) {
    const oldBase = group === 'app' ? effectivePorts.app : group === 'database' ? effectivePorts.database : effectivePorts.services;
    const stride = group === 'app' ? Math.max(10, maxSlot)
      : group === 'database' ? Math.max(effectivePorts.step * maxSlot, effectivePorts.step)
      : Math.max(10, Object.keys(config.services ?? {}).length * maxSlot);
    const preferred = [];
    const fallback = [];
    const seen = new Set([oldBase]);
    const consider = (base) => {
      if (!Number.isInteger(base) || base < 1024 || base > 64000 || seen.has(base)) return;
      const cand = setBase(group, effectivePorts, base);
      const b = groupRange(group, cand);
      if (!b || b[0] < 1024 || b[1] > 65535) return;
      seen.add(base);
      if (!inRanges(b[0], b[1])) preferred.push(base);
      else fallback.push(base);
    };
    for (let i = 1; i <= 40; i++) consider(oldBase + i * stride);
    const anchor = group === 'app' ? 4100 : group === 'database' ? 14000 : 18000;
    for (let base = anchor; base <= 31500; base += stride) consider(base);
    for (let base = 10000; base <= 31500; base += stride) consider(base);
    for (let base = 4000; base < 10000; base += stride) consider(base);
    for (let base = 61000; base <= 64000; base += stride) consider(base);

    let chosen = null;
    for (const base of [...preferred, ...fallback]) {
      const nextPorts = setBase(group, effectivePorts, base);
      const nextBounds = groupRange(group, nextPorts);
      const siblingOverlap = allGroups.filter((g) => g !== group).some((other) => {
        const ob = groupRange(other, nextPorts);
        return nextBounds && ob && nextBounds[1] >= ob[0] && nextBounds[0] <= ob[1];
      });
      if (siblingOverlap) continue;
      const candPlan = effectivePortPlan(planTarget, runId, config, provider, nextPorts);
      const groupEntries = candPlan.entries.filter((e) => e.group === group);
      if (!blocked(groupEntries).length) {
        chosen = { base, nextPorts };
        break;
      }
    }
    if (!chosen) {
      return { ok: false, layout: initialPlan.layout, entries: initialPlan.entries, effectivePorts: { ...config.ports }, conflicts: initialConflicts, replanned: [], overlaps };
    }
    effectivePorts = chosen.nextPorts;
    replanned.push({ group, from: oldBase, to: chosen.base });
  }

  const finalPlan = effectivePortPlan(planTarget, runId, config, provider, effectivePorts);
  const finalOverlaps = detectRangeOverlaps(finalPlan.entries, rangeProbe);
  return { ok: true, layout: finalPlan.layout, entries: finalPlan.entries, effectivePorts, conflicts: [], replanned, overlaps: finalOverlaps };
}

/**
 * Admits a run into the host scheduler (`independent`, `exclusive`, or `shared`) and resolves its
 * active port plan atomically against active reservations and live host listeners.
 *
 * Returns `{ count, layout, entries, effectivePorts, replanned, overlaps, allocation, scope, release }`.
 */
export async function admitRun({
  runId,
  root,
  config,
  provider,
  requestedShards = undefined,
  shardSpecs = null,
  groups,
  hostProbe,
  env = process.env,
  signal = null,
  onWaiting = null,
  scope = null,
  baseDir = null,
  dockerEngineId = undefined,
  checkFree = checkPortFree,
  rangeProbe = {},
  probe = {},
}) {
  const mode = config.scheduler?.mode ?? 'independent';
  const perShard = config.shards.perShard;
  const perShardNets = networksPerShard(config).total;
  const fixedSpecs = Array.isArray(shardSpecs) && shardSpecs.length ? shardSpecs : null;
  const maxAllowed = fixedSpecs ? fixedSpecs.length : Math.max(1, Math.min(groups, config.shards.max));

  if (mode === 'independent') {
    const count = fixedSpecs ? fixedSpecs.length : Math.max(1, Math.min(requestedShards ?? hostProbe.capacity ?? maxAllowed, maxAllowed));
    const allowReplan = Boolean(config.ports?.autoReplan);
    const resolved = await resolvePortPlan({ count, shardSpecs: fixedSpecs, runId, config, provider, allowReplan, checkFree, rangeProbe });
    if (!resolved.ok) {
      const sample = resolved.conflicts.slice(0, 5).map((c) => `shard ${c.shard} ${c.name}:${c.port} (${c.reason})`).join('; ');
      throw new PortConflictError(`active port conflict before setup: ${sample}`, resolved.conflicts);
    }
    const allocation = {
      mode: 'independent',
      shards: count,
      cpuThreads: round2(count * perShard.cpuThreads),
      ramGiB: round2(count * perShard.ramGiB),
      networks: count * perShardNets,
      ports: resolved.entries.map((e) => e.port),
    };
    return {
      count,
      layout: resolved.layout,
      entries: resolved.entries,
      effectivePorts: resolved.effectivePorts,
      replanned: resolved.replanned,
      overlaps: resolved.overlaps,
      allocation,
      scope: null,
      release: () => {},
    };
  }

  const resolvedScope = scope ?? await resolveSchedulerScope({ config, env, baseDir, dockerEngineId });
  const token = randomBytes(16).toString('hex');
  const startId = probe.processStartTime ? probe.processStartTime(process.pid) : processStartTime(process.pid);
  const waitTimeoutSec = config.scheduler?.waitTimeoutSec ?? 600;
  const pollIntervalMs = config.scheduler?.pollIntervalMs ?? 500;
  const deadline = Date.now() + waitTimeoutSec * 1000;
  const allowReplan = Boolean(config.ports?.autoReplan || mode === 'shared');

  const releaseSelf = () => {
    try {
      withSchedulerState(resolvedScope.scopeDir, (state) => {
        state.active = state.active.filter((a) => !(a.runId === runId && a.token === token));
        state.queue = state.queue.filter((q) => !(q.runId === runId && q.token === token));
      }, { probe });
    } catch { /* best-effort cleanup on exit */ }
  };

  let released = false;
  const release = () => {
    if (released) return;
    released = true;
    releaseSelf();
  };

  // Enqueue in FIFO order immediately.
  const mySeq = withSchedulerState(resolvedScope.scopeDir, (state) => {
    const seq = state.nextSeq++;
    state.queue.push({
      seq,
      runId,
      token,
      pid: process.pid,
      processStart: startId,
      root,
      mode,
      enqueuedAt: new Date().toISOString(),
    });
    return seq;
  }, { probe });

  const externalOccupied = new Set();
  let lastWaitKey = null;

  try {
    while (true) {
      if (signal?.aborted) throw Object.assign(new Error('run stopped'), { code: 'RUN_ABORTED' });

      const attempt = withSchedulerState(resolvedScope.scopeDir, (state) => {
        state.queue.sort((a, b) => a.seq - b.seq);
        const queueIndex = state.queue.findIndex((q) => q.runId === runId && q.token === token);
        const queuePosition = queueIndex === -1 ? 1 : queueIndex + 1;
        const head = state.queue[0];
        const activeIds = state.active.map((a) => a.runId);

        if (head && !(head.runId === runId && head.token === token)) {
          return {
            admitted: false,
            wait: {
              mode,
              state: 'waiting',
              queuePosition,
              heldBy: activeIds,
              reason: `waiting in FIFO queue (#${queuePosition} of ${state.queue.length}; ahead: ${head.runId}${activeIds.length ? `, active: ${activeIds.join(', ')}` : ''})`,
              allocation: null,
            },
          };
        }

        if (mode === 'exclusive') {
          if (state.active.length > 0) {
            return {
              admitted: false,
              wait: {
                mode,
                state: 'waiting',
                queuePosition,
                heldBy: activeIds,
                reason: `waiting for exclusive host access (active: ${activeIds.join(', ')})`,
                allocation: null,
              },
            };
          }
          const count = fixedSpecs ? fixedSpecs.length : Math.max(1, Math.min(requestedShards ?? hostProbe.capacity ?? maxAllowed, maxAllowed));
          const picked = pickPortsSync({ count, shardSpecs: fixedSpecs, runId, config, provider, allowReplan, blockedPorts: externalOccupied, rangeProbe });
          if (!picked.ok) {
            return { admitted: false, fatalPortConflicts: picked.conflicts };
          }
          const allocation = {
            mode,
            shards: count,
            cpuThreads: round2(count * perShard.cpuThreads),
            ramGiB: round2(count * perShard.ramGiB),
            networks: count * perShardNets,
            ports: picked.entries.map((e) => e.port),
          };
          state.queue = state.queue.filter((q) => !(q.runId === runId && q.token === token));
          state.active.push({
            runId, token, pid: process.pid, processStart: startId, root,
            ...allocation,
            admittedAt: new Date().toISOString(),
          });
          return { admitted: true, count, picked, allocation };
        }

        // mode === 'shared'
        const exclusiveHolder = state.active.find((a) => a.mode === 'exclusive');
        if (exclusiveHolder) {
          return {
            admitted: false,
            wait: {
              mode,
              state: 'waiting',
              queuePosition,
              heldBy: activeIds,
              reason: `waiting for exclusive run ${exclusiveHolder.runId}`,
              allocation: null,
            },
          };
        }

        const usedCpu = state.active.reduce((n, a) => n + (a.cpuThreads ?? 0), 0);
        const usedRam = state.active.reduce((n, a) => n + (a.ramGiB ?? 0), 0);
        const usedNetworks = state.active.reduce((n, a) => n + (a.networks ?? 0), 0);
        const reservedPorts = new Set(state.active.flatMap((a) => a.ports ?? []));

        const remCpu = Math.max(0, hostProbe.cpuThreads - usedCpu);
        const remRam = Math.max(0, hostProbe.availableGiB - usedRam);
        const knownNetAvail = (hostProbe.networkCapacity?.confidence === 'known' && hostProbe.networkCapacity.available !== null)
          ? Math.max(0, hostProbe.networkCapacity.available - usedNetworks)
          : Infinity;

        let count;
        const effectiveRequested = fixedSpecs ? fixedSpecs.length : requestedShards;
        if (effectiveRequested !== undefined) {
          const target = fixedSpecs ? fixedSpecs.length : Math.max(1, Math.min(effectiveRequested, maxAllowed));
          const needCpu = round2(target * perShard.cpuThreads);
          const needRam = round2(target * perShard.ramGiB);
          const needNet = target * perShardNets;
          if (fixedSpecs && state.active.length === 0 && needNet > 0 && Number.isFinite(knownNetAvail) && knownNetAvail < needNet) {
            return {
              admitted: false,
              fatalCapacityError: `Docker network capacity insufficient for fixed assignment of ${target} shards (needs ${needNet}, available ${knownNetAvail})`,
            };
          }
          if (state.active.length > 0) {
            const shortages = [];
            if (remCpu < needCpu) shortages.push(`CPU ${round2(remCpu)}/${needCpu}`);
            if (remRam - config.shards.reserve.ramGiB < needRam) shortages.push(`RAM ${round2(Math.max(0, remRam - config.shards.reserve.ramGiB))}/${needRam} GiB`);
            if (needNet > 0 && Number.isFinite(knownNetAvail) && knownNetAvail < needNet) shortages.push(`networks ${knownNetAvail}/${needNet}`);
            if (shortages.length) {
              return {
                admitted: false,
                wait: {
                  mode,
                  state: 'waiting',
                  queuePosition,
                  heldBy: activeIds,
                  reason: `waiting for host capacity (${shortages.join(', ')}; active: ${activeIds.join(', ')})`,
                  allocation: null,
                },
              };
            }
          }
          count = target;
        } else {
          const fitCpu = Math.floor(remCpu / perShard.cpuThreads);
          const fitRam = Math.floor((remRam - config.shards.reserve.ramGiB) / perShard.ramGiB);
          const fitDisk = Math.floor((hostProbe.freeGiB - config.shards.reserve.diskGiB) / perShard.diskGiB);
          const fitWatches = Number.isFinite(hostProbe.freeWatches) ? Math.floor((hostProbe.freeWatches - WATCH_RESERVE) / WATCHES_PER_SHARD) : Infinity;
          const fitNet = (perShardNets > 0 && Number.isFinite(knownNetAvail)) ? Math.floor(knownNetAvail / perShardNets) : Infinity;
          const fit = Math.min(maxAllowed, fitCpu, fitRam, fitDisk, fitWatches, fitNet);
          if (state.active.length > 0 && fit < 1) {
            return {
              admitted: false,
              wait: {
                mode,
                state: 'waiting',
                queuePosition,
                heldBy: activeIds,
                reason: `waiting for host capacity (${round2(remCpu)} CPU, ${round2(Math.max(0, remRam - config.shards.reserve.ramGiB))} GiB RAM free; active: ${activeIds.join(', ')})`,
                allocation: null,
              },
            };
          }
          count = Math.max(1, Math.min(maxAllowed, fit));
        }

        const blocked = new Set([...reservedPorts, ...externalOccupied]);
        const picked = pickPortsSync({ count, shardSpecs: fixedSpecs, runId, config, provider, allowReplan, blockedPorts: blocked, rangeProbe });
        if (!picked.ok) {
          const reservedConflict = picked.conflicts.filter((c) => reservedPorts.has(c.port));
          if (reservedConflict.length && state.active.length > 0) {
            const portsList = reservedConflict.slice(0, 4).map((c) => c.port).join(', ');
            return {
              admitted: false,
              wait: {
                mode,
                state: 'waiting',
                queuePosition,
                heldBy: activeIds,
                reason: `waiting for pinned ports ${portsList} held by active runs (${activeIds.join(', ')})`,
                allocation: null,
              },
            };
          }
          return { admitted: false, fatalPortConflicts: picked.conflicts };
        }

        const allocation = {
          mode,
          shards: count,
          cpuThreads: round2(count * perShard.cpuThreads),
          ramGiB: round2(count * perShard.ramGiB),
          networks: count * perShardNets,
          ports: picked.entries.map((e) => e.port),
        };
        if (count !== picked.layout.length || allocation.shards !== count) {
          return {
            admitted: false,
            fatalCapacityError: `scheduler invariant mismatch: count=${count}, layout=${picked.layout.length}, reserved=${allocation.shards}`,
          };
        }
        state.queue = state.queue.filter((q) => !(q.runId === runId && q.token === token));
        state.active.push({
          runId, token, pid: process.pid, processStart: startId, root,
          ...allocation,
          admittedAt: new Date().toISOString(),
        });
        return { admitted: true, count, picked, allocation };
      }, { probe });

      if (attempt.fatalCapacityError) {
        throw new Error(attempt.fatalCapacityError);
      }
      if (attempt.fatalPortConflicts) {
        const sample = attempt.fatalPortConflicts.slice(0, 5).map((c) => `shard ${c.shard} ${c.name}:${c.port}`).join('; ');
        throw new PortConflictError(`active port conflict before setup: ${sample}`, attempt.fatalPortConflicts);
      }

      if (attempt.admitted) {
        // Verify selected ports are actually free on host loopback (outside ShardStack).
        const probed = await probeActivePorts(attempt.picked.entries, { checkFree });
        if (!probed.conflicts.length) {
          return {
            count: attempt.count,
            layout: attempt.picked.layout,
            entries: attempt.picked.entries,
            effectivePorts: attempt.picked.effectivePorts,
            replanned: attempt.picked.replanned,
            overlaps: attempt.picked.overlaps,
            allocation: attempt.allocation,
            scope: resolvedScope,
            release,
          };
        }
        // An external listener occupied a chosen port. Release reservation and either retry with
        // externalOccupied updated (for unpinned auto-replan) or fail immediately (pinned ports).
        for (const c of probed.conflicts) externalOccupied.add(c.port);
        const hasPinned = probed.conflicts.some((c) => c.pinned);
        if (!allowReplan || hasPinned) {
          releaseSelf();
          const sample = probed.conflicts.slice(0, 5).map((c) => `shard ${c.shard} ${c.name}:${c.port} (${c.reason})`).join('; ');
          throw new PortConflictError(`active port conflict before setup: ${sample}`, probed.conflicts);
        }
        // Re-enqueue at our original sequence so FIFO fairness is preserved while replanning.
        withSchedulerState(resolvedScope.scopeDir, (state) => {
          state.active = state.active.filter((a) => !(a.runId === runId && a.token === token));
          state.queue.push({
            seq: mySeq,
            runId,
            token,
            pid: process.pid,
            processStart: startId,
            root,
            mode,
            enqueuedAt: new Date().toISOString(),
          });
        }, { probe });
        continue;
      }

      const wait = attempt.wait;
      const waitKey = `${wait.queuePosition}:${wait.reason}`;
      if (onWaiting && waitKey !== lastWaitKey) {
        lastWaitKey = waitKey;
        onWaiting(wait);
      }

      if (Date.now() >= deadline) {
        throw new SchedulerTimeoutError(`timed out after ${waitTimeoutSec}s ${wait.reason}`);
      }
      const remaining = Math.max(10, Math.min(pollIntervalMs, deadline - Date.now()));
      if (!(await abortableSleep(remaining, signal))) {
        throw Object.assign(new Error('run stopped'), { code: 'RUN_ABORTED' });
      }
    }
  } catch (error) {
    release();
    throw error;
  }
}
