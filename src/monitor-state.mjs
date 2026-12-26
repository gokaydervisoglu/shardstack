import path from 'node:path';
import { sanitizePhases } from './metrics.mjs';
import { writeJson } from './state.mjs';

function buildShardEntries(config, layout, plan) {
  const planByIndex = new Map((plan ?? []).map((p) => [p.index, p]));
  return layout.map(({ index, slotIndex, projectId, web, db, supabase, services }) => ({
    index,
    ...(Number.isInteger(slotIndex) && slotIndex !== index ? { slotIndex } : {}),
    projectId,
    state: 'planned',
    plannedMs: planByIndex.get(index)?.ms ?? 0,
    pids: {},
    cleanup: 'idle',
    phases: {},
    ports: {
      ...(config.app.start === null ? {} : { app: web }),
      db: db.port,
      ...supabase,
      ...Object.fromEntries(Object.entries(services ?? {}).map(([name, port]) => [`services.${name}`, port])),
    },
  }));
}

// Only publish explicitly selected fields. Never persist commands, credentials or log text.
export function createStatus(dir, runId, config, layout, plan) {
  let shards = buildShardEntries(config, layout, plan);
  const projectName = typeof config?.name === 'string' && config.name.trim() ? config.name.trim() : null;
  const data = {
    schemaVersion: 1,
    runId,
    ...(projectName ? { projectName } : {}),
    provider: config.database.provider,
    runner: config.runner.type,
    scheduler: null,
    shards,
  };
  function publish() {
    try { writeJson(path.join(dir, 'status.json'), data); } catch { /* Optional telemetry. */ }
  }
  return {
    phase(state) {
      data.state = state;
      if (state === 'cleaning') for (const s of shards) s.cleanup = 'cleaning';
      if ((state === 'running' || state === 'waiting' || state === 'preflight') && !data.started) {
        data.started = Date.now();
      }
      if (!['waiting', 'preflight', 'running', 'cleaning'].includes(state)) {
        data.ended = Date.now();
        for (const s of shards) if (s.cleanup === 'cleaning') s.cleanup = 'not_started';
      }
      publish();
    },
    scheduler(info) {
      data.scheduler = info ? {
        mode: info.mode ?? null,
        state: info.state ?? null,
        reason: info.reason ?? null,
        queuePosition: Number.isInteger(info.queuePosition) ? info.queuePosition : null,
        heldBy: Array.isArray(info.heldBy) ? info.heldBy.filter((x) => typeof x === 'string') : [],
        allocation: info.allocation ? {
          shards: Number(info.allocation.shards),
          cpuThreads: Number(info.allocation.cpuThreads),
          ramGiB: Number(info.allocation.ramGiB),
          networks: Number(info.allocation.networks),
        } : null,
      } : null;
      publish();
    },
    setLayout(nextLayout, nextPlan) {
      shards = buildShardEntries(config, nextLayout, nextPlan);
      data.shards = shards;
      publish();
    },
    update(index, patch) {
      const target = shards.find((s) => s.index === index);
      if (!target) return;
      const safePatch = { ...patch };
      if ('phases' in safePatch) {
        safePatch.phases = sanitizePhases(safePatch.phases) ?? {};
      }
      Object.assign(target, safePatch);
      publish();
    },
  };
}

const SAFE_DISTRIBUTED_SHARD_KEYS = new Set([
  'state', 'cleanup', 'phases', 'ports', 'progress', 'workerElapsedMs', 'conflict', 'resources',
  'pids', 'stepStarted', 'ended',
]);

