import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { render } from '../src/commands/monitor.mjs';
import { resolveConfig } from '../src/config.mjs';
import { resolveDisplayNames, snapshot } from '../src/monitor.mjs';
import { screen } from '../src/monitor-screen.mjs';
import { createStatus } from '../src/monitor-state.mjs';
import { runShardTests } from '../src/runners/index.mjs';
import { progressWriter } from '../src/runners/progress.mjs';
import { registerRun } from '../src/state.mjs';

const cli = fileURLToPath(new URL('../bin/shardstack.mjs', import.meta.url));

function sandbox(t) {
  const dir = mkdtempSync(path.join(os.tmpdir(), 'ss-mon060-'));
  const old = { ...process.env };
  process.env.TMPDIR = process.env.TEMP = process.env.TMP = dir;
  t.after(() => {
    for (const name of ['TMPDIR', 'TEMP', 'TMP', 'SHARDSTACK_PROGRESS_FILE']) {
      if (old[name] === undefined) delete process.env[name];
      else process.env[name] = old[name];
    }
    rmSync(dir, { recursive: true, force: true });
  });
  return dir;
}

test('node-test progress tracks completed files separately from observed tests without mixing units or double-counting (#28)', async t => {
  const dir = sandbox(t);
  const progressFile = path.join(dir, 'progress.json');
  process.env.SHARDSTACK_PROGRESS_FILE = progressFile;

  // progressWriter never double-counts a file and preserves total: null.
  const writer = progressWriter(null, { filesPlanned: 3 });
  writer.record('passed');
  writer.record('passed');
  writer.record('skipped');
  writer.completeFile('a.test.mjs');
  writer.completeFile('a.test.mjs'); // duplicate ignored!
  writer.flush();
  assert.deepEqual(JSON.parse(readFileSync(progressFile, 'utf8')), {
    total: null, completed: 3, passed: 2, failed: 0, skipped: 1, flaky: 0, filesPlanned: 3, filesCompleted: 1,
  });

  // Real node:test execution with multiple tests per file, nested cases, skipped tests, and parallel files.
  const testDir = path.join(dir, 'tests');
  const shardDir = path.join(dir, 'shard-1');
  mkdirSync(testDir, { recursive: true });
  mkdirSync(shardDir, { recursive: true });
  writeFileSync(path.join(testDir, 'a.test.mjs'), `
    import { test, describe } from 'node:test';
    describe('grp', () => { test('t1', () => {}); test('t2', { skip: 'known' }, () => {}); });
  `);
  writeFileSync(path.join(testDir, 'b.test.mjs'), `
    import { test } from 'node:test';
    test('t3', () => {}); test('t4', () => { throw new Error('fail'); });
  `);
  const cfg = resolveConfig(dir, {
    app: { framework: 'custom', build: null, start: null },
    database: { provider: 'mariadb' },
    runner: { type: 'node-test', dir: 'tests', concurrency: 2 },
  });
  await runShardTests(cfg, {
    shard: { index: 1, projectId: 'ss_prog0001_1' }, total: 1, runId: 'prog0001', runDir: dir, shardDir,
    files: { 'node-test': ['a.test.mjs', 'b.test.mjs'] }, appUrl: 'http://127.0.0.1:3101', env: process.env,
    values: {}, shardContext: {}, track: (c) => c, log: (n) => path.join(shardDir, `${n}.log`),
  });
  const p = JSON.parse(readFileSync(path.join(shardDir, 'progress.json'), 'utf8'));
  assert.equal(p.total, null);
  assert.equal(p.filesPlanned, 2);
  assert.equal(p.filesCompleted, 2);
  assert.equal(p.completed, 4);
  assert.equal(p.passed, 2);
  assert.equal(p.failed, 1);
  assert.equal(p.skipped, 1);

  // Monitor renders file progress and observed tests separately across shards in both render() and screen().
  const shard2Dir = path.join(dir, 'shard-2');
  mkdirSync(shard2Dir, { recursive: true });
  writeFileSync(path.join(shard2Dir, 'progress.json'), JSON.stringify({
    total: null, completed: 5, passed: 5, failed: 0, skipped: 0, flaky: 0, filesPlanned: 3, filesCompleted: 1,
  }));
  const entries = [{
    runId: 'prog0001', root: dir, runDir: dir, pid: process.pid, alive: true, startedAt: new Date().toISOString(),
    data: {
      started: Date.now() - 2000, state: 'running', provider: 'mariadb', runner: 'node-test',
      shards: [
        { index: 1, projectId: 'ss_prog0001_1', state: 'testing', plannedMs: 5000, pids: {}, ports: { db: 33101 }, cleanup: 'idle' },
        { index: 2, projectId: 'ss_prog0001_2', state: 'testing', plannedMs: 5000, pids: {}, ports: { db: 33102 }, cleanup: 'idle' },
      ],
    },
  }];
  const frame = snapshot(entries, { rows: null, ports: null, docker: null });
  const rendered = render(frame);
  const interactive = screen(frame, { width: 100, height: 24, color: false }).lines.join('\n');
  assert.match(rendered, /3\/5 files \(9 tests\)/);
  assert.match(rendered, /1\/3f 5t/);
  assert.match(interactive, /3\/5 files \(9 tests\)/);
  assert.match(interactive, /1\/3f 5t/);
});

