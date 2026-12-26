import path from 'node:path';
import { availableMemoryGiB, cpuTemperatureC, cpuThreads, isAlive, platform } from './platform.mjs';
import { listRegisteredRuns, readJson } from './state.mjs';
import { collectTrackedResources, cpuSampler, dockerSample, listeners, processes, tree } from './monitor-probes.mjs';
import { sanitizePhases } from './metrics.mjs';
import { runIdOfProject } from './plan.mjs';

const round = (n) => Math.round(n * 10) / 10;
const sum = (rows, key) => rows ? round(rows.reduce((n, row) => n + row[key], 0)) : null;
const sanitizeDisplayName = (value) => {
  if (typeof value !== 'string') return null;
  const clean = value.replace(/[\x00-\x1f\x7f-\x9f\u202a-\u202e\u2066-\u2069]/g, ' ').replace(/\s+/g, ' ').trim();
  return clean ? clean.slice(0, 120) : null;
};

/**
 * Resolves an inert display name per run:
 * 1. Explicit configured `projectName` (sanitized) when provided at run startup.
 * 2. Otherwise `basename(root)`, automatically disambiguating collisions across distinct roots
 *    sharing the same basename (e.g. `app-a/tests` vs `app-b/tests`).
 * Never used for filtering, locks, or cleanup ownership.
 */
export function resolveDisplayNames(entries) {
  const names = new Map();
  const fallbackByBase = new Map();
  for (const entry of entries) {
    const explicit = sanitizeDisplayName(entry.data?.projectName ?? entry.projectName);
    if (explicit) {
      names.set(entry.runId, explicit);
      continue;
    }
    const base = sanitizeDisplayName(path.basename(entry.root || '')) || 'unknown';
    if (!fallbackByBase.has(base)) fallbackByBase.set(base, []);
    fallbackByBase.get(base).push(entry);
  }
  for (const [base, group] of fallbackByBase.entries()) {
    const distinctRoots = [...new Set(group.map((e) => e.root))];
    if (distinctRoots.length <= 1) {
      for (const e of group) names.set(e.runId, base);
      continue;
    }
    const splitParts = (p) => String(p || '').split(/[\\/]+/).filter(Boolean);
    const rootParts = new Map(distinctRoots.map((r) => [r, splitParts(r)]));
    for (const e of group) {
      const parts = rootParts.get(e.root) ?? [base];
      let depth = 2;
      let candidate = parts.slice(-depth).join('/');
      while (depth < parts.length) {
        const collides = distinctRoots.some((other) => other !== e.root && (rootParts.get(other) ?? []).slice(-depth).join('/') === candidate);
        if (!collides) break;
        depth++;
        candidate = parts.slice(-depth).join('/');
      }
      names.set(e.runId, sanitizeDisplayName(candidate) || base);
    }
  }
  return names;
}

function readStatus(entry) {
  if (typeof entry.runDir !== 'string') return null;
  const data = readJson(path.join(entry.runDir, 'status.json'), null);
  if (data?.runId !== entry.runId || ![1, 2].includes(data.schemaVersion) || !Array.isArray(data.shards)) return null;
  if (!data.shards.every((s) => Number.isInteger(s?.index) && s.ports && s.pids && s.projectId === `ss_${entry.runId}_${s.index}`)) return null;
  if (data.schemaVersion === 2 && !data.shards.every((s) => typeof s.workerId === 'string' && s.workerId)) return null;
  return data;
}

function progress(dir, index) {
  const data = readJson(path.join(dir, `shard-${index}`, 'progress.json'), null);
  if (!data || !Number.isInteger(data.completed)) return null;
  const base = Object.fromEntries(['total', 'completed', 'passed', 'failed', 'skipped', 'flaky', 'todo'].map((k) => [k, Number.isInteger(data[k]) ? data[k] : null]));
  if (Number.isInteger(data.filesPlanned)) {
    base.filesPlanned = data.filesPlanned;
    base.filesCompleted = Number.isInteger(data.filesCompleted) ? data.filesCompleted : 0;
  }
  return base;
}

