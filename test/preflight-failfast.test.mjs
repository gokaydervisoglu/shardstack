import { test } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createBuildDir } from '../src/build.mjs';
import { runSharedPreflight } from '../src/commands/run.mjs';
import { resolveConfig } from '../src/config.mjs';
import { fillEnv, placeholders } from '../src/env.mjs';
import { BUILD_DIR_ENV, withShardBuild } from '../src/next.mjs';
import { layoutShards } from '../src/plan.mjs';
import { getProvider } from '../src/providers/index.mjs';
import { evaluate } from '../src/report.mjs';

test('failing shared preflight runs once, sanitizes diagnostics and returns PREFLIGHT_FAILED (#23)', async t => {
  const dir = mkdtempSync(path.join(os.tmpdir(), 'ss-preflight-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const counterFile = path.join(dir, 'count.txt');
  const logPath = path.join(dir, 'preflight.log');
  const children = new Set();

  const script = path.join(dir, 'check.mjs');
  writeFileSync(script, [
    "import { appendFileSync } from 'node:fs';",
    `appendFileSync(${JSON.stringify(counterFile)}, '1\\n');`,
    "console.error('TS2322 error with secret postgres://admin:topsecret@127.0.0.1:5432/db');",
    'process.exit(1);',
  ].join('\n'));
  const cmd = `${JSON.stringify(process.execPath)} ${JSON.stringify(script)}`;
  const result = await runSharedPreflight([cmd, 'echo should-not-run'], {
    cwd: dir,
    env: process.env,
    logPath,
    children,
    signal: new AbortController().signal,
  });

  assert.equal(result.code, 'PREFLIGHT_FAILED');
  assert.match(result.detail, /TS2322/);
  assert.doesNotMatch(result.detail, /topsecret/, 'credentials must be redacted from preflight diagnostics');
  assert.match(result.detail, /postgres:\/\/\*\*\*@127\.0\.0\.1:5432\/db/);
  assert.equal(readFileSync(counterFile, 'utf8').trim().split('\n').length, 1, 'preflight executed exactly once');
  assert.equal(children.size, 0);

  // Verdict with PREFLIGHT_FAILED produces exitCode 2 and preserves root cause.
  const verdict = evaluate({
    planned: ['p|a.spec.ts|t1', 'p|b.spec.ts|t2'],
    runId: 'pref0001',
    fatalError: result,
    shards: [],
    skips: 'reason',
    sourceStart: { hash: 'h1' },
    sourceEnd: { hash: 'h1' },
  });
  assert.equal(verdict.exitCode, 2);
  assert.equal(verdict.problems[0].code, 'PREFLIGHT_FAILED');
});

test('evaluate distinguishes first setup failure from cancelled sibling shards while allowing ordinary test failures (#23)', () => {
  // 1. Setup fail-fast: shard 1 fails setup, shard 2 and 3 are cancelled siblings.
  const setupVerdict = evaluate({
    planned: ['p|a.spec.ts|t1', 'p|b.spec.ts|t2', 'p|c.spec.ts|t3'],
    runId: 'ffst0001',
    shards: [
      { index: 1, report: null, exitCode: null, setupError: 'app build failed (exit 1)', cancelled: false },
      { index: 2, report: null, exitCode: null, setupError: null, cancelled: true, cancelledBy: 1 },
      { index: 3, report: null, exitCode: null, setupError: null, cancelled: true, cancelledBy: 1 },
    ],
    skips: 'reason',
    sourceStart: { hash: 'h1' },
    sourceEnd: { hash: 'h1' },
  });
  assert.equal(setupVerdict.exitCode, 2);
  const setupFailed = setupVerdict.problems.filter((p) => p.code === 'SHARD_SETUP_FAILED');
  const setupCancelled = setupVerdict.problems.filter((p) => p.code === 'SHARD_SETUP_CANCELLED');
  assert.equal(setupFailed.length, 1);
  assert.equal(setupFailed[0].shard, 1);
  assert.match(setupFailed[0].detail, /app build failed/);
  assert.deepEqual(setupCancelled.map((p) => p.shard), [2, 3]);
  assert.match(setupCancelled[0].detail, /cancelled after shard 1 setup failed/);
  assert.ok(!setupVerdict.problems.some((p) => p.code === 'SHARD_NO_REPORT'));

  // 2. Ordinary assertion failure on shard 1 does NOT cancel shard 2; exit code is 1 (not 2).
  const makeReport = (shard, file, title, status) => ({
    config: { metadata: { shardstack: { runId: 'norm0001', shard } } },
    suites: [{
      file,
      specs: [{
        file,
        title,
        tests: [{ projectName: 'p', status, results: [{ status: status === 'expected' ? 'passed' : 'failed', duration: 25 }] }],
      }],
    }],
  });
  const testFailVerdict = evaluate({
    planned: ['p|a.spec.ts|t1', 'p|b.spec.ts|t2'],
    runId: 'norm0001',
    shards: [
      { index: 1, report: makeReport(1, 'a.spec.ts', 't1', 'unexpected'), exitCode: 1, setupError: null, cancelled: false },
      { index: 2, report: makeReport(2, 'b.spec.ts', 't2', 'expected'), exitCode: 0, setupError: null, cancelled: false },
    ],
    skips: 'reason',
    sourceStart: { hash: 'h1' },
    sourceEnd: { hash: 'h1' },
  });
  assert.equal(testFailVerdict.exitCode, 1);
  assert.equal(testFailVerdict.counts.passed, 1);
  assert.equal(testFailVerdict.counts.failed, 1);
  assert.equal(testFailVerdict.problems.length, 0);
});

test('two Next.js shards receive distinct build directories and public endpoints; custom build: null stays intact (#23)', t => {
  const dir = mkdtempSync(path.join(os.tmpdir(), 'ss-next2-'));
  const oldCwd = process.cwd();
  const oldEnv = process.env[BUILD_DIR_ENV];
  t.after(() => {
    process.chdir(oldCwd);
    if (oldEnv === undefined) delete process.env[BUILD_DIR_ENV];
    else process.env[BUILD_DIR_ENV] = oldEnv;
    rmSync(dir, { recursive: true, force: true });
  });
  writeFileSync(path.join(dir, 'tsconfig.json'), '{}');

  const cfg = resolveConfig(dir, {
    app: { framework: 'next' },
    database: { provider: 'supabase' },
    env: {
      NEXT_PUBLIC_APP_URL: '{app.url}',
      NEXT_PUBLIC_SUPABASE_URL: '{supabase.url}',
    },
  });
  assert.equal(cfg.failFastSetup, true);
  assert.equal(cfg.shards.setupConcurrency, null);

  const provider = getProvider('supabase');
  const layout = layoutShards(2, 'next0001', cfg.ports, provider);
  const dirs = layout.map((sh) => createBuildDir(dir, 'next0001', sh));
  assert.notEqual(dirs[0], dirs[1]);

  process.chdir(dir);
  const resolvedConfigs = dirs.map((d) => {
    process.env[BUILD_DIR_ENV] = d;
    return withShardBuild({ reactStrictMode: true });
  });
  assert.notEqual(resolvedConfigs[0].distDir, resolvedConfigs[1].distDir);
  assert.match(resolvedConfigs[0].distDir, /shard-1\/next$/);
  assert.match(resolvedConfigs[1].distDir, /shard-2\/next$/);

  const envs = layout.map((sh) => fillEnv(cfg.env, placeholders(sh, provider.dryCredentials(sh, cfg), { runId: 'next0001', total: 2 }, provider, cfg)));
  assert.notEqual(envs[0].NEXT_PUBLIC_APP_URL, envs[1].NEXT_PUBLIC_APP_URL);
  assert.notEqual(envs[0].NEXT_PUBLIC_SUPABASE_URL, envs[1].NEXT_PUBLIC_SUPABASE_URL);

  // Custom build: null mode stays supported and validates cleanly with preflight & setupConcurrency.
  const customCfg = resolveConfig(dir, {
    app: { framework: 'custom', build: null, start: 'node s.mjs --port {port}' },
    database: { provider: 'mariadb' },
    preflight: 'npx tsc --noEmit',
    shards: { setupConcurrency: 2 },
  });
  assert.equal(customCfg.app.build, null);
  assert.equal(customCfg.preflight, 'npx tsc --noEmit');
  assert.equal(customCfg.shards.setupConcurrency, 2);
  assert.equal(existsSync(path.join(dir, '.shardstack-build/custom01')), false);
});
