import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { resolveConfig } from '../src/config.mjs';
import { checkEnv, checkFiles } from '../src/checks.mjs';
import { evaluate } from '../src/report.mjs';
import { discoverFiles, globToRegExp, listSuite, runShardTests } from '../src/runners/index.mjs';

test('runner defaults to playwright and preserves backwards compatibility (#5)', () => {
  const cfg = resolveConfig('/repo', {});
  assert.deepEqual(cfg.runner, { type: 'playwright' });
});

test('node-test and command runners validate cleanly, preserve concurrency: null, and block reserved flags (#5)', () => {
  const nodeCfg = resolveConfig('/repo', {
    app: { dir: '.', framework: 'custom', build: null, start: null },
    database: { provider: 'mariadb' },
    runner: { type: 'node-test', dir: 'tests', pattern: '*.test.mjs', concurrency: null },
    env: { DATABASE_URL: '{db.url}' },
  });
  assert.equal(nodeCfg.runner.type, 'node-test');
  assert.equal(nodeCfg.runner.concurrency, null);
  assert.equal(checkEnv(nodeCfg).level, 'pass');

  const cmdCfg = resolveConfig('/repo', {
    app: { dir: '.', framework: 'custom', build: null, start: null },
    database: { provider: 'mariadb' },
    runner: { type: 'command', command: 'node --test {files}', dir: 'tests' },
    env: { DATABASE_URL: '{db.url}' },
  });
  assert.equal(cmdCfg.runner.type, 'command');
  assert.equal(checkEnv(cmdCfg).level, 'pass');

  // app.start: null is forbidden on framework: 'next'
  assert.throws(() => resolveConfig('/repo', {
    app: { dir: '.', framework: 'next', start: null },
    runner: { type: 'node-test' },
  }), /app\.start may only be null/);

  // Reserved harness flags in runner.args are rejected
  assert.throws(() => resolveConfig('/repo', {
    app: { dir: '.', framework: 'custom', build: null, start: null },
    runner: { type: 'node-test', args: ['--test-reporter=tap'] },
  }), /harness-controlled flag/);

  assert.throws(() => resolveConfig('/repo', { runner: { type: 'unknown' } }), /not supported/);
  assert.throws(() => resolveConfig('/repo', { runner: { type: 'command' } }), /runner\.command/);

  // Remote DB URL embedded in runner.command or runner.args is rejected by checkEnv
  const unsafeCmd = resolveConfig('/repo', {
    app: { dir: '.', framework: 'custom', build: null, start: null },
    database: { provider: 'mariadb' },
    runner: { type: 'command', command: 'node run.mjs mysql://u:p@prod.db.example.com:3306/app' },
  });
  assert.equal(checkEnv(unsafeCmd).level, 'fail');
});

test('discoverFiles and listSuite find matching files deterministically without Playwright (#5)', async () => {
  const tmp = mkdtempSync(path.join(os.tmpdir(), 'ss-runner-test-'));
  try {
    mkdirSync(path.join(tmp, 'test', 'nested'), { recursive: true });
    mkdirSync(path.join(tmp, 'test', 'node_modules'), { recursive: true });
    writeFileSync(path.join(tmp, 'test', 'a.test.mjs'), 'export {};\n');
    writeFileSync(path.join(tmp, 'test', 'nested', 'b.test.mjs'), 'export {};\n');
    writeFileSync(path.join(tmp, 'test', 'helper.mjs'), 'export {};\n');
    writeFileSync(path.join(tmp, 'test', 'node_modules', 'ignored.test.mjs'), 'export {};\n');

    assert.equal(globToRegExp('*.test.*').test('a.test.mjs'), true);
    assert.equal(globToRegExp('*.test.*').test('helper.mjs'), false);
    assert.deepEqual(discoverFiles(path.join(tmp, 'test'), '*.test.*'), ['a.test.mjs', 'nested/b.test.mjs']);

    const cfg = resolveConfig(tmp, {
      app: { dir: '.', framework: 'custom', build: null, start: null },
      database: { provider: 'mariadb' },
      runner: { type: 'node-test', dir: 'test' },
    });
    const fileChecks = checkFiles(cfg);
    assert.ok(fileChecks.some((c) => c.name === 'Test runner' && c.level === 'pass'));
    assert.ok(fileChecks.some((c) => c.name === 'Test directory' && c.level === 'pass'));
    assert.ok(!fileChecks.some((c) => c.name === 'Playwright'));

    const listed = await listSuite(cfg, { pwSearchDirs: [tmp], env: process.env });
    assert.deepEqual(listed.tests.map((t) => t.key), [
      'node-test|a.test.mjs|a.test.mjs',
      'node-test|nested/b.test.mjs|nested/b.test.mjs',
    ]);
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }
});

