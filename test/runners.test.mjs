import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { resolveConfig } from '../src/config.mjs';
import { checkEnv, checkFiles } from '../src/checks.mjs';
import { evaluate } from '../src/report.mjs';
import { suiteChecks } from '../src/commands/doctor.mjs';
import { getProvider } from '../src/providers/index.mjs';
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
    assert.equal(listed.rootDir, path.join(tmp, 'test'));
    assert.equal(listed.testDirs['node-test'], path.join(tmp, 'test'));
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
    assert.deepEqual(progress, { total: null, completed: 2, passed: 1, failed: 0, skipped: 1, flaky: 0, filesPlanned: 1, filesCompleted: 1 });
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

async function nodeCases(t, sources, args = []) {
  const root = mkdtempSync(path.join(os.tmpdir(), 'ss-cases-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const files = Object.keys(sources);
  for (const [name, source] of Object.entries(sources)) writeFileSync(path.join(root, name), source);
  const cfg = resolveConfig(root, {
    app: { framework: 'custom', build: null, start: null }, database: { provider: 'mysql' },
    runner: { type: 'node-test', dir: '.', args },
  });
  const result = await runShardTests(cfg, {
    shard: { index: 1 }, total: 1, runId: 'abcd1234', runDir: root, shardDir: root,
    files: { 'node-test': files }, env: process.env, values: {}, track: c => c,
    log: name => path.join(root, name + '.log'),
  });
  const verdict = allowedSkips => evaluate({
    planned: files.map(f => 'node-test|' + f + '|' + f), runId: 'abcd1234',
    shards: [{ index: 1, ...result }], skips: allowedSkips ? 'file' : 'reason', allowedSkips,
  });
  return { verdict, progress: JSON.parse(readFileSync(path.join(root, 'progress.json'))) };
}

test('mixed nested outcomes preserve case identity, TODO and skip policy (#12)', async t => {
  const { verdict, progress } = await nodeCases(t, { 'mix.mjs': `
    import { describe, it } from 'node:test';
    describe('suite', () => {
      it('same', () => {});
      it('same', {skip: 'local only'}, () => {});
      it.todo('future');
    });
    it('ok', () => {});
  ` });
  const v = verdict();
  assert.equal(v.exitCode, 0);
  assert.equal(v.counts.passed, 2);
  assert.equal(v.counts.skipped, 1);
  assert.equal(v.counts.todo, 1);
  assert.equal(progress.completed, 4);
  assert.equal(progress.todo, 1);
  assert.equal(v.skippedTests[0].reason, 'local only');
  assert.match(v.skippedTests[0].key, /suite › same#2$/);
  assert.equal(verdict({}).exitCode, 2);
  assert.equal(verdict({ [v.skippedTests[0].key]: 'approved' }).exitCode, 0);
  assert.equal(verdict({ 'node-test|mix.mjs|mix.mjs': 'legacy' }).exitCode, 0);
});

test('zero declarations or matches cannot pass via synthetic file event (#13)', async t => {
  const flag = process.versions.node.startsWith('22.') ? '--experimental-test-isolation=none' : '--test-isolation=none';
  for (const args of [[], [flag]]) {
    const broken = await nodeCases(t, { 'broken.mjs': 'const x = ;' }, args);
    assert.notEqual(broken.verdict().exitCode, 0);
    const empty = await nodeCases(t, { 'empty.mjs': '' }, args);
    assert.equal(empty.verdict().exitCode, 2);
    const filtered = await nodeCases(t, { 'a.mjs': "import test from 'node:test';test('a',()=>{})" }, [...args, '--test-name-pattern=zzz']);
    assert.equal(filtered.verdict().exitCode, 2);
    const mixed = await nodeCases(t, { 'a.mjs': "import test from 'node:test';test('a',()=>{})", 'b.mjs': "import test from 'node:test';test('b',()=>{})" }, [...args, '--test-name-pattern=^a$']);
    assert.equal(mixed.verdict().counts.passed, 1);
    assert.equal(mixed.verdict().exitCode, 2);
  }
});

test('node failure retains its sibling skip and reported cause (#12)', async t => {
  const { verdict } = await nodeCases(t, { 'a.mjs': "import test from 'node:test';test('oops',()=>{throw Error('boom')});test('skip',{skip:'known'},()=>{})" });
  assert.equal(verdict().counts.skipped, 1);
  assert.equal(verdict().exitCode, 1);
  assert.match(verdict().failures[0].error, /boom/);
  const only = await nodeCases(t, { 'a.mjs': "import test from 'node:test';test('skip',{skip:'known'},()=>{})" });
  assert.equal(only.verdict().exitCode, 0);
  const approved = await nodeCases(t, { 'a.mjs': "import test from 'node:test';test('skip',{skip:true},()=>{})" });
  assert.equal(approved.verdict({ 'node-test|a.mjs|case:skip': 'approved' }).exitCode, 0);
  assert.equal(approved.verdict().exitCode, 2);
});

test('doctor suiteChecks resolves test paths via rootDir and scans for hardcoded local addresses', async (t) => {
  const tmp = mkdtempSync(path.join(os.tmpdir(), 'ss-doctor-suite-'));
  t.after(() => rmSync(tmp, { recursive: true, force: true }));
  mkdirSync(path.join(tmp, 'test'), { recursive: true });
  writeFileSync(path.join(tmp, 'test', 'clean.test.mjs'), "import test from 'node:test'; test('ok', () => {});\n");
  writeFileSync(path.join(tmp, 'test', 'local.test.mjs'), "const url = 'http://127.0.0.1:3000/api'; export { url };\n");

  const cfg = resolveConfig(tmp, {
    app: { dir: '.', framework: 'custom', build: null, start: null },
    database: { provider: 'mariadb' },
    runner: { type: 'node-test', dir: 'test' },
  });
  const checks = await suiteChecks(cfg, getProvider('mariadb'), process.env);
  const suite = checks.find((c) => c.name === 'Suite');
  const specAddresses = checks.find((c) => c.name === 'Spec addresses');
  assert.equal(suite?.level, 'pass');
  assert.equal(specAddresses?.level, 'warn');
  assert.match(specAddresses?.detail ?? '', /127\.0\.0\.1:3000/);
});
