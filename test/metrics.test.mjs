import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { aggregatePhaseMetrics, createPhaseTracker, intervalUnionMs, sanitizePhases, SHARD_PHASES } from '../src/metrics.mjs';
import { snapshot } from '../src/monitor.mjs';

const action = fileURLToPath(new URL('../action/run.mjs', import.meta.url));

test('intervalUnionMs merges parallel intervals and distinguishes missing (null) from zero (0) (#27)', () => {
  assert.equal(intervalUnionMs([]), null);
  assert.equal(intervalUnionMs([[100, 100]]), 0);
  // Two shards running DB in parallel: [1000..4000] and [1500..5000] -> union is 4000ms (not 6500ms sum).
  assert.equal(intervalUnionMs([[1000, 4000], [1500, 5000]]), 4000);
  // Disjoint intervals: [0..1000] and [2000..3500] -> 2500ms.
  assert.equal(intervalUnionMs([[0, 1000], [2000, 3500]]), 2500);
});

test('per-phase metrics separate wall time, summed work, skipped stages, zero ms, failures and combined Supabase DB (#27)', () => {
  const s1 = createPhaseTracker(SHARD_PHASES);
  s1.skip('queue_wait');
  s1.record('db', { startedAt: 1000, endedAt: 4000, status: 'ok', combined: true });
  s1.skip('services');
  s1.record('migrate', { startedAt: 4000, endedAt: 4000, status: 'ok' }); // genuinely 0ms!
  s1.skip('seed');
  s1.record('build', { startedAt: 4000, endedAt: 9000, status: 'ok' });
  s1.record('app_start', { startedAt: 9000, endedAt: 10000, status: 'ok' });
  s1.record('test', { startedAt: 10000, endedAt: 16000, status: 'ok' });
  s1.record('cleanup', { startedAt: 16000, endedAt: 17000, status: 'ok' });

  const s2 = createPhaseTracker(SHARD_PHASES);
  s2.skip('queue_wait');
  s2.record('db', { startedAt: 1500, endedAt: 5500, status: 'ok', combined: true });
  s2.skip('services');
  s2.record('migrate', { startedAt: 5500, endedAt: 6000, status: 'failed' });
  s2.record('cleanup', { startedAt: 6000, endedAt: 7500, status: 'incomplete' });

  const agg = aggregatePhaseMetrics(
    [{ index: 1, phases: s1.snapshot() }, { index: 2, phases: s2.snapshot() }],
    { cliStartedAt: 500, cliEndedAt: 18000, provider: 'supabase' },
  );

  assert.equal(agg.cliWallMs, 17500);
  assert.equal(agg.shardsWallMs, 16000); // union [1000..17000]
  assert.equal(agg.runnerWallMs, 6000);  // shard 1 test [10000..16000]

  // Parallel DB union [1000..5500] = 4500ms vs summed DB work = 3000 + 4000 = 7000ms.
  assert.equal(agg.phases.db.wallMs, 4500);
  assert.equal(agg.phases.db.sumMs, 7000);
  assert.equal(agg.phases.db.combined, true);

  // Skipped stages report null (NEVER 0!), while genuinely 0ms migrate reports 0.
  assert.equal(agg.phases.services.wallMs, null);
  assert.equal(agg.phases.services.sumMs, null);
  assert.equal(agg.phases.services.skipped, 2);
  assert.equal(agg.shards[0].migrateMs, 0);
  assert.equal(agg.shards[0].servicesMs, null);
  assert.equal(agg.phases.migrate.failed, 1);
  assert.equal(agg.phases.cleanup.failed, 1);
});

