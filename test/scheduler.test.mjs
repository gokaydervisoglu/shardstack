import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync, spawn } from 'node:child_process';
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { resolveConfig } from '../src/config.mjs';
import { render } from '../src/commands/monitor.mjs';
import { screen } from '../src/monitor-screen.mjs';
import { createStatus } from '../src/monitor-state.mjs';
import { getProvider } from '../src/providers/index.mjs';
import { admitRun, inspectSchedulerState, resolveSchedulerScope, SchedulerTimeoutError, withSchedulerState } from '../src/scheduler.mjs';
import { registerRun } from '../src/state.mjs';

const cli = fileURLToPath(new URL('../bin/shardstack.mjs', import.meta.url));
const schedulerModUrl = new URL('../src/scheduler.mjs', import.meta.url).href;
const configModUrl = new URL('../src/config.mjs', import.meta.url).href;
const providersModUrl = new URL('../src/providers/index.mjs', import.meta.url).href;

function sandbox(t) {
  const dir = mkdtempSync(path.join(os.tmpdir(), 'ss-sched-'));
  const old = { ...process.env };
  process.env.TMPDIR = process.env.TEMP = process.env.TMP = dir;
  t.after(() => {
    for (const k of ['TMPDIR', 'TEMP', 'TMP']) {
      if (old[k] === undefined) delete process.env[k];
      else process.env[k] = old[k];
    }
    rmSync(dir, { recursive: true, force: true });
  });
  return dir;
}

test('two different roots starting simultaneously in exclusive mode admit only one at a time (#21)', { timeout: 10000 }, async t => {
  const dir = sandbox(t);
  const scopeDir = path.join(dir, 'scope-excl');
  const logFile = path.join(dir, 'events.jsonl');

  const worker = `
    import { appendFileSync } from 'node:fs';
    import { resolveConfig } from ${JSON.stringify(configModUrl)};
    import { getProvider } from ${JSON.stringify(providersModUrl)};
    import { admitRun } from ${JSON.stringify(schedulerModUrl)};
    const [runId, root] = process.argv.slice(1);
    const config = resolveConfig(root, {
      app: { framework: 'custom', build: null, start: null },
      database: { provider: 'mariadb' },
      scheduler: { mode: 'exclusive', waitTimeoutSec: 5, pollIntervalMs: 25 },
    });
    const provider = getProvider('mariadb');
    const admitted = await admitRun({
      runId, root, config, provider, requestedShards: 1, groups: 1,
      hostProbe: { cpuThreads: 8, availableGiB: 16, freeGiB: 50, freeWatches: 64, capacity: 4 },
      scope: { scopeId: 'excl', scopeDir: ${JSON.stringify(scopeDir)} },
      checkFree: async () => {},
    });
    appendFileSync(${JSON.stringify(logFile)}, JSON.stringify({ runId, event: 'enter', ts: Date.now() }) + '\\n');
    await new Promise(r => setTimeout(r, 200));
    appendFileSync(${JSON.stringify(logFile)}, JSON.stringify({ runId, event: 'leave', ts: Date.now() }) + '\\n');
    admitted.release();
  `;

  const spawnWorker = (runId, root) => new Promise((resolve, reject) => {
    const child = spawn(process.execPath, ['--input-type=module', '-e', worker, runId, root], { env: process.env, stdio: ['ignore', 'pipe', 'pipe'] });
    let err = '';
    child.stderr.on('data', (d) => { err += d; });
    child.once('close', (code) => (code === 0 ? resolve() : reject(new Error(`worker ${runId} exit ${code}: ${err}`))));
  });

  await Promise.all([
    spawnWorker('run11111', path.join(dir, 'repo-alpha')),
    spawnWorker('run22222', path.join(dir, 'repo-beta')),
  ]);

  const events = readFileSync(logFile, 'utf8').trim().split('\n').map((l) => JSON.parse(l));
  assert.equal(events.length, 4);
  // Strict mutual exclusion: enter -> leave -> enter -> leave (zero overlap).
  assert.equal(events[0].event, 'enter');
  assert.equal(events[1].event, 'leave');
  assert.equal(events[0].runId, events[1].runId);
  assert.equal(events[2].event, 'enter');
  assert.equal(events[3].event, 'leave');
  assert.equal(events[2].runId, events[3].runId);
  assert.notEqual(events[0].runId, events[2].runId);

  // Zero leaked reservations or queue entries.
  const finalState = inspectSchedulerState(scopeDir);
  assert.equal(finalState.active.length, 0);
  assert.equal(finalState.queue.length, 0);
});