test('node-test reporter catches failures, mixed pass+unreasoned skips, and syntax errors end-to-end (#5)', async () => {
  const tmp = mkdtempSync(path.join(os.tmpdir(), 'ss-nodetest-int-'));
  const shardDir = path.join(tmp, 'out');
  mkdirSync(path.join(tmp, 'tests'), { recursive: true });
  mkdirSync(shardDir, { recursive: true });
  const track = (c) => c;
  const log = (name) => path.join(shardDir, `${name}.log`);
  try {
    writeFileSync(path.join(tmp, 'tests', 'pass.test.mjs'), `import { test } from 'node:test'; test('ok', () => {});\n`);
    writeFileSync(path.join(tmp, 'tests', 'mixed-skip.test.mjs'),
      `import { test } from 'node:test'; test('ok', () => {}); test('bad skip', { skip: true }, () => {});\n`);
    writeFileSync(path.join(tmp, 'tests', 'fail.test.mjs'),
      `import { test } from 'node:test'; test('boom', () => { throw new Error('expected failure'); });\n`);

    const cfg = resolveConfig(tmp, {
      app: { dir: '.', framework: 'custom', build: null, start: null },
      database: { provider: 'mariadb' },
      runner: { type: 'node-test', dir: 'tests' },
    });

    // 1. Passing file -> exit 0 green
    const rPass = await runShardTests(cfg, {
      shard: { index: 1 }, total: 1, runId: 'abcd1234', runDir: shardDir, shardDir,
      files: { 'node-test': ['pass.test.mjs'] }, appUrl: 'http://127.0.0.1:3101', env: process.env,
      pwSearchDirs: [tmp], values: {}, shardContext: {}, track, log,
    });
    const vPass = evaluate({
      planned: ['node-test|pass.test.mjs|pass.test.mjs'], runId: 'abcd1234',
      shards: [{ index: 1, ...rPass }], skips: 'reason', sourceStart: null, sourceEnd: null,
    });
    assert.equal(vPass.exitCode, 0);

    // 2. Mixed pass + unreasoned skip in the same file -> MUST fail with TEST_SKIPPED_WITHOUT_REASON (exit 2)
    const rSkip = await runShardTests(cfg, {
      shard: { index: 1 }, total: 1, runId: 'abcd1234', runDir: shardDir, shardDir,
      files: { 'node-test': ['mixed-skip.test.mjs'] }, appUrl: 'http://127.0.0.1:3101', env: process.env,
      pwSearchDirs: [tmp], values: {}, shardContext: {}, track, log,
    });
    const progress = JSON.parse(readFileSync(path.join(shardDir, 'progress.json'), 'utf8'));
    assert.deepEqual(progress, { total: null, completed: 2, passed: 1, failed: 0, skipped: 1, flaky: 0 });
    const vSkip = evaluate({
      planned: ['node-test|mixed-skip.test.mjs|mixed-skip.test.mjs'], runId: 'abcd1234',
      shards: [{ index: 1, ...rSkip }], skips: 'reason', sourceStart: null, sourceEnd: null,
    });
    assert.equal(vSkip.exitCode, 2);
    assert.ok(vSkip.problems.some((p) => p.code === 'TEST_SKIPPED_WITHOUT_REASON'));

    // 3. Failing test -> exit 1
    const rFail = await runShardTests(cfg, {
      shard: { index: 1 }, total: 1, runId: 'abcd1234', runDir: shardDir, shardDir,
      files: { 'node-test': ['fail.test.mjs'] }, appUrl: 'http://127.0.0.1:3101', env: process.env,
      pwSearchDirs: [tmp], values: {}, shardContext: {}, track, log,
    });
    const vFail = evaluate({
      planned: ['node-test|fail.test.mjs|fail.test.mjs'], runId: 'abcd1234',
      shards: [{ index: 1, ...rFail }], skips: 'reason', sourceStart: null, sourceEnd: null,
    });
    assert.equal(vFail.exitCode, 1);

    // 4. H5: Nonzero exit code with all-passing report MUST NOT be green (exit 2 SHARD_NONZERO_EXIT)
    const vNonzero = evaluate({
      planned: ['node-test|pass.test.mjs|pass.test.mjs'], runId: 'abcd1234',
      shards: [{ index: 1, report: rPass.report, exitCode: 1, setupError: null }],
      skips: 'reason', sourceStart: null, sourceEnd: null,
    });
    assert.equal(vNonzero.exitCode, 2);
    assert.ok(vNonzero.problems.some((p) => p.code === 'SHARD_NONZERO_EXIT'));
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }
});

test('command runner writes manifest file and redacts secrets from failure tails (#5)', async () => {
  const tmp = mkdtempSync(path.join(os.tmpdir(), 'ss-cmd-int-'));
  const shardDir = path.join(tmp, 'out');
  mkdirSync(path.join(tmp, 'specs'), { recursive: true });
  mkdirSync(shardDir, { recursive: true });
  writeFileSync(path.join(tmp, 'specs', 'a.test.mjs'), 'export {};\n');
  const track = (c) => c;
  const log = (name) => path.join(shardDir, `${name}.log`);
  try {
    const cfg = resolveConfig(tmp, {
      app: { dir: '.', framework: 'custom', build: null, start: null },
      database: { provider: 'mariadb' },
      runner: { type: 'command', command: 'node -e "const fs=require(\'fs\'); console.error(\'leaked: SUPERSECRET123 \' + fs.readFileSync(process.env.SHARDSTACK_FILES_FILE,\'utf8\').trim()); process.exit(1)"', dir: 'specs' },
    });
    const r = await runShardTests(cfg, {
      shard: { index: 1 }, total: 1, runId: 'abcd1234', runDir: shardDir, shardDir,
      files: { command: ['a.test.mjs'] }, appUrl: 'http://127.0.0.1:3101', env: process.env,
      pwSearchDirs: [tmp], values: {}, shardContext: {}, track, log, secrets: ['SUPERSECRET123'],
    });
    assert.equal(r.exitCode, 1);
    const errMsg = r.report.suites[0].specs[0].tests[0].results[0].error.message;
    assert.ok(!errMsg.includes('SUPERSECRET123'));
    assert.ok(errMsg.includes('***'));
    assert.ok(errMsg.includes('a.test.mjs'));
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }
});
