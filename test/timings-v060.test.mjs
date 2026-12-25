import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { evaluateAndSaveTimings } from '../src/commands/run.mjs';
import { resolveConfig } from '../src/config.mjs';
import { planShards } from '../src/plan.mjs';
import { evaluate, extractTimings, testsOf, timingsFrom } from '../src/report.mjs';
import { runShardTests } from '../src/runners/index.mjs';
import { acquireLock, readTimings, readTimingsWithMeta, saveTimings } from '../src/state.mjs';

test('node-test reporter measures top-level & nested hooks via per-file summary without double counting (#25)', async t => {
  const root = mkdtempSync(path.join(os.tmpdir(), 'ss-hooks-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  writeFileSync(path.join(root, 'hooks.test.mjs'), `
    import { test, describe, before, after } from 'node:test';
    before(async () => { await new Promise(r => setTimeout(r, 120)); });
    after(async () => { await new Promise(r => setTimeout(r, 180)); });
    test('top', async () => { await new Promise(r => setTimeout(r, 40)); });
    describe('nested', () => {
      before(async () => { await new Promise(r => setTimeout(r, 60)); });
      after(async () => { await new Promise(r => setTimeout(r, 60)); });
      test('inner', async () => { await new Promise(r => setTimeout(r, 30)); });
    });
  `);
  writeFileSync(path.join(root, 'fast.test.mjs'), `
    import { test } from 'node:test';
    test('quick', async () => { await new Promise(r => setTimeout(r, 40)); });
  `);

  const cfg = resolveConfig(root, {
    app: { framework: 'custom', build: null, start: null },
    database: { provider: 'mariadb' },
    runner: { type: 'node-test', dir: '.', concurrency: 2 },
  });
  const res = await runShardTests(cfg, {
    shard: { index: 1, projectId: 'ss_hook0001_1' },
    total: 1,
    runId: 'hook0001',
    runDir: root,
    shardDir: root,
    files: { 'node-test': ['hooks.test.mjs', 'fast.test.mjs'] },
    appUrl: 'http://127.0.0.1:3101',
    env: process.env,
    values: {},
    shardContext: {},
    track: (c) => c,
    log: (name) => path.join(root, `${name}.log`),
  });

  assert.equal(res.exitCode, 0);
  const parsed = testsOf(res.report);
  const hooksFile = parsed.find((x) => x.file === 'hooks.test.mjs');
  const fastFile = parsed.find((x) => x.file === 'fast.test.mjs');
  assert.equal(hooksFile.timingSource, 'node-file-summary');
  // Must include the 180ms top-level after() hook (~490ms total vs ~310ms topLevelDurationMs).
  assert.ok(hooksFile.durationMs >= 450, `expected >= 450ms including after() hook, got ${hooksFile.durationMs}`);
  assert.ok(hooksFile.durationMs > hooksFile.topLevelDurationMs + 100, 'file summary must capture top-level after() time');
  // Aggregate runner summary must NEVER be double-counted into fast.test.mjs.
  assert.ok(fastFile.durationMs < 350, `fast.test.mjs should stay < 350ms, got ${fastFile.durationMs}`);
  assert.ok(Number.isFinite(res.report.config.metadata.shardstack.runnerDurationMs));

  // Fallback when per-file summary is absent (--test-isolation=none): uses top-level sum without double counting nested cases.
  const isoFlag = process.versions.node.startsWith('22.') ? '--experimental-test-isolation=none' : '--test-isolation=none';
  const cfgNoIso = resolveConfig(root, {
    app: { framework: 'custom', build: null, start: null },
    database: { provider: 'mariadb' },
    runner: { type: 'node-test', dir: '.', args: [isoFlag] },
  });
  const resNoIso = await runShardTests(cfgNoIso, {
    shard: { index: 1, projectId: 'ss_hook0002_1' },
    total: 1,
    runId: 'hook0002',
    runDir: root,
    shardDir: root,
    files: { 'node-test': ['hooks.test.mjs'] },
    appUrl: 'http://127.0.0.1:3101',
    env: process.env,
    values: {},
    shardContext: {},
    track: (c) => c,
    log: (name) => path.join(root, `noiso-${name}.log`),
  });
  const noIsoHooks = testsOf(resNoIso.report)[0];
  assert.equal(noIsoHooks.timingSource, 'node-top-level-sum');
  assert.ok(noIsoHooks.durationMs >= 250 && noIsoHooks.durationMs < 480);
});

test('timings history distinguishes legacy vs file-summary semantics, ignores invalid samples, and improves hook-heavy balance (#25)', t => {
  const dir = mkdtempSync(path.join(os.tmpdir(), 'ss-tmeta-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));

  // Existing legacy flat timings.json with corrupt/non-positive entries mixed in.
  writeFileSync(path.join(dir, 'timings.json'), JSON.stringify({
    'node-test|a.test.mjs|a.test.mjs': 1000,
    'node-test|bad.test.mjs|bad.test.mjs': -5,
    'node-test|nan.test.mjs|nan.test.mjs': 'corrupt',
  }));
  const initial = readTimingsWithMeta(dir);
  assert.deepEqual(initial.timings, { 'node-test|a.test.mjs|a.test.mjs': 1000 });
  assert.equal(initial.meta['node-test|a.test.mjs|a.test.mjs'].source, 'legacy');

  // Update with verified file-summary sample -> semantic source transitions from legacy to node-file-summary.
  saveTimings(
    dir,
    { 'node-test|a.test.mjs|a.test.mjs': 2500, 'node-test|b.test.mjs|b.test.mjs': 0 },
    ['node-test|a.test.mjs|a.test.mjs', 'node-test|b.test.mjs|b.test.mjs'],
    { sources: { 'node-test|a.test.mjs|a.test.mjs': 'node-file-summary' } },
  );
  const updated = readTimingsWithMeta(dir);
  assert.deepEqual(updated.timings, { 'node-test|a.test.mjs|a.test.mjs': 2500 });
  assert.equal(updated.meta['node-test|a.test.mjs|a.test.mjs'].source, 'node-file-summary');

  // Fixed-suite replay comparing old (missing after-hook time) vs new (hook-inclusive) estimates.
  const files = ['a', 'b', 'c', 'd'].map((f) => ({ key: `node-test|${f}.test.mjs|${f}.test.mjs`, project: 'node-test', file: `${f}.test.mjs` }));
  const actualMs = {
    'node-test|a.test.mjs|a.test.mjs': 9000, // 2s test + 7s after hook
    'node-test|b.test.mjs|b.test.mjs': 9000, // 2s test + 7s after hook
    'node-test|c.test.mjs|c.test.mjs': 5000, // 5s test + 0s after hook
    'node-test|d.test.mjs|d.test.mjs': 5000, // 5s test + 0s after hook
  };
  const oldTimings = {
    'node-test|a.test.mjs|a.test.mjs': 2000,
    'node-test|b.test.mjs|b.test.mjs': 2000,
    'node-test|c.test.mjs|c.test.mjs': 5000,
    'node-test|d.test.mjs|d.test.mjs': 5000,
  };
  const evalReal = (plan) => {
    const loads = plan.shards.map((s) => s.tests.reduce((n, k) => n + actualMs[k], 0));
    return { slowest: Math.max(...loads), spread: Math.max(...loads) - Math.min(...loads) };
  };
  const oldResult = evalReal(planShards(files, oldTimings, 2));
  const newResult = evalReal(planShards(files, actualMs, 2));
  // With old hook-blind estimates, c+b and d+a (or a+b vs c+d); check hook-inclusive plan achieves optimal 0ms spread (14s/14s).
  assert.equal(newResult.slowest, 14000);
  assert.equal(newResult.spread, 0);
  assert.ok(newResult.slowest <= oldResult.slowest);
});

const mkReport = (runId, shard, specs) => ({
  config: { metadata: { shardstack: { runId, shard } } },
  suites: [{ title: 'suite', file: 'a.spec.ts', specs }],
});
const mkSpec = (file, title, status, duration = 1200, resultStatus = status === 'expected' ? 'passed' : 'failed') => ({
  title,
  file,
  tests: [{ projectName: 'p', status, annotations: [], results: [{ status: resultStatus, duration, annotations: [] }] }],
});

test('partial retention saves verified sibling timings when another shard loses its report while preserving exit 2 (#26)', t => {
  const dir = mkdtempSync(path.join(os.tmpdir(), 'ss-partial-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));

  const k1 = 'p|a.spec.ts|one';
  const k2 = 'p|b.spec.ts|two';
  const k3 = 'p|c.spec.ts|three';
  const kFiltered = 'p|d.spec.ts|four';

  // Seed prior history for all keys.
  saveTimings(dir, { [k1]: 500, [k2]: 700, [k3]: 900, [kFiltered]: 1100 }, [k1, k2, k3, kFiltered]);

  // Shard 1 succeeds (k1=1500ms); Shard 2 loses its report (null); Shard 3 has a failed test (k3).
  const run = {
    runId: 'part0001',
    planned: [k1, k2, k3],
    shards: [
      { index: 1, report: mkReport('part0001', 1, [mkSpec('a.spec.ts', 'one', 'expected', 1500)]) },
      { index: 2, report: null },
      { index: 3, report: mkReport('part0001', 3, [mkSpec('c.spec.ts', 'three', 'unexpected', 2200)]) },
    ],
    skips: 'reason',
    sourceStart: { hash: 'h1' },
    sourceEnd: { hash: 'h1' },
  };

  const lock = acquireLock(dir, 'part0001');
  t.after(() => lock());
  const verdict = evaluateAndSaveTimings(run, dir, [k1, k2, k3], { lock });

  // Verdict MUST remain exit 2 (missing shard report).
  assert.equal(verdict.exitCode, 2);
  assert.equal(verdict.timingStats.accepted, 1);
  assert.equal(verdict.timingStats.rejected, 2);
  assert.equal(verdict.timingStats.pruned, false);

  // Healthy shard 1 updated k1 -> 1500, while absent (k2), failed (k3) and filtered (kFiltered) keys stayed intact!
  assert.deepEqual(readTimings(dir), { [k1]: 1500, [k2]: 700, [k3]: 900, [kFiltered]: 1100 });
});

test('partial retention blocks global abort, source drift, duplicates, foreign reports and lost lock (#26, #22)', t => {
  const dir = mkdtempSync(path.join(os.tmpdir(), 'ss-partblk-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const k1 = 'p|a.spec.ts|one';
  const k2 = 'p|b.spec.ts|two';
  saveTimings(dir, { [k1]: 400, [k2]: 600 }, [k1, k2]);

  const goodShard = { index: 1, report: mkReport('blk00001', 1, [mkSpec('a.spec.ts', 'one', 'expected', 1800)]) };
  const missingShard = { index: 2, report: null };
  const base = { runId: 'blk00001', planned: [k1, k2], shards: [goodShard, missingShard], skips: 'reason', sourceStart: { hash: 'a' }, sourceEnd: { hash: 'a' } };

  // Global abort blocks even healthy sibling.
  const aborted = extractTimings({ ...base, aborted: 'received SIGTERM' });
  assert.equal(aborted.timings, null);
  assert.equal(aborted.accepted, 0);

  // Source drift blocks even healthy sibling.
  const drifted = extractTimings({ ...base, sourceEnd: { hash: 'b' } });
  assert.equal(drifted.timings, null);
  assert.equal(drifted.accepted, 0);

  // Duplicate key across shards is rejected.
  const dup = extractTimings({
    ...base,
    shards: [
      goodShard,
      { index: 2, report: mkReport('blk00001', 2, [mkSpec('a.spec.ts', 'one', 'expected', 1900)]) },
    ],
  });
  assert.equal(dup.accepted, 0);
  assert.equal(dup.timings, null);

  // Foreign shard 2 rejected while healthy shard 1 is accepted.
  const foreignMix = extractTimings({
    ...base,
    shards: [
      goodShard,
      { index: 2, report: mkReport('other999', 2, [mkSpec('b.spec.ts', 'two', 'expected', 9999)]) },
    ],
  });
  assert.equal(foreignMix.accepted, 1);
  assert.deepEqual(foreignMix.timings, { [k1]: 1800 });

  // Concurrent / late writer whose lock ownership was lost cannot overwrite timings.
  const staleLock = acquireLock(dir, 'old00001', { probe: { isAlive: () => true, processStartTime: () => 'boot:1' } });
  const newLock = acquireLock(dir, 'new00002', { probe: { isAlive: () => true, processStartTime: () => 'boot:2' } });
  t.after(() => newLock());
  evaluateAndSaveTimings(base, dir, [k1, k2], { lock: staleLock });
  assert.deepEqual(readTimings(dir), { [k1]: 400, [k2]: 600 }, 'stale lock owner must not update timings');
});
