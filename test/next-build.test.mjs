import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, existsSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createBuildDir, removeBuilds, restoreNextEnv, shardTsconfig, snapshotNextEnv } from '../src/build.mjs';
import { BUILD_DIR_ENV, shardSettings, withShardBuild } from '../src/next.mjs';

test('withShardBuild leaves the config alone outside a run', () => {
  delete process.env[BUILD_DIR_ENV];
  const config = { reactStrictMode: true };
  assert.equal(withShardBuild(config), config);
});

test('a shard build dir gets its own distDir and tsconfig', async () => {
  const app = mkdtempSync(path.join(os.tmpdir(), 'ss-app-'));
  writeFileSync(path.join(app, 'tsconfig.json'), '{}');
  mkdirSync(path.join(app, 'src'));
  const dir = createBuildDir(app, 'abcd1234', { index: 2 });
  const tsconfig = JSON.parse(readFileSync(path.join(dir, 'tsconfig.json'), 'utf8'));
  assert.equal(tsconfig.extends, '../../../tsconfig.json');
  assert.ok(tsconfig.include.includes('../../../src/**/*.ts'));
  assert.deepEqual(shardSettings(dir, app), { distDir: '.shardstack-build/abcd1234/shard-2/next', tsconfigPath: '.shardstack-build/abcd1234/shard-2/tsconfig.json' });
  const cwd = process.cwd();
  process.chdir(app);
  process.env[BUILD_DIR_ENV] = dir;
  try {
    const out = await withShardBuild(async () => ({ typescript: { ignoreBuildErrors: true } }))('phase', {});
    assert.equal(out.distDir, '.shardstack-build/abcd1234/shard-2/next');
    assert.equal(out.typescript.ignoreBuildErrors, true);
  } finally { process.chdir(cwd); delete process.env[BUILD_DIR_ENV]; }
  assert.throws(() => shardSettings(app, app), /must be a directory under/);
  removeBuilds(app, 'abcd1234');
  assert.ok(!existsSync(path.join(app, '.shardstack-build')));
});

test('tsconfig skips build output and other shards', () => {
  const ts = JSON.parse(shardTsconfig([{ name: 'app', dir: true }, { name: 'node_modules', dir: true }, { name: '.shardstack-build', dir: true }, { name: 'middleware.ts', dir: false }]));
  assert.ok(ts.include.includes('../../../middleware.ts'));
  assert.ok(!ts.include.some((p) => p.includes('node_modules/**') || p.includes('.shardstack-build')));
});

test('next-env.d.ts is put back as it was', () => {
  const app = mkdtempSync(path.join(os.tmpdir(), 'ss-env-'));
  const snap = snapshotNextEnv(app);
  writeFileSync(path.join(app, 'next-env.d.ts'), 'changed');
  restoreNextEnv(snap);
  assert.ok(!existsSync(path.join(app, 'next-env.d.ts')));
  writeFileSync(path.join(app, 'next-env.d.ts'), 'original');
  const snap2 = snapshotNextEnv(app);
  writeFileSync(path.join(app, 'next-env.d.ts'), 'changed');
  restoreNextEnv(snap2);
  assert.equal(readFileSync(path.join(app, 'next-env.d.ts'), 'utf8'), 'original');
});
