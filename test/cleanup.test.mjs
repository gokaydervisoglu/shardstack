import { test } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { evaluate } from '../src/report.mjs';
import { ownerId } from '../src/state.mjs';
import { resolveConfig } from '../src/config.mjs';
import * as supabase from '../src/supabase.mjs';
import * as run from '../src/commands/run.mjs';

test('stale Supabase deletion needs a private dead-owner claim and a fresh check (#16)', t => {
  assert.equal(typeof supabase.claimStack, 'function');
  const projectId = 'ss_abcd1234_1';
  const dir = mkdtempSync(path.join(os.tmpdir(), 'ss-owner-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const deleted = [];
  const docker = args => {
    if (args.includes('rm')) { deleted.push(args.at(-1)); return ''; }
    if (args[0] === 'info') return 'engine';
    if (args[0] === 'ps') return `cid\t${projectId}\nother\tss_zzzzzzzz_1\n`;
    if (args[0] === 'volume') return `vol\t${projectId}\n`;
    if (args[0] === 'network') return `${projectId}_net\tsupabase\n`;
    throw Error('unexpected mock operation');
  };
  const ctx = { dir, docker, live: () => new Set() };
  const discover = () => supabase.findStale(new Set(), ctx);
  assert.deepEqual(discover().containers, []);
  const file = supabase.claimStack(projectId, ctx);
  assert.deepEqual(discover().containers, []);
  const record = { owner: ownerId(), pid: 999999999, projectId, engine: 'engine' };
  const set = value => writeFileSync(file, JSON.stringify(value));
  for (const data of [{}, { ...record, owner: 'other' }, { ...record, engine: 'other' }, { ...record, pid: 0 }]) {
    set(data);
    assert.deepEqual(discover().containers, []);
  }
  set(record);
  const found = discover();
  assert.deepEqual(found.containers, ['cid']);
  assert.deepEqual(found.volumes, ['vol']);
  assert.deepEqual(found.networks, [projectId + '_net']);
  assert.ok(found.errors.length);
  assert.deepEqual(supabase.findStale(new Set(['abcd1234']), ctx).containers, []);
  assert.deepEqual(supabase.findStale(new Set(), { ...ctx, dir: path.join(dir, 'other') }).containers, []);
  set({ ...record, pid: process.pid });
  supabase.removeStale(found, ctx);
  assert.deepEqual(deleted, []);
  set(record);
  supabase.removeStale(found, ctx);
  assert.deepEqual(deleted, ['cid', 'vol', projectId + '_net']);
  assert.equal(existsSync(file), false);
  assert.deepEqual(discover().containers, []);
});

test('cleanup failure is independent of telemetry, preserves failures and tries both steps (#18)', async () => {
  assert.equal(resolveConfig('/repo', {}).strictCleanup, true);
  assert.throws(() => resolveConfig('/repo', { strictCleanup: 'false' }), /strictCleanup/);
  for (const step of ['provider', 'sidecar', 'none']) {
    let removed = false;
    const failed = await run.cleanupStacks([{ shard: { index: 1 } }], {
      stopServices: () => { if (step === 'sidecar') throw Error('sensitive'); return []; },
      remove: async () => { removed = true; if (step === 'provider') throw Error('sensitive'); },
      update: () => {},
    });
    assert.equal(removed, true);
    assert.deepEqual(failed, step === 'none' ? [] : [1]);
    for (const status of ['unexpected', 'expected']) {
      const input = { cleanupFailed: failed, planned: ['p|f|t'], shards: [{ index: 1,
        report: { suites: [{ specs: [{ title: 't', file: 'f', tests: [{ projectName: 'p', status, results: [{}] }] }] }] } }] };
      const v = evaluate(input);
      const code = status === 'unexpected' ? 1 : 0;
      assert.equal(v.exitCode, failed.length ? 2 : code);
      assert.equal(v.failures.length, code);
      assert.doesNotMatch(JSON.stringify(v), /sensitive/);
      assert.equal(evaluate({ ...input, strictCleanup: false }).exitCode, code);
    }
  }
  assert.deepEqual(await run.cleanupStacks([], {}), []);
});
