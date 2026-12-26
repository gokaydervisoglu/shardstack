// Per-phase timing instrumentation, interval-union parallel wall time calculation, and sanitized
// telemetry serialization (#27). Separates CLI wall time, parallel phase wall time (interval union),
// summed shard work, and runner wall time, while strictly distinguishing missing/skipped stages
// (`null`) from genuinely fast zero-millisecond stages (`0`).
import { performance } from 'node:perf_hooks';

export const SHARD_PHASES = Object.freeze([
  'queue_wait', 'db', 'services', 'migrate', 'seed', 'build', 'app_start', 'test', 'cleanup',
]);

export const RUN_PHASES = Object.freeze([
  'scheduler_wait', 'stale_cleanup', 'preflight', 'network_prealloc', 'shards', 'cleanup', 'report_merge',
]);

export const PHASE_STATUSES = Object.freeze([
  'running', 'ok', 'failed', 'skipped', 'aborted', 'cancelled', 'incomplete',
]);

const SHARD_PHASE_SET = new Set(SHARD_PHASES);
const PHASE_STATUS_SET = new Set(PHASE_STATUSES);

/**
 * Computes true parallel wall-clock time covered by a set of `[startMs, endMs]` intervals using
 * interval union. Returns `null` when no valid intervals exist (distinct from `0`).
 * @param {Array<[number, number]>} intervals
 * @returns {number | null}
 */
export function intervalUnionMs(intervals) {
  const valid = [];
  for (const pair of intervals ?? []) {
    if (!Array.isArray(pair) || pair.length < 2) continue;
    const [start, end] = pair;
    if (Number.isFinite(start) && Number.isFinite(end) && end >= start) {
      valid.push([start, end]);
    }
  }
  if (!valid.length) return null;
  valid.sort((a, b) => a[0] - b[0] || a[1] - b[1]);
  let total = 0;
  let [curStart, curEnd] = valid[0];
  for (let i = 1; i < valid.length; i++) {
    const [s, e] = valid[i];
    if (s <= curEnd) {
      if (e > curEnd) curEnd = e;
    } else {
      total += curEnd - curStart;
      curStart = s;
      curEnd = e;
    }
  }
  total += curEnd - curStart;
  return Math.round(total);
}

/**
 * Tracks start, end, duration and outcome for named execution phases.
 * Missing stages remain absent/`null`; skipped stages explicitly record `durationMs: null`.
 */
export function createPhaseTracker(allowedNames = SHARD_PHASES) {
  const allowed = new Set(allowedNames);
  const phases = {};
  const monoStarts = new Map();
  const checkName = (name) => {
    if (!allowed.has(name)) throw new Error(`unknown metrics phase: ${name}`);
  };
  return {
    start(name, { startedAt = Date.now(), combined = false } = {}) {
      checkName(name);
      monoStarts.set(name, performance.now());
      phases[name] = {
        startedAt,
        endedAt: null,
        durationMs: null,
        status: 'running',
        ...(combined ? { combined: true } : {}),
      };
      return phases[name];
    },
    end(name, { status = 'ok', endedAt } = {}) {
      checkName(name);
      const cur = phases[name];
      if (!cur || !Number.isFinite(cur.startedAt)) return null;
      const safeStatus = PHASE_STATUS_SET.has(status) ? status : 'failed';
      const monoStart = monoStarts.get(name);
      monoStarts.delete(name);
      const hasExplicitEnd = endedAt !== undefined;
      const finalEndedAt = hasExplicitEnd ? endedAt : Date.now();
      cur.endedAt = finalEndedAt;
      cur.durationMs = hasExplicitEnd
        ? Math.max(0, Math.round(finalEndedAt - cur.startedAt))
        : (Number.isFinite(monoStart)
          ? Math.max(0, Math.round(performance.now() - monoStart))
          : Math.max(0, Math.round(finalEndedAt - cur.startedAt)));
      cur.status = safeStatus;
      return cur;
    },
    skip(name) {
      checkName(name);
      phases[name] = { startedAt: null, endedAt: null, durationMs: null, status: 'skipped' };
      return phases[name];
    },
    record(name, { startedAt, endedAt, status = 'ok', combined = false }) {
      checkName(name);
      const safeStatus = PHASE_STATUS_SET.has(status) ? status : 'failed';
      const hasBounds = Number.isFinite(startedAt) && Number.isFinite(endedAt) && endedAt >= startedAt;
      phases[name] = {
        startedAt: hasBounds ? startedAt : null,
        endedAt: hasBounds ? endedAt : null,
        durationMs: hasBounds ? Math.max(0, Math.round(endedAt - startedAt)) : null,
        status: safeStatus,
        ...(combined ? { combined: true } : {}),
      };
      return phases[name];
    },
    get(name) { return phases[name] ?? null; },
    snapshot() { return structuredClone(phases); },
  };
}

