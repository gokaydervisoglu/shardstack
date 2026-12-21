import path from 'node:path';
import { writeJson } from './state.mjs';

// Only publish explicitly selected fields. Never persist commands, credentials or log text.
export function createStatus(dir, runId, config, layout, plan) {
  const shards = layout.map(({ index, projectId, web, db, supabase, services }) => ({
    index, projectId, state: 'planned', plannedMs: plan[index - 1].ms, pids: {}, cleanup: 'idle',
    ports: {
      ...(config.app.start === null ? {} : { app: web }), db: db.port, ...supabase,
      ...Object.fromEntries(Object.entries(services ?? {}).map(([name, port]) => [`services.${name}`, port])),
    },
  }));
  const data = { schemaVersion: 1, runId, provider: config.database.provider, runner: config.runner.type, shards };
  function publish() {
    try { writeJson(path.join(dir, 'status.json'), data); } catch { /* Optional telemetry. */ }
  }
  return {
    phase(state) {
      data.state = state;
      if (state === 'cleaning') for (const s of shards) s.cleanup = 'cleaning';
      if (state === 'running') data.started = Date.now();
      if (state !== 'running' && state !== 'cleaning') {
        data.ended = Date.now();
        for (const s of shards) if (s.cleanup === 'cleaning') s.cleanup = 'not_started';
      }
      publish();
    },
    update(index, patch) {
      Object.assign(shards[index - 1], patch);
      publish();
    },
  };
}