export function snapshot(entries, { rows, ports, docker, tracked = null, now = Date.now(), root, run }) {
  const displayNames = resolveDisplayNames(entries);
  const claims = new Map();
  const live = new Set();
  for (const { alive, runId, data } of entries) {
    if (!alive) continue;
    live.add(runId);
    for (const shard of data?.shards ?? []) {
      const scope = (shard.transport === 'ssh' && shard.workerId)
        ? (shard.hostId ? `host:${shard.hostId}` : `run:${runId}:worker:${shard.workerId}`)
        : 'local';
      for (const [name, port] of Object.entries(shard.ports ?? {})) {
        if (!Number.isInteger(port)) continue;
        const claimKey = `${scope}:${port}`;
        if (!claims.has(claimKey)) claims.set(claimKey, []);
        claims.get(claimKey).push(`${runId}/${shard.index}/${name}`);
      }
    }
  }
  const runs = [];
  for (const { runId, pid, alive, root: cwd, startedAt, data, runDir, departed } of entries) {
    if ((root && cwd !== root) || (run && run !== runId)) continue;
    const state = !alive && !departed ? 'stale' : data?.state ?? 'unknown';
    const started = data?.started ?? Date.parse(startedAt);
    const distributed = data?.schemaVersion === 2 || data?.distributed === true;
    const portConflicts = [];
    const shards = (data?.shards ?? []).map((s) => {
      const { index, projectId, plannedMs, cleanup } = s;
      const isRemote = distributed && s.transport === 'ssh';
      const scope = (s.transport === 'ssh' && s.workerId)
        ? (s.hostId ? `host:${s.hostId}` : `run:${runId}:worker:${s.workerId}`)
        : 'local';
      const roots = alive && !isRemote ? Object.values(s.pids).filter(Number.isInteger) : [];
      const members = rows && !isRemote ? tree(rows, roots) : null;
      const item = !isRemote ? docker?.get(projectId) : null;
      const stats = !isRemote && docker && !departed && (item?.expected ?? 0) === (item?.stats.length ?? 0) ? item?.stats ?? [] : null;
      const resources = isRemote && s.resources
        ? {
          hostCpuPct: s.resources.hostCpuPct ?? null,
          hostRamMiB: s.resources.hostRamMiB ?? null,
          dockerCpuPct: s.resources.dockerCpuPct ?? null,
          dockerRamMiB: s.resources.dockerRamMiB ?? null,
          totalCpuPct: s.resources.totalCpuPct ?? null,
          totalRamMiB: s.resources.totalRamMiB ?? null,
        }
        : {
          hostCpuPct: sum(members, 'cpu'), hostRamMiB: sum(members, 'ram'),
          dockerCpuPct: sum(stats, 'cpu'), dockerRamMiB: sum(stats, 'ram'),
          totalCpuPct: members && stats ? round(sum(members, 'cpu') + sum(stats, 'cpu')) : null,
          totalRamMiB: members && stats ? round(sum(members, 'ram') + sum(stats, 'ram')) : null,
        };
      const bindings = {};
      for (const [name, port] of Object.entries(s.ports ?? {})) {
        if (!Number.isInteger(port)) continue;
        const others = alive ? (claims.get(`${scope}:${port}`) ?? []).filter((id) => id !== `${runId}/${index}/${name}`) : [];
        if (isRemote) {
          const conflict = others.length ? `overlap ${others.join(', ')}` : null;
          if (conflict) portConflicts.push({ index, workerId: s.workerId, name, port, reason: conflict });
          bindings[name] = { port, status: conflict ? 'conflict' : 'unknown', listener: null, conflict };
          continue;
        }
        const binding = ports?.get(port);
        const listener = binding?.pid ?? null;
        const owned = item?.ports.has(port) || (listener && members?.some((p) => p.pid === listener));
        const foreign = alive && !owned && listener && members && (name === 'app' || !binding.docker) && !s.ended;
        const conflict = others.length ? `overlap ${others.join(', ')}` : foreign ? `pid ${listener}` : null;
        if (conflict) portConflicts.push({ index, ...(s.workerId ? { workerId: s.workerId } : {}), name, port, reason: conflict });
        const status = conflict ? 'conflict' : owned ? 'bound' : ports?.has(port) ? 'listening' : ports ? 'free' : 'unknown';
        bindings[name] = { port, status, listener, conflict };
      }
      if (s.conflict && !portConflicts.some((c) => c.index === index)) portConflicts.push({ index, reason: 'port in use during setup' });
      const phases = sanitizePhases(s.phases);
      const testPhase = phases?.test;
      const testElapsedMs = testPhase?.durationMs != null
        ? testPhase.durationMs
        : (!isRemote && testPhase?.startedAt != null ? Math.max(0, (s.ended ?? now) - testPhase.startedAt) : null);
      const trackedRecs = !isRemote ? tracked?.get(projectId) : null;
      const tracking = !isRemote ? (item?.tracking ?? (trackedRecs?.length ? {
        registered: trackedRecs.length,
        observed: trackedRecs.filter((r) => r.mode !== 'cleanup').length,
        cleanupEligible: trackedRecs.filter((r) => r.mode === 'cleanup').length,
        matched: null,
        coverage: 'unknown',
      } : null)) : null;
      const shardProgress = isRemote
        ? (s.progress ?? null)
        : (['testing', 'passed', 'failed', 'aborted', 'setup_failed'].includes(s.state) ? (s.progress ?? progress(runDir, index)) : null);
      return {
        index,
        ...(s.workerId ? { workerId: s.workerId, host: s.host ?? s.workerId, transport: s.transport ?? 'ssh', slotIndex: s.slotIndex ?? index } : {}),
        projectId,
        state: s.state,
        elapsedMs: isRemote && Number.isFinite(s.workerElapsedMs) ? s.workerElapsedMs : (s.ended ?? now) - started,
        plannedMs,
        testElapsedMs,
        stepMs: !isRemote && s.stepStarted ? (s.ended ?? now) - s.stepStarted : null,
        phases,
        pids: isRemote ? {} : s.pids,
        ports: bindings,
        resources,
        progress: shardProgress,
        ...(tracking ? { tracking } : {}),
        cleanup: isRemote
          ? { state: cleanup, remainingProcesses: 0, containers: null, volumes: null, networks: null }
          : {
            state: cleanup, remainingProcesses: members?.length ?? roots.filter(isAlive).length,
            containers: docker && !departed ? item?.containers ?? 0 : null,
            volumes: docker && !departed ? item?.volumes ?? 0 : null,
            networks: docker && !departed ? item?.networks ?? 0 : null,
          },
      };
    });
    runs.push({
      runId,
      ...(distributed ? { distributed: true, planHash: data?.planHash ?? null, workers: data?.workers ?? [] } : {}),
      root: cwd,
      projectName: displayNames.get(runId) ?? path.basename(cwd || ''),
      pid,
      alive,
      startedAt,
      state,
      provider: data?.provider ?? null,
      runner: data?.runner ?? null,
      scheduler: data?.scheduler ?? null,
      elapsedMs: (data?.ended ?? now) - started,
      portConflicts,
      shards,
    });
  }
  const staleLeftovers = docker ? { containers: 0, networks: 0, volumes: 0 } : null;
  for (const [key, item] of docker ?? []) {
    if (!live.has(runIdOfProject(key))) for (const kind of Object.keys(staleLeftovers)) staleLeftovers[kind] += item[kind];
  }
  return { schemaVersion: 1, timestamp: new Date(now).toISOString(),
    host: { platform, cpuThreads: cpuThreads(), availableRamGiB: availableMemoryGiB(), cpuTempC: cpuTemperatureC() },
    runs, staleLeftovers };
}

