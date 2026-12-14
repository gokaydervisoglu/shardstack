import { test } from 'node:test';
import assert from 'node:assert/strict';
import { autoShardCount, filesByProject, layoutShards, OWN_PROJECT_ID, planShards, selectFiles } from '../src/plan.mjs';

const t = (project, file, title) => ({ key: `${project}|${file}|${title}`, project, file, title });

test('layout gives every shard its own ports and project id', () => {
  const shards = layoutShards(3, 'abcd1234', { app: 3100, supabase: 24000, step: 10 });
  assert.deepEqual(shards.map((s) => s.web), [3101, 3102, 3103]);
  assert.equal(shards[1].supabase.api, 24021);
  assert.equal(shards[2].supabase.db, 24032);
  assert.ok(shards.every((s) => OWN_PROJECT_ID.test(s.projectId)));
  assert.throws(() => layoutShards(1, 'BAD', { app: 1, supabase: 1, step: 10 }));
});

test('auto shard count takes the tightest limit and never goes below one', () => {
  const shards = { max: 8, perShard: { ramGiB: 1.5, cpuThreads: 2.5, diskGiB: 0.6 }, reserve: { ramGiB: 4, diskGiB: 3 } };
  assert.equal(autoShardCount({ cpuThreads: 16, availableGiB: 10, freeGiB: 100 }, shards), 4);
  assert.equal(autoShardCount({ cpuThreads: 32, availableGiB: 64, freeGiB: 100 }, shards), 8);
  assert.equal(autoShardCount({ cpuThreads: 2, availableGiB: 2, freeGiB: 1 }, shards), 1);
  assert.equal(autoShardCount({ cpuThreads: 32, availableGiB: 64, freeGiB: 100, freeWatches: 12 }, shards), 2);
});

test('plan keeps a file together, balances by time and covers every test once', () => {
  const tests = [t('c', 'a.spec.ts', '1'), t('c', 'a.spec.ts', '2'), t('c', 'b.spec.ts', '1'), t('c', 'c.spec.ts', '1'), t('f', 'a.spec.ts', '1')];
  const timings = { 'c|a.spec.ts|1': 50000, 'c|a.spec.ts|2': 10000, 'c|b.spec.ts|1': 30000, 'c|c.spec.ts|1': 30000 };
  const plan = planShards(tests, timings, 2);
  const all = plan.shards.flatMap((s) => s.tests).sort();
  assert.deepEqual(all, tests.map((x) => x.key).sort());
  const shardOf = (key) => plan.shards.find((s) => s.tests.includes(key)).index;
  assert.equal(shardOf('c|a.spec.ts|1'), shardOf('c|a.spec.ts|2'));
  assert.equal(plan.untimed, 1);
  assert.equal(plan.estimateMs, 30000);
  assert.ok(Math.abs(plan.shards[0].ms - plan.shards[1].ms) <= 30000);
  assert.deepEqual(Object.keys(filesByProject(plan.shards[0])).length > 0, true);
});

test('selectFiles matches by stem, name or path and rejects unknown names', () => {
  const tests = [t('c', 'auth/login.spec.ts', 'x'), t('c', 'billing.spec.ts', 'y')];
  assert.equal(selectFiles(tests, ['login']).length, 1);
  assert.equal(selectFiles(tests, ['billing.spec.ts']).length, 1);
  assert.equal(selectFiles(tests, ['auth/login.spec.ts']).length, 1);
  assert.throws(() => selectFiles(tests, ['nope']), /nope/);
  assert.equal(selectFiles(tests, undefined).length, 2);
});
