import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { resolveConfig } from '../src/config.mjs';
import { checkEnv, checkFiles } from '../src/checks.mjs';
import { discoverFiles, globToRegExp, listSuite } from '../src/runners/index.mjs';

test('runner defaults to playwright and preserves backwards compatibility (#5)', () => {
  const cfg = resolveConfig('/repo', {});
  assert.deepEqual(cfg.runner, { type: 'playwright' });
});

test('node-test and command runners validate cleanly and allow app.start: null on custom framework (#5)', () => {
  const nodeCfg = resolveConfig('/repo', {
    app: { dir: '.', framework: 'custom', build: null, start: null },
    database: { provider: 'mariadb' },
    runner: { type: 'node-test', dir: 'tests', pattern: '*.test.mjs', concurrency: 2 },
    env: { DATABASE_URL: '{db.url}' },
  });
  assert.equal(nodeCfg.runner.type, 'node-test');
  assert.equal(nodeCfg.runner.concurrency, 2);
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

  // Invalid runner types and missing command are rejected
  assert.throws(() => resolveConfig('/repo', { runner: { type: 'unknown' } }), /not supported/);
  assert.throws(() => resolveConfig('/repo', { runner: { type: 'command' } }), /runner\.command/);

  // Remote DB URL embedded in runner.command is rejected by checkEnv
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