// Keep the last readable state across transient read failures and show the final frame after unregister.
export function createMonitor({ once, docker = true, root, run } = {}) {
  const sampleCpu = cpuSampler();
  let previous = new Map();
  let generation = 0;
  let sample = null;
  let pending;
  let next = 0;
  return async () => {
    const registry = listRegisteredRuns();
    const entries = (registry ?? [...previous.values()]).map((entry) => ({
      ...entry, data: readStatus(entry) ?? previous.get(entry.runId)?.data,
    }));
    const current = new Map(entries.map((e) => [e.runId, e]));
    for (const e of previous.values()) {
      if (!current.has(e.runId) && e.alive) {
        entries.push({ ...e, data: readStatus(e) ?? e.data, alive: false, departed: true });
        generation++;
        sample = null; // Cached pre-cleanup containers are not evidence of leftovers.
        next = 0;
      }
    }
    previous = current;
    const tracked = collectTrackedResources(entries);
    if (docker && !pending && Date.now() >= next) {
      next = Date.now() + 3000;
      const id = generation;
      pending = dockerSample(tracked).catch(() => null).then((value) => {
        if (id === generation) sample = value;
        pending = null;
      });
    }
    if (once) await pending;
    const active = entries.some((e) => e.alive && e.data);
    const [rows, ports] = await Promise.all([active ? processes() : null, active ? listeners() : null]);
    const roots = entries.flatMap((e) => e.alive && e.data ? e.data.shards.filter((s) => !(e.data.schemaVersion === 2 && s.transport === 'ssh')).flatMap((s) => Object.values(s.pids)) : []);
    await sampleCpu(rows, roots);
    const hasDistributed = entries.some((e) => e.data?.schemaVersion === 2);
    return { ...snapshot(entries, { rows, ports, docker: registry ? sample : null, tracked, root, run }), ...(hasDistributed ? { schemaVersion: 2 } : {}), registryReadable: !!registry };
  };
}