test('monitor shows matching testElapsedMs scope and tolerates older status without phases (#27)', () => {
  const entries = [
    {
      runId: 'new00001', root: '/repo', runDir: '/unused', alive: true, startedAt: '2026-12-25T10:00:00.000Z',
      data: {
        started: 1000, state: 'running',
        shards: [{
          index: 1, projectId: 'ss_new00001_1', state: 'testing', plannedMs: 5000, pids: {}, ports: { db: 33101 }, cleanup: 'idle',
          phases: { db: { startedAt: 1000, endedAt: 4000, durationMs: 3000, status: 'ok' }, test: { startedAt: 4000, endedAt: null, durationMs: null, status: 'running' } },
        }],
      },
    },
    {
      runId: 'old00001', root: '/repo', runDir: '/unused', alive: true, startedAt: '2026-12-25T10:00:00.000Z',
      data: {
        started: 1000, state: 'running',
        shards: [{
          index: 1, projectId: 'ss_old00001_1', state: 'testing', plannedMs: 5000, pids: {}, ports: { db: 33102 }, cleanup: 'idle',
        }],
      },
    },
  ];
  const frame = snapshot(entries, { rows: null, ports: null, docker: null, now: 6500 });
  const newer = frame.runs.find((r) => r.runId === 'new00001').shards[0];
  const older = frame.runs.find((r) => r.runId === 'old00001').shards[0];
  assert.equal(newer.elapsedMs, 5500);
  assert.equal(newer.testElapsedMs, 2500);
  assert.equal(newer.phases.db.durationMs, 3000);
  assert.equal(older.testElapsedMs, null);
  assert.equal(older.phases, null);
  assert.equal(sanitizePhases({ unknown_phase: { durationMs: 1 }, db: { durationMs: 50, status: 'ok', secret: 'leak' } }).db.secret, undefined);
});

test('GitHub Action publishes sanitized per-phase timings without leaking private fields (#27)', t => {
  const cwd = mkdtempSync(path.join(os.tmpdir(), 'ss-action-phase-'));
  t.after(() => rmSync(cwd, { recursive: true, force: true }));
  const pkg = path.join(cwd, 'node_modules/shardstack');
  const dir = path.join(cwd, '.shardstack/runs/phz12345');
  mkdirSync(pkg, { recursive: true });
  mkdirSync(dir, { recursive: true });
  writeFileSync(path.join(pkg, 'package.json'), JSON.stringify({ bin: { shardstack: 'cli.mjs' } }));
  writeFileSync(path.join(pkg, 'cli.mjs'), "console.log('shardstack run phz12345: 2 tests'); process.exitCode = 0;");
  writeFileSync(path.join(dir, 'summary.json'), JSON.stringify({
    runId: 'phz12345', exitCode: 0, durationMs: 5000, cleanupFailed: [],
    counts: { passed: 2, failed: 0, skipped: 0, flaky: 0, missing: 0 },
    metrics: { cliWallMs: 5000, shardsWallMs: 4200, runnerWallMs: 2000, phases: { db: { wallMs: 1200, sumMs: 2000, maxMs: 1200, count: 2, skipped: 0, secret: 'SECRET_VAL' } } },
  }));
  writeFileSync(path.join(dir, 'status.json'), JSON.stringify({
    runId: 'phz12345', started: 1000,
    shards: [{
      index: 1, state: 'passed', cleanup: 'done', ended: 5000, stepStarted: 3000,
      phases: {
        db: { durationMs: 1200, status: 'ok', secret: 'SECRET_VAL' },
        build: { durationMs: null, status: 'skipped' },
        test: { durationMs: 2000, status: 'ok', startedAt: 3000 },
        cleanup: { durationMs: 400, status: 'ok' },
      },
    }],
  }));

  const output = path.join(cwd, 'output');
  const report = path.join(cwd, 'report');
  const res = spawnSync(process.execPath, [action], {
    cwd,
    env: { ...process.env, INPUT_OUT_DIR: '.shardstack', GITHUB_OUTPUT: output, GITHUB_STEP_SUMMARY: report },
  });
  assert.equal(res.status, 0);
  const body = readFileSync(report, 'utf8');
  const artifact = readFileSync(path.join(dir, 'shard-metrics.json'), 'utf8');
  assert.match(body, /DB ms \| Build ms \| Test ms \| Cleanup ms/);
  assert.match(body, /1200 \| — \| 2000 \| 400/);
  assert.doesNotMatch(body + artifact, /SECRET_VAL/);
  const parsed = JSON.parse(artifact);
  assert.equal(parsed.shards[0].dbMs, 1200);
  assert.equal(parsed.shards[0].buildMs, null);
  assert.equal(parsed.shards[0].testMs, 2000);
  assert.equal(parsed.shards[0].cleanupMs, 400);
  assert.equal(parsed.phaseSummary.phases.db.wallMs, 1200);
});