/**
 * Sanitizes per-shard phases for public telemetry (`status.json` and GitHub Action `shard-metrics.json`).
 * Strips unknown phase keys and non-numeric fields; never forwards command strings or error messages.
 */
export function sanitizePhases(raw) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  const out = {};
  for (const [name, entry] of Object.entries(raw)) {
    if (!SHARD_PHASE_SET.has(name) || !entry || typeof entry !== 'object') continue;
    const status = PHASE_STATUS_SET.has(entry.status) ? entry.status : 'unknown';
    const startedAt = Number.isFinite(entry.startedAt) ? entry.startedAt : null;
    const endedAt = Number.isFinite(entry.endedAt) ? entry.endedAt : null;
    const durationMs = Number.isFinite(entry.durationMs) && entry.durationMs >= 0 ? Math.round(entry.durationMs) : null;
    out[name] = {
      startedAt,
      endedAt,
      durationMs,
      status,
      ...(entry.combined === true ? { combined: true } : {}),
    };
  }
  return Object.keys(out).length ? out : null;
}

/**
 * Aggregates per-shard phase timings into run-level cost breakdown:
 * - `cliWallMs`: total CLI wall clock duration
 * - `shardsWallMs`: interval union of active shard execution across parallel shards
 * - `runnerWallMs`: interval union of test runner execution (distinct from DB/build/cleanup)
 * - `phases.<name>`: `{ wallMs (interval union), sumMs (cumulative shard work), maxMs, minMs, count, skipped, failed, combined }`
 */
export function aggregatePhaseMetrics(shardEntries, { cliStartedAt, cliEndedAt = Date.now(), runPhases = {}, provider = null } = {}) {
  const cliWallMs = Number.isFinite(cliStartedAt) && Number.isFinite(cliEndedAt) && cliEndedAt >= cliStartedAt
    ? Math.max(0, Math.round(cliEndedAt - cliStartedAt))
    : null;

  const phases = {};
  for (const name of SHARD_PHASES) {
    const intervals = [];
    const durations = [];
    let skipped = 0;
    let failed = 0;
    let combined = false;
    for (const s of shardEntries ?? []) {
      const p = s?.phases?.[name];
      if (!p) continue;
      if (p.combined === true) combined = true;
      if (p.status === 'skipped') { skipped++; continue; }
      if (p.status === 'failed' || p.status === 'incomplete') failed++;
      if (Number.isFinite(p.startedAt) && Number.isFinite(p.endedAt) && p.endedAt >= p.startedAt) {
        intervals.push([p.startedAt, p.endedAt]);
      }
      if (Number.isFinite(p.durationMs) && p.durationMs >= 0) {
        durations.push(p.durationMs);
      }
    }
    phases[name] = {
      wallMs: intervalUnionMs(intervals),
      sumMs: durations.length ? Math.round(durations.reduce((a, b) => a + b, 0)) : null,
      maxMs: durations.length ? Math.max(...durations) : null,
      minMs: durations.length ? Math.min(...durations) : null,
      count: durations.length,
      skipped,
      failed,
      ...(combined ? { combined: true } : {}),
    };
  }

  const shardIntervals = [];
  const shards = (shardEntries ?? []).map((s) => {
    const cleanPhases = sanitizePhases(s.phases) ?? {};
    const bounds = Object.values(cleanPhases)
      .filter((p) => Number.isFinite(p.startedAt) && Number.isFinite(p.endedAt) && p.endedAt >= p.startedAt)
      .map((p) => [p.startedAt, p.endedAt]);
    const wallMs = intervalUnionMs(bounds);
    if (bounds.length) {
      const minStart = Math.min(...bounds.map((b) => b[0]));
      const maxEnd = Math.max(...bounds.map((b) => b[1]));
      shardIntervals.push([minStart, maxEnd]);
    }
    return {
      index: s.index,
      wallMs,
      dbMs: cleanPhases.db?.durationMs ?? null,
      servicesMs: cleanPhases.services?.durationMs ?? null,
      migrateMs: cleanPhases.migrate?.durationMs ?? null,
      seedMs: cleanPhases.seed?.durationMs ?? null,
      buildMs: cleanPhases.build?.durationMs ?? null,
      appStartMs: cleanPhases.app_start?.durationMs ?? null,
      testMs: cleanPhases.test?.durationMs ?? null,
      cleanupMs: cleanPhases.cleanup?.durationMs ?? null,
      phases: cleanPhases,
    };
  });

  return {
    schemaVersion: 1,
    provider,
    cliWallMs,
    shardsWallMs: intervalUnionMs(shardIntervals),
    runnerWallMs: phases.test.wallMs,
    phases,
    runPhases,
    shards,
  };
}
