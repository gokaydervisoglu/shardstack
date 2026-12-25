import path from 'node:path';
import { sanitizePhases } from './metrics.mjs';
import { writeJson } from './state.mjs';

function buildShardEntries(config, layout, plan) {
  return layout.map(({ index, projectId, web, db, supabase, services }) => ({
    index,
    projectId,
    state: 'planned',
    plannedMs: plan[index - 1]?.ms ?? 0,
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
      if (!shards[index - 1]) return;
      const safePatch = { ...patch };
      if ('phases' in safePatch) {
        safePatch.phases = sanitizePhases(safePatch.phases) ?? {};
      }
      Object.assign(shards[index - 1], safePatch);
      publish();
    },
  };
}