test('scheduler enforces timeout, cancellation, FIFO fairness and recovery after process loss (#21)', async t => {
  const dir = sandbox(t);
  const scope = { scopeId: 'fair', scopeDir: path.join(dir, 'scope-fair') };
  const provider = getProvider('mariadb');
  const makeCfg = (waitTimeoutSec = 5) => resolveConfig(dir, {
    app: { framework: 'custom', build: null, start: null },
    database: { provider: 'mariadb' },
    scheduler: { mode: 'exclusive', waitTimeoutSec, pollIntervalMs: 25 },
  });
  const hostProbe = { cpuThreads: 8, availableGiB: 16, freeGiB: 50, freeWatches: 64, capacity: 2 };

  // 1. Hold exclusive slot with run A.
  const a = await admitRun({ runId: 'aaaa0001', root: '/repo-a', config: makeCfg(), provider, requestedShards: 1, groups: 2, hostProbe, scope, checkFree: async () => {} });

  // 2. Bounded waiting timeout throws SchedulerTimeoutError and cleans up queue entry.
  await assert.rejects(
    () => admitRun({ runId: 'time0001', root: '/repo-t', config: makeCfg(0), provider, requestedShards: 1, groups: 2, hostProbe, scope, checkFree: async () => {} }),
    SchedulerTimeoutError,
  );
  assert.equal(inspectSchedulerState(scope.scopeDir).queue.length, 0);

  // 3. Cancellation while waiting aborts promptly and leaves zero queue/reservation leaks.
  const ac = new AbortController();
  const waitingReasons = [];
  const cancelPromise = admitRun({
    runId: 'canc0001', root: '/repo-c', config: makeCfg(5), provider, requestedShards: 1, groups: 2, hostProbe, scope,
    signal: ac.signal,
    onWaiting: (w) => { waitingReasons.push(w); ac.abort('stop'); },
    checkFree: async () => {},
  });
  await assert.rejects(() => cancelPromise, /run stopped/);
  assert.ok(waitingReasons.length >= 1);
  assert.match(waitingReasons[0].reason, /exclusive/);
  assert.equal(inspectSchedulerState(scope.scopeDir).queue.length, 0);

  // 4. FIFO fairness: B enqueues before C -> B must be admitted before C once A releases.
  const order = [];
  const bPromise = admitRun({ runId: 'bbbb0001', root: '/repo-b', config: makeCfg(5), provider, requestedShards: 1, groups: 2, hostProbe, scope, checkFree: async () => {} })
    .then(async (h) => { order.push('B'); await new Promise((r) => setTimeout(r, 40)); h.release(); });
  // Ensure B is enqueued before C.
  while (inspectSchedulerState(scope.scopeDir).queue.length < 1) await new Promise((r) => setTimeout(r, 10));
  const cPromise = admitRun({ runId: 'cccc0001', root: '/repo-c', config: makeCfg(5), provider, requestedShards: 1, groups: 2, hostProbe, scope, checkFree: async () => {} })
    .then((h) => { order.push('C'); h.release(); });
  while (inspectSchedulerState(scope.scopeDir).queue.length < 2) await new Promise((r) => setTimeout(r, 10));
  a.release();
  await Promise.all([bPromise, cPromise]);
  assert.deepEqual(order, ['B', 'C']);

  // 5. Crash recovery after dead process (SIGKILL / stale PID) automatically reclaims reservation.
  withSchedulerState(scope.scopeDir, (state) => {
    state.active.push({ runId: 'dead0001', token: 'dead', pid: 999999999, root: '/dead', mode: 'exclusive', shards: 4, cpuThreads: 8, ramGiB: 8, networks: 4, ports: [33101] });
  });
  const recovered = await admitRun({ runId: 'recv0001', root: '/repo-r', config: makeCfg(1), provider, requestedShards: 1, groups: 2, hostProbe, scope, checkFree: async () => {} });
  assert.equal(recovered.count, 1);
  recovered.release();
  assert.equal(inspectSchedulerState(scope.scopeDir).active.length, 0);
});