test('stable project display names distinguish nested roots, strip control chars and never affect filtering (#29)', t => {
  const dir = sandbox(t);
  const rootA = path.join(dir, 'project-alpha/tests');
  const rootB = path.join(dir, 'project-beta/tests');
  const rootC = path.join(dir, 'project-gamma/tests');
  mkdirSync(rootA, { recursive: true });
  mkdirSync(rootB, { recursive: true });
  mkdirSync(rootC, { recursive: true });

  // 1. Two roots with the same basename ("tests") are automatically disambiguated when `name` is absent.
  const names = resolveDisplayNames([
    { runId: 'aaaa0001', root: rootA },
    { runId: 'bbbb0002', root: rootB },
    { runId: 'cccc0003', root: rootC, data: { projectName: 'Billing \x1b[31mAPI\x07\nService' } },
  ]);
  assert.equal(names.get('aaaa0001'), 'project-alpha/tests');
  assert.equal(names.get('bbbb0002'), 'project-beta/tests');
  assert.equal(names.get('cccc0003'), 'Billing [31mAPI Service');

  // 2. Configured name + long name + control-character safety in monitor CLI (--json, --once) and screen().
  // Put an executable bomb in shardstack.config.mjs to prove monitor NEVER executes project config!
  writeFileSync(path.join(rootA, 'shardstack.config.mjs'), 'throw new Error("MONITOR MUST NEVER LOAD CONFIG");');
  const cfgC = resolveConfig(rootC, {
    name: 'Very-Long-Workspace-Display-Name-' + 'x'.repeat(60),
    app: { framework: 'custom', build: null, start: null },
    database: { provider: 'mariadb' },
  });
  assert.ok(cfgC.name.length <= 120);
  assert.throws(() => resolveConfig(rootC, { name: 'a'.repeat(121) }), /at most 120/);

  registerRun('aaaa0001', rootA, rootA);
  registerRun('bbbb0002', rootB, rootB);
  registerRun('cccc0003', rootC, rootC, { projectName: 'Custom\x1b[2JName' });
  const statusC = createStatus(rootC, 'cccc0003', { ...cfgC, name: 'Custom\x1b[2JName' }, [{ index: 1, projectId: 'ss_cccc0003_1', web: 3101, db: { port: 33101 } }], [{ ms: 100 }]);
  statusC.phase('running');

  const frame = JSON.parse(execFileSync(process.execPath, [cli, 'monitor', '--no-docker', '--json'], { env: process.env }));
  assert.equal(frame.runs.find((r) => r.runId === 'aaaa0001').projectName, 'project-alpha/tests');
  assert.equal(frame.runs.find((r) => r.runId === 'bbbb0002').projectName, 'project-beta/tests');
  assert.equal(frame.runs.find((r) => r.runId === 'cccc0003').projectName, 'Custom [2JName');

  // --cwd still filters by canonical root path, NOT display name.
  const filtered = JSON.parse(execFileSync(process.execPath, [cli, 'monitor', '--no-docker', '--json', '--cwd', rootC], { env: process.env }));
  assert.equal(filtered.runs.length, 1);
  assert.equal(filtered.runs[0].runId, 'cccc0003');

  const text = render(frame);
  assert.match(text, /project-alpha\/tests/);
  assert.match(text, /project-beta\/tests/);
  assert.doesNotMatch(text, /\x1b/);
  const tui = screen(frame, { width: 80, height: 24, color: false }).lines.join('\n');
  assert.match(tui, /project-alpha\/tests/);
  assert.match(tui, /project-beta\/tests/);
  assert.doesNotMatch(tui, /\x1b/);
});