// Distributed coordinator status (`schemaVersion: 2`) holding worker identities and streamed
// host-local telemetry so central `shardstack monitor` never probes remote PIDs/ports/Docker.
export function createDistributedStatus(dir, runId, config, plan, workers) {
  const projectName = typeof config?.name === 'string' && config.name.trim() ? config.name.trim() : null;
  const workerMeta = workers.map((w) => {
    const allocatedShards = plan?.byWorker?.get(w.id)?.length ?? 0;
    return {
      id: w.id,
      transport: w.transport,
      host: w.transport === 'ssh' ? w.host : 'local',
      hostId: w.hostId ?? null,
      state: allocatedShards > 0 ? 'preparing' : 'unused',
      cleanup: allocatedShards > 0 ? 'idle' : 'not_started',
      maxShards: w.maxShards ?? null,
      allocatedShards,
      lastSeenAt: Date.now(),
      disconnected: false,
    };
  });
  let shards = (plan?.shards ?? []).map((s) => {
    const w = workerMeta.find((item) => item.id === s.workerId);
    return {
      index: s.index,
      slotIndex: s.slotIndex,
      workerId: s.workerId,
      host: w?.host ?? s.workerId,
      hostId: w?.hostId ?? null,
      transport: w?.transport ?? 'ssh',
      projectId: `ss_${runId}_${s.index}`,
      state: 'planned',
      plannedMs: s.ms ?? 0,
      pids: {},
      ports: {},
      resources: { hostCpuPct: null, hostRamMiB: null, dockerCpuPct: null, dockerRamMiB: null, totalCpuPct: null, totalRamMiB: null },
      progress: null,
      cleanup: 'idle',
      phases: {},
      workerElapsedMs: null,
    };
  });
  const data = {
    schemaVersion: 2,
    distributed: true,
    runId,
    ...(projectName ? { projectName } : {}),
    provider: config.database.provider,
    runner: config.runner.type,
    planHash: plan?.planHash ?? null,
    scheduler: null,
    workers: workerMeta,
    shards,
  };
  function publish() {
    try { writeJson(path.join(dir, 'status.json'), data); } catch { /* Optional telemetry. */ }
  }
  return {
    phase(state) {
      data.state = state;
      if (state === 'cleaning') for (const s of shards) if (s.cleanup === 'idle') s.cleanup = 'cleaning';
      if ((state === 'running' || state === 'waiting' || state === 'preflight') && !data.started) {
        data.started = Date.now();
      }
      if (!['waiting', 'preflight', 'running', 'cleaning'].includes(state)) {
        data.ended = Date.now();
        for (const s of shards) if (s.cleanup === 'cleaning') s.cleanup = 'unknown';
      }
      publish();
    },
    setPlan(nextPlan) {
      data.planHash = nextPlan.planHash ?? null;
      shards = nextPlan.shards.map((s) => {
        const w = workerMeta.find((item) => item.id === s.workerId);
        return {
          index: s.index,
          slotIndex: s.slotIndex,
          workerId: s.workerId,
          host: w?.host ?? s.workerId,
          hostId: w?.hostId ?? null,
          transport: w?.transport ?? 'ssh',
          projectId: `ss_${runId}_${s.index}`,
          state: 'planned',
          plannedMs: s.ms ?? 0,
          pids: {},
          ports: {},
          resources: { hostCpuPct: null, hostRamMiB: null, dockerCpuPct: null, dockerRamMiB: null, totalCpuPct: null, totalRamMiB: null },
          progress: null,
          cleanup: 'idle',
          phases: {},
          workerElapsedMs: null,
        };
      });
      data.shards = shards;
      for (const w of workerMeta) w.allocatedShards = nextPlan.byWorker?.get(w.id)?.length ?? 0;
      publish();
    },
    updateWorker(workerId, patch) {
      const target = workerMeta.find((w) => w.id === workerId);
      if (!target) return;
      Object.assign(target, patch, { lastSeenAt: Date.now() });
      publish();
    },
    update(index, patch) {
      const target = shards.find((s) => s.index === index);
      if (!target || !patch || typeof patch !== 'object') return;
      const safePatch = {};
      for (const [k, v] of Object.entries(patch)) {
        if (!SAFE_DISTRIBUTED_SHARD_KEYS.has(k)) continue;
        safePatch[k] = k === 'phases' ? (sanitizePhases(v) ?? {}) : v;
      }
      Object.assign(target, safePatch);
      const w = workerMeta.find((item) => item.id === target.workerId);
      if (w) w.lastSeenAt = Date.now();
      publish();
    },
  };
}
