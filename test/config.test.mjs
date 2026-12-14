import { test } from 'node:test';
import assert from 'node:assert/strict';
import { DEFAULTS, defaultShardConfig, merge, resolveConfig, validate, ConfigError } from '../src/config.mjs';

test('defaults are valid', () => {
  assert.deepEqual(validate(structuredClone(DEFAULTS)), []);
});

test('merge replaces arrays and keeps untouched keys', () => {
  const out = merge({ a: { b: 1, c: [1, 2] }, d: 2 }, { a: { c: [3] } });
  assert.deepEqual(out, { a: { b: 1, c: [3] }, d: 2 });
});

test('start command must contain {port}', () => {
  assert.throws(() => resolveConfig('/repo', { app: { start: 'next start' } }), ConfigError);
});

test('app ports may not fall inside the Supabase blocks', () => {
  const problems = validate(merge(structuredClone(DEFAULTS), { ports: { app: 24015 } }));
  assert.ok(problems.some((p) => p.includes('overlaps')));
});

test('paths resolve against the root and the shard config sits next to the base config', () => {
  const c = resolveConfig('/repo', { app: { dir: 'web' }, playwright: { config: 'web/playwright.config.ts' } });
  assert.equal(c.paths.app, '/repo/web');
  assert.equal(c.paths.playwrightShardConfig, '/repo/web/playwright.shard.config.ts');
  assert.equal(c.paths.builds, '/repo/web/.shardstack-build');
  assert.equal(defaultShardConfig('e2e/playwright.config.mjs'), 'e2e/playwright.shard.config.mjs');
});