test('shared mode coordinates CPU, RAM, networks and replans automatic ports around active reservations (#21)', async t => {
  const dir = sandbox(t);
  const scope = { scopeId: 'shared', scopeDir: path.join(dir, 'scope-shared') };
  const provider = getProvider('mariadb');
  const makeCfg = () => resolveConfig(dir, {
    app: { framework: 'custom', build: null, start: 'node s.mjs --port {port}' },
    database: { provider: 'mariadb' },
    shards: { max: 4, perShard: { ramGiB: 1, cpuThreads: 2, diskGiB: 0.2 }, reserve: { ramGiB: 2, diskGiB: 1, networks: 1 } },
    scheduler: { mode: 'shared', waitTimeoutSec: 5, pollIntervalMs: 25 },
  });
  const hostProbe = {
    cpuThreads: 8,
    availableGiB: 10,
    freeGiB: 50,
    freeWatches: 64,
    capacity: 4,
    networkCapacity: { confidence: 'known', available: 6 },
  };

  // Run 1 takes 2 shards (4 CPU, 2 GiB, 2 networks, ports 3101-3102 & 33101-33102).
  const r1 = await admitRun({ runId: 'shrd0001', root: '/repo-1', config: makeCfg(), provider, requestedShards: 2, groups: 4, hostProbe, scope, checkFree: async () => {} });
  // Run 2 starts concurrently in shared mode -> admitted with remaining 2 shards AND automatically replanned ports!
  const r2 = await admitRun({ runId: 'shrd0002', root: '/repo-2', config: makeCfg(), provider, groups: 4, hostProbe, scope, checkFree: async () => {} });
  assert.equal(r2.count, 2);
  const r1Ports = new Set(r1.allocation.ports);
  for (const p of r2.allocation.ports) {
    assert.ok(!r1Ports.has(p), `shared mode port ${p} collided with active run`);
  }
  assert.ok(r2.replanned.length >= 1);

  // Run 3 cannot fit (0 CPU remaining) -> waits until r1 releases!
  let r3Waited = false;
  const r3Promise = admitRun({
    runId: 'shrd0003', root: '/repo-3', config: makeCfg(), provider, requestedShards: 1, groups: 2, hostProbe, scope,
    onWaiting: () => { r3Waited = true; },
    checkFree: async () => {},
  });
  await new Promise((r) => setTimeout(r, 80));
  assert.equal(r3Waited, true);
  r1.release();
  const r3 = await r3Promise;
  assert.equal(r3.count, 1);
  r2.release();
  r3.release();
  assert.equal(inspectSchedulerState(scope.scopeDir).active.length, 0);
});

test('monitor exposes waiting reason and effective allocation while remaining strictly read-only (#21)', t => {
  const dir = sandbox(t);
  const cfg = resolveConfig(dir, {
    app: { framework: 'custom', build: null, start: null },
    database: { provider: 'mariadb' },
    scheduler: { mode: 'exclusive' },
  });
  const unregister = registerRun('wait0001', dir, dir);
  t.after(() => unregister());
  const status = createStatus(dir, 'wait0001', cfg, [{ index: 1, projectId: 'ss_wait0001_1', web: 3101, db: { port: 33101 } }], [{ ms: 1000 }]);
  status.phase('waiting');
  status.scheduler({ mode: 'exclusive', state: 'waiting', reason: 'waiting for exclusive host access (active: aaaa0001)', queuePosition: 1, heldBy: ['aaaa0001'], allocation: null });

  const frame = JSON.parse(execFileSync(process.execPath, [cli, 'monitor', '--no-docker', '--json'], { env: process.env }));
  assert.equal(frame.runs.length, 1);
  assert.equal(frame.runs[0].state, 'waiting');
  assert.equal(frame.runs[0].scheduler.state, 'waiting');
  assert.match(frame.runs[0].scheduler.reason, /exclusive host access/);
  assert.match(render(frame), /exclusive host access/);
  assert.match(screen(frame, { color: false }).lines.join('\n'), /exclusive host access/);
  // Monitor must never create a scheduler directory or lock.
  assert.equal(existsSync(path.join(dir, 'shardstack-runs-uid-' + (process.getuid?.() ?? '0'), 'scheduler')), false);

  // Once admitted, monitor shows effective allocation.
  status.phase('running');
  status.scheduler({ mode: 'shared', state: 'admitted', reason: null, queuePosition: null, heldBy: [], allocation: { shards: 2, cpuThreads: 3, ramGiB: 1.5, networks: 2 } });
  const admittedFrame = JSON.parse(execFileSync(process.execPath, [cli, 'monitor', '--no-docker', '--json'], { env: process.env }));
  assert.equal(admittedFrame.runs[0].scheduler.allocation.shards, 2);
  assert.match(render(admittedFrame), /2 shards, 3 CPU, 1\.5 GiB RAM, 2 networks/);
  assert.match(screen(admittedFrame, { color: false }).lines.join('\n'), /2 shards/);
});

test('coordination scope separates distinct Docker contexts and explicit scopes (#21)', async t => {
  const dir = sandbox(t);
  const cfg = resolveConfig(dir, { app: { framework: 'custom', build: null, start: null }, database: { provider: 'mariadb' } });
  const s1 = await resolveSchedulerScope({ config: cfg, baseDir: dir, dockerEngineId: 'engine:aaa' });
  const s2 = await resolveSchedulerScope({ config: cfg, baseDir: dir, dockerEngineId: 'engine:bbb' });
  assert.notEqual(s1.scopeId, s2.scopeId);

  const cfgScoped = resolveConfig(dir, {
    app: { framework: 'custom', build: null, start: null },
    database: { provider: 'mariadb' },
    scheduler: { mode: 'exclusive', scope: 'ci-runner-1' },
  });
  const s3 = await resolveSchedulerScope({ config: cfgScoped, baseDir: dir, dockerEngineId: 'engine:aaa' });
  const s4 = await resolveSchedulerScope({ config: cfgScoped, baseDir: dir, dockerEngineId: 'engine:bbb' });
  assert.equal(s3.scopeId, s4.scopeId);
});
