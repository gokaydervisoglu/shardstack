import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync, spawn, spawnSync } from 'node:child_process';
import { existsSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import { once } from 'node:events';
import { createInterface } from 'node:readline';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { render } from '../src/commands/monitor.mjs';
import { createMonitor, snapshot } from '../src/monitor.mjs';
import { createStatus } from '../src/monitor-state.mjs';
import { memoryMiB, tree } from '../src/monitor-probes.mjs';
import Reporter from '../src/runners/progress.mjs';
import { registerRun, registryDir, writeJson } from '../src/state.mjs';

const cli = fileURLToPath(new URL('../bin/shardstack.mjs', import.meta.url));
function sandbox(t) {
  const dir = mkdtempSync(path.join(os.tmpdir(), 'ss-monitor-'));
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

const config = { database: { provider: 'mysql', password: 'SECRET' }, runner: { type: 'command' }, app: { start: null } };
const layout = [{ index: 1, projectId: 'ss_abcd1234_1', web: 3101, db: { port: 33101 }, services: { redis: 39001 } }];
const plan = [{ ms: 1234 }];

test('read-only CLI preserves stale and malformed records, filters cwd and tolerates older runs', t => {
  const root = sandbox(t);
  registerRun('abcd1234', root);
  const dead = path.join(registryDir(), 'dead1234.json');
  writeJson(dead, { runId: 'dead1234', root: root + '-other', pid: 2147483647 });
  const bad = path.join(registryDir(), 'bad.json');
  writeFileSync(bad, '{');
  const read = (...args) => JSON.parse(execFileSync(process.execPath, [cli, 'monitor', '--no-docker', '--json', ...args]));
  const frame = read();
  assert.equal(frame.runs.length, 2);
  assert.equal(frame.runs.find(r => !r.alive).state, 'stale');
  assert.equal(read('--cwd', root).runs[0].state, 'unknown');
  assert.equal(read('--run', 'dead1234').runs.length, 1);
  assert.ok(existsSync(dead) && existsSync(bad));
  assert.equal(spawnSync(process.execPath, [cli, 'monitor', '--interval', '249']).status, 2);
  assert.equal(spawnSync(process.execPath, [cli, 'monitor', '--json', '--jsonl']).status, 2);
});

test('status is private, optional, survives a bad read and yields a final cleanup frame', async t => {
  const root = sandbox(t);
  const unregister = registerRun('abcd1234', root, root);
  const status = createStatus(root, 'abcd1234', config, layout, plan);
  const read = createMonitor({ docker: false });
  status.phase('running');
  status.update(1, { state: 'testing' });
  const file = path.join(root, 'status.json');
  if (process.platform !== 'win32') assert.equal(statSync(file).mode & 0o777, 0o600);
  assert.doesNotMatch(readFileSync(file, 'utf8'), /SECRET/);
  const frame = await read();
  const shard = frame.runs[0].shards[0];
  assert.equal(shard.progress, null);
  assert.equal(shard.ports.app, undefined);
  assert.equal(shard.ports['services.redis'].port, 39001);
  assert.equal(shard.resources.dockerCpuPct, null);
  writeFileSync(file, '{');
  assert.equal((await read()).runs[0].shards[0].state, 'testing');
  status.phase('cleaning');
  status.update(1, { cleanup: 'incomplete', state: 'failed' });
  status.phase('finished');
  unregister();
  assert.match(render(await read()), /cleanup incomplete/);
  assert.equal((await read()).runs.length, 0);
  assert.doesNotThrow(() => createStatus(file, 'abcd1234', config, layout, plan).phase('running'));
});

test('filtered output detects other runs and foreign listeners, includes descendants and Docker once', () => {
  const rows = [{ pid: 13, parent: 12, cpu: 3, ram: 10 }, { pid: 12, parent: 11, cpu: 2, ram: 20 },
    { pid: 11, parent: 1, cpu: 1, ram: 5 }, { pid: 14, parent: 1, group: 11, cpu: 4, ram: 15 }];
  assert.equal(tree(rows, [11]).length, 4);
  const entries = ['abcd1234', 'abcd5678'].map(runId => ({
    runId, root: '/repo', runDir: '/unused', alive: true,
    data: { started: 0, shards: [{ index: 1, projectId: 'ss_' + runId + '_1', pids: { app: 11 }, ports: { db: 3000, app: runId === 'abcd1234' ? 3101 : 3102 } }] },
  }));
  const item = { ports: new Set([3000]), containers: 1, networks: 1, volumes: 0, expected: 1, stats: [{ cpu: 5, ram: 100 }] };
  const docker = new Map([['ss_abcd1234_1', item], ['ss_left1234_1', item]]);
  const opts = { rows, ports: new Map([[3101, { pid: 13 }]]), docker, run: 'abcd1234' };
  const frame = snapshot(entries, opts);
  assert.equal(frame.runs.length, 1);
  assert.equal(frame.staleLeftovers.containers, 1);
  const shard = frame.runs[0].shards[0];
  assert.equal(shard.resources.totalCpuPct, 15);
  assert.equal(shard.resources.totalRamMiB, 150);
  assert.equal(shard.ports.app.status, 'bound');
  assert.match(shard.ports.db.conflict, /abcd5678/);
  opts.ports.set(3101, { pid: 55 });
  assert.match(render(snapshot(entries, opts)), /pid 55/);
  assert.equal(memoryMiB('1.5GiB / 4GiB'), 1536);
  assert.equal(memoryMiB('--'), null);
});

test('Playwright progress replaces retries and ignores telemetry write failures', t => {
  const root = sandbox(t);
  const file = path.join(root, 'progress.json');
  process.env.SHARDSTACK_PROGRESS_FILE = file;
  const reporter = new Reporter();
  reporter.onBegin({}, { allTests: () => [1] });
  reporter.onTestEnd({ id: 'a', outcome: () => 'unexpected' });
  reporter.onTestEnd({ id: 'a', outcome: () => 'flaky' });
  reporter.onEnd();
  assert.deepEqual(JSON.parse(readFileSync(file)), { total: 1, completed: 1, passed: 0, failed: 0, skipped: 0, flaky: 1 });
  process.env.SHARDSTACK_PROGRESS_FILE = path.join(file, 'bad');
  assert.doesNotThrow(() => reporter.onBegin({}, { allTests: () => [] }));
});

test('stopping a JSONL observer leaves the registered process and files intact', { timeout: 6000 }, async t => {
  const root = sandbox(t);
  registerRun('abcd1234', root, root);
  const status = createStatus(root, 'abcd1234', config, layout, plan);
  status.phase('running');
  const child = spawn(process.execPath, [cli, 'monitor', '--jsonl', '--interval', '250', '--no-docker']);
  t.after(() => { if (child.exitCode === null) child.kill(); });
  const exit = once(child, 'exit');
  const stream = createInterface({ input: child.stdout });
  const frames = [];
  for await (const line of stream) {
    frames.push(JSON.parse(line));
    if (frames.length === 1) status.phase('cleaning');
    if (frames.length === 2) { child.kill('SIGTERM'); break; }
  }
  const [code] = await exit;
  if (process.platform !== 'win32') assert.equal(code, 0);
  assert.deepEqual(frames.map(f => f.runs[0].state), ['running', 'cleaning']);
  assert.ok(existsSync(path.join(registryDir(), 'abcd1234.json')));
  assert.ok(existsSync(path.join(root, 'status.json')));
});
