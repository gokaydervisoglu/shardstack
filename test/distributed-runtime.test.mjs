import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { executeShardBatch, runSharedPreflight } from '../src/commands/run.mjs';
import { runDistributedCommand } from '../src/distributed/coordinator.mjs';
import { PROTOCOL_VERSION } from '../src/distributed/protocol.mjs';
import { createChildProcessTransport, createLocalTransport } from '../src/distributed/transport.mjs';
import { admitRun } from '../src/scheduler.mjs';
import { snapshot } from '../src/monitor.mjs';
import { createDistributedStatus, createStatus } from '../src/monitor-state.mjs';
import { render } from '../src/commands/monitor.mjs';
import { screen } from '../src/monitor-screen.mjs';

const CLI = fileURLToPath(new URL('../bin/shardstack.mjs', import.meta.url));
const REPO_ROOT = fileURLToPath(new URL('..', import.meta.url));

function gitInitCommit(dir) {
  execFileSync('git', ['init', '-b', 'main'], { cwd: dir, stdio: 'ignore' });
  execFileSync('git', ['config', 'user.email', 'test@example.com'], { cwd: dir, stdio: 'ignore' });
  execFileSync('git', ['config', 'user.name', 'Test'], { cwd: dir, stdio: 'ignore' });
  execFileSync('git', ['add', '-A'], { cwd: dir, stdio: 'ignore' });
  execFileSync('git', ['commit', '-m', 'init'], { cwd: dir, stdio: 'ignore' });
}

function makeFakeProject(dir, { testFiles = ['a.test.mjs', 'b.test.mjs'], configExtra = '', failFile = null } = {}) {
  mkdirSync(path.join(dir, 'tests'), { recursive: true });
  writeFileSync(path.join(dir, 'package.json'), JSON.stringify({ name: 'dist-demo', private: true, type: 'module' }));
  writeFileSync(path.join(dir, 'package-lock.json'), JSON.stringify({ name: 'dist-demo', lockfileVersion: 3 }));
  writeFileSync(path.join(dir, 'shardstack.config.mjs'), `export default {
    app: { framework: 'custom', build: null, start: null },
    database: { provider: 'mariadb' },
    runner: { type: 'node-test', dir: 'tests', pattern: '*.test.mjs' },
    ${configExtra}
  };\n`);
  for (const f of testFiles) {
    const body = failFile === f
      ? `import test from 'node:test'; import assert from 'node:assert/strict'; test('${f}', () => { assert.equal(1, 2); });\n`
      : `import test from 'node:test'; import assert from 'node:assert/strict'; test('${f}', () => { assert.equal(1, 1); });\n`;
    writeFileSync(path.join(dir, 'tests', f), body);
  }
  gitInitCommit(dir);
}

function makeFakeTransport(worker, {
  engineId,
  hostname,
  commit,
  clean = true,
  configHash,
  invHash,
  platform = 'linux',
  nodeVersion = process.version,
  shardstackVersion,
  lockfileHash,
  onStart = null,
}) {
  const msgHandlers = new Set();
  const closeHandlers = new Set();
  let closed = false;
  const emit = (msg) => { for (const fn of msgHandlers) fn({ v: PROTOCOL_VERSION, ...msg }); };
  const closeNow = (reason = 'eof') => {
    if (closed) return;
    closed = true;
    for (const fn of closeHandlers) fn(reason);
  };
  let runId = null;
  let planHash = null;
  let assigned = [];
  const receivedControl = [];

  return {
    id: worker.id,
    transport: worker.transport,
    receivedControl,
    send(msg) {
      if (closed) return false;
      receivedControl.push(msg);
      if (msg.type === 'HELLO') {
        queueMicrotask(() => emit({
          type: 'HELLO_ACK',
          workerId: worker.id,
          ok: true,
          parity: {
            platform,
            arch: 'x64',
            nodeVersion,
            shardstackVersion,
            git: { isGit: true, head: commit, workspaceRel: '.', clean, dirtyFiles: clean ? [] : ['dirty.txt'], hash: 'h' },
            lockfileHash,
            runnerType: 'node-test',
            runnerVersion: nodeVersion,
            providerName: 'mariadb',
            effectiveConfigHash: configHash,
            hostIdentity: { hostname, dockerEngineId: engineId },
          },
          inventoryHash: invHash,
          capability: { rawAvailable: 8, maxShards: 8, networkCapacity: null, limitingFactors: [] },
        }));
      } else if (msg.type === 'PREPARE') {
        runId = msg.runId;
        planHash = msg.planHash;
        assigned = msg.shards;
        queueMicrotask(() => emit({
          type: 'PREPARE_ACK',
          workerId: worker.id,
          ok: true,
          effectivePorts: { app: 3100, database: 33100, step: 1 },
          portsByShard: Object.fromEntries(assigned.map((s) => [s.index, { slotIndex: s.slotIndex, db: 33100 + s.slotIndex }])),
          allocation: { shards: assigned.length, cpuThreads: 1, ramGiB: 1, networks: 1, ports: [] },
        }));
      } else if (msg.type === 'START') {
        queueMicrotask(() => {
          if (onStart) {
            onStart({ worker, msg, emit, closeNow, runId, planHash, assigned, receivedControl });
            return;
          }
          for (const s of assigned) {
            const file = s.groups[0].file;
            const failed = file === 'fail.test.mjs';
            emit({
              type: 'SHARD_RESULT',
              runId, planHash, workerId: worker.id, shardIndex: s.index, slotIndex: s.slotIndex, attemptId: s.attemptId,
              exitCode: failed ? 1 : 0,
              cleanupStatus: 'confirmed',
              phases: { test: { startedAt: 100, endedAt: 300, durationMs: 200, status: 'ok' } },
              report: {
                config: { metadata: { shardstack: { mode: 'run', runId, shard: s.index } } },
                suites: [{
                  title: file,
                  file,
                  specs: [{
                    title: file,
                    file,
                    tests: [{
                      projectName: 'node-test',
                      status: failed ? 'unexpected' : 'expected',
                      annotations: [],
                      nodeCases: [{ key: `node-test|${file}|case:${file}`, status: failed ? 'failed' : 'passed', ...(failed ? { error: 'AssertionError: 1 !== 2' } : {}) }],
                      nodeTotal: 1,
                      results: [{ duration: 200, status: failed ? 'failed' : 'passed', annotations: [] }],
                    }],
                  }],
                }],
              },
            });
          }
          emit({
            type: 'RUN_DONE',
            runId, planHash, workerId: worker.id,
            cleanupStatus: 'confirmed',
            sourceAfter: { isGit: true, head: commit, clean: true },
            metrics: { shardsWallMs: 200, phases: { test: { wallMs: 200 } } },
          });
        });
      } else if (msg.type === 'SHUTDOWN') {
        queueMicrotask(() => closeNow('eof'));
      }
      return true;
    },
    onMessage(fn) { msgHandlers.add(fn); return () => msgHandlers.delete(fn); },
    onClose(fn) { closeHandlers.add(fn); return () => closeHandlers.delete(fn); },
    stderrTail() { return ''; },
    isClosed() { return closed; },
    async close() { closeNow('closed'); },
    kill() { closeNow('killed'); },
  };
}

function makeFakeDeps(commit, parity = null) {
  return {
    platform: 'linux',
    checkDocker: async () => ({ name: 'Docker', level: 'pass', detail: 'mocked' }),
    checkProviderTools: async () => [],
    captureWorkerParity: async () => (parity ? { ...parity, platform: 'linux' } : {
      platform: 'linux', arch: 'x64', nodeVersion: process.version, shardstackVersion: '0.7.0',
      git: { isGit: true, head: commit, workspaceRel: '.', clean: true, dirtyFiles: [], hash: 'h', error: null },
      lockfileHash: null, runnerType: 'node-test', runnerVersion: process.version, providerName: 'mariadb',
      effectiveConfigHash: 'h', hostIdentity: { hostname: 'coord', dockerEngineId: 'eng-coord' },
    }),
    captureGitState: () => ({ isGit: true, head: commit, workspaceRel: '.', clean: true, dirtyFiles: [], hash: 'h', error: null }),
    registerRun: () => () => {},
    liveRunIds: () => new Set(),
    findAllStale: () => ({ containers: [], volumes: [], networks: [], errors: [] }),
    removeAllStale: () => ({ containers: 0, volumes: 0, networks: 0, errors: [] }),
    cleanupStaleTracked: () => ({ containers: 0, volumes: 0, networks: 0, errors: [] }),
    pruneRuns: () => {},
  };
}

test('distributed coordinator: parity, duplicate host, assertion exit 1, setup fail-fast, disconnect partial timings & mandatory cleanup (#11)', async (t) => {
  const root = mkdtempSync(path.join(os.tmpdir(), 'ss-dist-coord-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  makeFakeProject(root, { testFiles: ['a.test.mjs', 'b.test.mjs', 'c.test.mjs', 'd.test.mjs'], configExtra: 'strictCleanup: false,' });

  const { captureWorkerParity } = await import('../src/distributed/parity.mjs');
  const { loadConfig } = await import('../src/config.mjs');
  const { getProvider } = await import('../src/providers/index.mjs');
  const { hashInventory } = await import('../src/distributed/protocol.mjs');
  const cfg = await loadConfig(root);
  const rawParity = await captureWorkerParity({ root, config: cfg, provider: getProvider('mariadb'), pwSearchDirs: [root], runCmd: async () => ({ code: 0, out: 'eng-coord\n', err: '' }) });
  const coordParity = { ...rawParity, platform: 'linux' };
  const invHash = hashInventory(['a.test.mjs', 'b.test.mjs', 'c.test.mjs', 'd.test.mjs'].map((f) => `node-test|${f}|${f}`), []);
  const fakeDeps = makeFakeDeps(coordParity.git.head, coordParity);

  const cfgDir = mkdtempSync(path.join(os.tmpdir(), 'ss-dist-cfg-'));
  t.after(() => rmSync(cfgDir, { recursive: true, force: true }));
  const workersFile = path.join(cfgDir, 'workers.json');
  writeFileSync(workersFile, JSON.stringify({
    workers: [
      { id: 'local', transport: 'local', maxShards: 2 },
      { id: 'remote', transport: 'ssh', host: 'vm-b', workspace: '/srv/proj', maxShards: 2 },
    ],
  }));

  // 1. Happy path across 2 hosts (equal local ports, 1 authoritative verdict, separate timings-distributed.json).
  const okCode = await runDistributedCommand({
    root, workersFile,
    deps: fakeDeps,
    transportFactory: (w) => makeFakeTransport(w, {
      engineId: w.id === 'local' ? 'eng-1' : 'eng-2',
      hostname: w.id === 'local' ? 'host-a' : 'host-b',
      commit: coordParity.git.head,
      configHash: coordParity.effectiveConfigHash,
      invHash,
      shardstackVersion: coordParity.shardstackVersion,
      lockfileHash: coordParity.lockfileHash,
    }),
  });
  assert.equal(okCode, 0);
  const last = JSON.parse(readFileSync(path.join(root, '.shardstack', 'last-run.json'), 'utf8'));
  assert.equal(last.distributed, true);
  assert.equal(last.shards, 4);
  assert.equal(last.counts.passed, 4);
  assert.equal(existsSync(path.join(root, '.shardstack', 'timings-distributed.json')), true);
  assert.equal(existsSync(path.join(root, '.shardstack', 'timings.json')), false);

  // 2. Duplicate Docker engine ID rejected before execution!
  const dupCode = await runDistributedCommand({
    root, workersFile,
    deps: fakeDeps,
    transportFactory: (w) => makeFakeTransport(w, {
      engineId: 'same-engine-id',
      hostname: w.id,
      commit: coordParity.git.head,
      configHash: coordParity.effectiveConfigHash,
      invHash,
      shardstackVersion: coordParity.shardstackVersion,
      lockfileHash: coordParity.lockfileHash,
    }),
  });
  assert.equal(dupCode, 2);

  // 3. Mismatched commit & dirty checkout rejected!
  const driftCode = await runDistributedCommand({
    root, workersFile,
    deps: fakeDeps,
    transportFactory: (w) => makeFakeTransport(w, {
      engineId: `eng-${w.id}`,
      hostname: w.id,
      commit: w.id === 'remote' ? 'deadbeef' : coordParity.git.head,
      clean: w.id !== 'remote',
      configHash: coordParity.effectiveConfigHash,
      invHash,
      shardstackVersion: coordParity.shardstackVersion,
      lockfileHash: coordParity.lockfileHash,
    }),
  });
  assert.equal(driftCode, 2);

  // 4. Remote disconnect during run -> exitCode 2, healthy local sibling timings retained without pruning!
  const disconnCode = await runDistributedCommand({
    root, workersFile,
    deps: fakeDeps,
    transportFactory: (w) => makeFakeTransport(w, {
      engineId: `eng-${w.id}`,
      hostname: w.id,
      commit: coordParity.git.head,
      configHash: coordParity.effectiveConfigHash,
      invHash,
      shardstackVersion: coordParity.shardstackVersion,
      lockfileHash: coordParity.lockfileHash,
      onStart: w.id === 'remote' ? ({ closeNow }) => setTimeout(() => closeNow('ssh broken pipe'), 30) : null,
    }),
  });
  assert.equal(disconnCode, 2);
  const disconnSummary = JSON.parse(readFileSync(path.join(root, '.shardstack', 'last-run.json'), 'utf8'));
  assert.ok(disconnSummary.problems.some((p) => p.code === 'WORKER_DISCONNECTED'));
  assert.ok(disconnSummary.problems.some((p) => p.code === 'CLEANUP_UNCONFIRMED'));
  assert.equal(disconnSummary.timingStats.accepted, 2);
  assert.equal(disconnSummary.timingStats.pruned, false);

  // 5. Fatal setup failure broadcasts CANCEL_SETUP across all workers -> exitCode 2!
  const sentToRemote = [];
  const failFastCode = await runDistributedCommand({
    root, workersFile,
    deps: fakeDeps,
    transportFactory: (w) => {
      const tr = makeFakeTransport(w, {
        engineId: `eng-${w.id}`,
        hostname: w.id,
        commit: coordParity.git.head,
        configHash: coordParity.effectiveConfigHash,
        invHash,
        shardstackVersion: coordParity.shardstackVersion,
        lockfileHash: coordParity.lockfileHash,
        onStart: ({ emit, runId, planHash, assigned, receivedControl }) => {
          if (w.id === 'local') {
            emit({ type: 'SHARD_SETUP_FAILED', runId, planHash, workerId: w.id, shardIndex: assigned[0].index, detail: 'DB image pull failed' });
            for (const s of assigned) {
              emit({ type: 'SHARD_RESULT', runId, planHash, workerId: w.id, shardIndex: s.index, slotIndex: s.slotIndex, attemptId: s.attemptId, exitCode: null, report: null, setupError: 'DB image pull failed', cleanupStatus: 'confirmed' });
            }
            emit({ type: 'RUN_DONE', runId, planHash, workerId: w.id, cleanupStatus: 'confirmed', sourceAfter: { isGit: true, head: coordParity.git.head, clean: true } });
          } else {
            setTimeout(() => {
              sentToRemote.push(...receivedControl.map((m) => m.type));
              for (const s of assigned) {
                emit({ type: 'SHARD_RESULT', runId, planHash, workerId: w.id, shardIndex: s.index, slotIndex: s.slotIndex, attemptId: s.attemptId, exitCode: null, report: null, cancelled: true, cleanupStatus: 'confirmed' });
              }
              emit({ type: 'RUN_DONE', runId, planHash, workerId: w.id, cleanupStatus: 'confirmed', sourceAfter: { isGit: true, head: coordParity.git.head, clean: true } });
            }, 40);
          }
        },
      });
      return tr;
    },
  });
  assert.equal(failFastCode, 2);
  assert.ok(sentToRemote.includes('CANCEL_SETUP'));

  // 6. Unconfirmed cleanup ALWAYS produces exitCode 2 even when strictCleanup: false!
  const unconfCode = await runDistributedCommand({
    root, workersFile,
    deps: fakeDeps,
    transportFactory: (w) => makeFakeTransport(w, {
      engineId: `eng-${w.id}`,
      hostname: w.id,
      commit: coordParity.git.head,
      configHash: coordParity.effectiveConfigHash,
      invHash,
      shardstackVersion: coordParity.shardstackVersion,
      lockfileHash: coordParity.lockfileHash,
      onStart: w.id === 'remote' ? ({ emit, runId, planHash, assigned }) => {
        for (const s of assigned) {
          const file = s.groups[0].file;
          emit({
            type: 'SHARD_RESULT', runId, planHash, workerId: w.id, shardIndex: s.index, slotIndex: s.slotIndex, attemptId: s.attemptId,
            exitCode: 0, cleanupStatus: 'unknown',
            report: {
              config: { metadata: { shardstack: { mode: 'run', runId, shard: s.index } } },
              suites: [{ title: file, file, specs: [{ title: file, file, tests: [{ projectName: 'node-test', status: 'expected', annotations: [], nodeCases: [{ key: `node-test|${file}|case:${file}`, status: 'passed' }], nodeTotal: 1, results: [{ duration: 50, status: 'passed', annotations: [] }] }] }] }],
            },
          });
        }
        emit({ type: 'RUN_DONE', runId, planHash, workerId: w.id, cleanupStatus: 'unknown', sourceAfter: { isGit: true, head: coordParity.git.head, clean: true } });
      } : null,
    }),
  });
  assert.equal(unconfCode, 2);

  // 7. --scheduler / --wait-timeout forwarded inside PREPARE.schedulerOverrides (#11).
  let capturedOverrides = null;
  const schedCode = await runDistributedCommand({
    root, workersFile, schedulerMode: 'exclusive', waitTimeoutSec: 0,
    deps: fakeDeps,
    transportFactory: (w) => {
      const tr = makeFakeTransport(w, {
        engineId: `eng-${w.id}`,
        hostname: w.id,
        commit: coordParity.git.head,
        configHash: coordParity.effectiveConfigHash,
        invHash,
        shardstackVersion: coordParity.shardstackVersion,
        lockfileHash: coordParity.lockfileHash,
      });
      const origSend = tr.send.bind(tr);
      return {
        ...tr,
        send(msg) {
          if (msg.type === 'PREPARE' && w.id === 'remote') capturedOverrides = msg.schedulerOverrides;
          return origSend(msg);
        },
      };
    },
  });
  assert.equal(schedCode, 0);
  assert.deepEqual(capturedOverrides, { mode: 'exclusive', waitTimeoutSec: 0 });
});

test('distributed assertion failure returns exitCode 1 and command runner is rejected (#11)', async (t) => {
  const root = mkdtempSync(path.join(os.tmpdir(), 'ss-dist-fail-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  makeFakeProject(root, { testFiles: ['ok.test.mjs', 'fail.test.mjs'], failFile: 'fail.test.mjs' });
  const { captureWorkerParity } = await import('../src/distributed/parity.mjs');
  const { loadConfig } = await import('../src/config.mjs');
  const { getProvider } = await import('../src/providers/index.mjs');
  const { hashInventory } = await import('../src/distributed/protocol.mjs');
  const cfg = await loadConfig(root);
  const rawParity = await captureWorkerParity({ root, config: cfg, provider: getProvider('mariadb'), pwSearchDirs: [root], runCmd: async () => ({ code: 0, out: 'eng-coord\n', err: '' }) });
  const coordParity = { ...rawParity, platform: 'linux' };
  const invHash = hashInventory(['node-test|ok.test.mjs|ok.test.mjs', 'node-test|fail.test.mjs|fail.test.mjs'], []);
  const cfgDir = mkdtempSync(path.join(os.tmpdir(), 'ss-dist-cfg-'));
  t.after(() => rmSync(cfgDir, { recursive: true, force: true }));
  const workersFile = path.join(cfgDir, 'workers.json');
  writeFileSync(workersFile, JSON.stringify({
    workers: [
      { id: 'local', transport: 'local', maxShards: 1 },
      { id: 'remote', transport: 'ssh', host: 'vm-b', workspace: '/srv/proj', maxShards: 1 },
    ],
  }));
  const exitCode = await runDistributedCommand({
    root, workersFile,
    deps: makeFakeDeps(coordParity.git.head, coordParity),
    transportFactory: (w) => makeFakeTransport(w, {
      engineId: `eng-${w.id}`,
      hostname: w.id,
      commit: coordParity.git.head,
      configHash: coordParity.effectiveConfigHash,
      invHash,
      shardstackVersion: coordParity.shardstackVersion,
      lockfileHash: coordParity.lockfileHash,
    }),
  });
  assert.equal(exitCode, 1);

  // Command runner rejected cleanly in distributed mode.
  const cmdRoot = mkdtempSync(path.join(os.tmpdir(), 'ss-dist-cmd-'));
  t.after(() => rmSync(cmdRoot, { recursive: true, force: true }));
  mkdirSync(path.join(cmdRoot, 'tests'), { recursive: true });
  writeFileSync(path.join(cmdRoot, 'package.json'), JSON.stringify({ name: 'c', private: true, type: 'module' }));
  writeFileSync(path.join(cmdRoot, 'tests', 'a.test.mjs'), 'export {};');
  writeFileSync(path.join(cmdRoot, 'shardstack.config.mjs'), `export default { app: { framework: 'custom', build: null, start: null }, database: { provider: 'mariadb' }, runner: { type: 'command', command: 'echo ok', dir: 'tests' } };`);
  gitInitCommit(cmdRoot);
  const cmdWorkers = path.join(cmdRoot, 'workers.json');
  writeFileSync(cmdWorkers, JSON.stringify({ workers: [{ id: 'local', transport: 'local', maxShards: 1 }] }));
  const cmdExit = await runDistributedCommand({ root: cmdRoot, workersFile: cmdWorkers, deps: makeFakeDeps('x') });
  assert.equal(cmdExit, 2);
});

test('monitor schemaVersion 2 scopes ports per worker and never probes remote PIDs; schemaVersion 1 stays intact (#11)', (t) => {
  const dir = mkdtempSync(path.join(os.tmpdir(), 'ss-mon-v2-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const plan = {
    planHash: 'abc123',
    shards: [
      { index: 1, slotIndex: 1, workerId: 'local', ms: 1000 },
      { index: 2, slotIndex: 1, workerId: 'remote', ms: 1000 },
    ],
    byWorker: new Map([['local', [{ index: 1 }]], ['remote', [{ index: 2 }]]]),
  };
  const status = createDistributedStatus(dir, 'aaaa1111', { database: { provider: 'mariadb' }, runner: { type: 'node-test' }, name: 'dist-app' }, plan, [
    { id: 'local', transport: 'local', maxShards: 1 },
    { id: 'remote', transport: 'ssh', host: 'vm-b', maxShards: 1 },
  ]);
  status.phase('running');
  // Both hosts bind port 3101 / 33101 locally — must produce ZERO port conflicts!
  status.update(1, { state: 'testing', ports: { app: 3101, db: 33101 } });
  status.update(2, {
    state: 'testing',
    ports: { app: 3101, db: 33101 },
    workerElapsedMs: 4200,
    resources: { hostCpuPct: 45, hostRamMiB: 512, dockerCpuPct: 20, dockerRamMiB: 256, totalCpuPct: 65, totalRamMiB: 768 },
    progress: { total: null, completed: 3, passed: 3, failed: 0, skipped: 0, flaky: 0, filesPlanned: 2, filesCompleted: 1 },
  });
  const data = JSON.parse(readFileSync(path.join(dir, 'status.json'), 'utf8'));
  assert.equal(data.schemaVersion, 2);
  const frame = snapshot([
    { runId: 'aaaa1111', pid: process.pid, alive: true, root: dir, startedAt: new Date().toISOString(), runDir: dir, data },
  ], { rows: [], ports: new Map(), docker: new Map() });
  assert.equal(frame.runs[0].portConflicts.length, 0);
  const remoteShard = frame.runs[0].shards[1];
  assert.equal(remoteShard.workerId, 'remote');
  assert.equal(remoteShard.slotIndex, 1);
  assert.equal(remoteShard.elapsedMs, 4200);
  assert.equal(remoteShard.resources.totalCpuPct, 65);
  assert.equal(remoteShard.ports.app.status, 'unknown');
  assert.deepEqual(remoteShard.pids, {});

  const text = render(frame);
  assert.match(text, /\[remote:1\]/);
  const tui = screen(frame, { width: 100, height: 24, color: false });
  assert.ok(tui.lines.join('\n').includes('remote:1'));

  // Legacy schemaVersion 1 single-host remains untouched.
  const dir1 = mkdtempSync(path.join(os.tmpdir(), 'ss-mon-v1-'));
  t.after(() => rmSync(dir1, { recursive: true, force: true }));
  const s1 = createStatus(dir1, 'bbbb2222', { app: { start: 'node s.js' }, database: { provider: 'mariadb' }, runner: { type: 'node-test' } }, [
    { index: 1, projectId: 'ss_bbbb2222_1', web: 3101, db: { port: 33101 } },
  ], [{ index: 1, ms: 500 }]);
  s1.phase('running');
  assert.equal(JSON.parse(readFileSync(path.join(dir1, 'status.json'), 'utf8')).schemaVersion, 1);
});

test('real child _worker process speaks NDJSON HELLO/SHUTDOWN cleanly (#11)', async (t) => {
  const dir = mkdtempSync(path.join(os.tmpdir(), 'ss-dist-child-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  makeFakeProject(dir);
  const tr = createChildProcessTransport({ id: 'child1', transport: 'ssh' }, { cliPath: CLI, workspace: dir });
  const ack = await new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error('timeout')), 10000);
    tr.onMessage((msg) => {
      if (msg.type === 'HELLO_ACK') { clearTimeout(timer); resolve(msg); }
    });
    tr.onClose((r) => { clearTimeout(timer); reject(new Error(`closed: ${r} ${tr.stderrTail()}`)); });
    tr.send({ type: 'HELLO', workerId: 'child1' });
  });
  assert.equal(ack.workerId, 'child1');
  assert.equal(typeof ack.ok, 'boolean');
  tr.send({ type: 'SHUTDOWN' });
  await tr.close();
});

test('monitor scopes distributed local worker with single-host runs while isolating ssh workers (#11)', (t) => {
  const dir1 = mkdtempSync(path.join(os.tmpdir(), 'ss-mon-single-'));
  const dir2 = mkdtempSync(path.join(os.tmpdir(), 'ss-mon-dist-'));
  t.after(() => { rmSync(dir1, { recursive: true, force: true }); rmSync(dir2, { recursive: true, force: true }); });

  const s1 = createStatus(dir1, 'cccc3333', { app: { start: 'node s.js' }, database: { provider: 'mariadb' }, runner: { type: 'node-test' } }, [
    { index: 1, projectId: 'ss_cccc3333_1', web: 3101, db: { port: 33101 } },
  ], [{ index: 1, ms: 500 }]);
  s1.phase('running');
  const data1 = JSON.parse(readFileSync(path.join(dir1, 'status.json'), 'utf8'));

  const plan = {
    planHash: 'hash999',
    shards: [
      { index: 1, slotIndex: 1, workerId: 'devbox', ms: 500 },
      { index: 2, slotIndex: 1, workerId: 'vm-remote', ms: 500 },
    ],
    byWorker: new Map([['devbox', [{ index: 1 }]], ['vm-remote', [{ index: 2 }]]]),
  };
  const s2 = createDistributedStatus(dir2, 'dddd4444', { database: { provider: 'mariadb' }, runner: { type: 'node-test' }, name: 'dist-local-conflict' }, plan, [
    { id: 'devbox', transport: 'local', maxShards: 1 },
    { id: 'vm-remote', transport: 'ssh', host: 'vm-b', maxShards: 1 },
  ]);
  s2.phase('running');
  s2.update(1, { state: 'testing', ports: { db: 33101 } });
  s2.update(2, { state: 'testing', ports: { db: 33101 } });
  const data2 = JSON.parse(readFileSync(path.join(dir2, 'status.json'), 'utf8'));

  const frame = snapshot([
    { runId: 'cccc3333', pid: process.pid, alive: true, root: dir1, startedAt: new Date().toISOString(), runDir: dir1, data: data1 },
    { runId: 'dddd4444', pid: process.pid, alive: true, root: dir2, startedAt: new Date().toISOString(), runDir: dir2, data: data2 },
  ], { rows: [], ports: new Map(), docker: new Map() });

  const singleRun = frame.runs.find((r) => r.runId === 'cccc3333');
  const distRun = frame.runs.find((r) => r.runId === 'dddd4444');
  assert.ok(singleRun.portConflicts.some((c) => c.port === 33101 && c.index === 1));
  assert.ok(distRun.portConflicts.some((c) => c.port === 33101 && c.index === 1 && c.workerId === 'devbox'));
  assert.equal(distRun.portConflicts.some((c) => c.workerId === 'vm-remote'), false);
  assert.equal(distRun.shards[1].ports.db.status, 'unknown');
});

test('distributed pre-START prepare failure returns exitCode 2, not_started cleanup, and no CLEANUP_UNCONFIRMED (#11)', async (t) => {
  const root = mkdtempSync(path.join(os.tmpdir(), 'ss-dist-prepfail-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  makeFakeProject(root, { testFiles: ['a.test.mjs', 'b.test.mjs'] });

  const { captureWorkerParity } = await import('../src/distributed/parity.mjs');
  const { loadConfig } = await import('../src/config.mjs');
  const { getProvider } = await import('../src/providers/index.mjs');
  const { hashInventory } = await import('../src/distributed/protocol.mjs');
  const cfg = await loadConfig(root);
  const rawParity = await captureWorkerParity({ root, config: cfg, provider: getProvider('mariadb'), pwSearchDirs: [root], runCmd: async () => ({ code: 0, out: 'eng-coord\n', err: '' }) });
  const coordParity = { ...rawParity, platform: 'linux' };
  const invHash = hashInventory(['node-test|a.test.mjs|a.test.mjs', 'node-test|b.test.mjs|b.test.mjs'], []);

  const cfgDir = mkdtempSync(path.join(os.tmpdir(), 'ss-dist-prepfail-cfg-'));
  t.after(() => rmSync(cfgDir, { recursive: true, force: true }));
  const workersFile = path.join(cfgDir, 'workers.json');
  writeFileSync(workersFile, JSON.stringify({
    workers: [
      { id: 'local', transport: 'local', maxShards: 1 },
      { id: 'remote', transport: 'ssh', host: 'vm-b', workspace: '/srv/proj', maxShards: 1 },
    ],
  }));

  const exitCode = await runDistributedCommand({
    root,
    workersFile,
    deps: makeFakeDeps(coordParity.git.head, coordParity),
    transportFactory: (w) => {
      const tr = makeFakeTransport(w, {
        engineId: `eng-${w.id}`,
        hostname: w.id,
        commit: coordParity.git.head,
        configHash: coordParity.effectiveConfigHash,
        invHash,
        shardstackVersion: coordParity.shardstackVersion,
        lockfileHash: coordParity.lockfileHash,
      });
      const origSend = tr.send.bind(tr);
      const handlers = new Set();
      const origOnMsg = tr.onMessage.bind(tr);
      return {
        ...tr,
        onMessage(fn) {
          handlers.add(fn);
          const off = origOnMsg(fn);
          return () => { handlers.delete(fn); off(); };
        },
        send(msg) {
          if (msg.type === 'PREPARE' && w.id === 'remote') {
            queueMicrotask(() => {
              for (const fn of handlers) fn({ type: 'PREPARE_ACK', workerId: w.id, ok: false, error: 'simulated prepare failure' });
            });
            return true;
          }
          return origSend(msg);
        },
      };
    },
  });

  assert.equal(exitCode, 2);
  const summary = JSON.parse(readFileSync(path.join(root, '.shardstack', 'last-run.json'), 'utf8'));
  assert.equal(summary.exitCode, 2);
  assert.ok(summary.problems.some((p) => p.code === 'DISTRIBUTED_PREPARE_FAILED'));
  assert.equal(summary.problems.some((p) => p.code === 'CLEANUP_UNCONFIRMED'), false);
  assert.equal(summary.problems.some((p) => p.code === 'SHARD_MISSING_RESULT'), false);
  assert.ok(summary.workers.every((w) => w.cleanupStatus === 'not_started'));
});

test('distributed P0/P1 regressions: hanging child cancel, shared fixedSpecs, worker PREPARE path traversal, hostId monitor scope, skips validation & redaction (#11)', async (t) => {
  // 1. Hanging child process inside executeShardBatch terminates promptly on runAbort (P0 #1).
  const batchRoot = mkdtempSync(path.join(os.tmpdir(), 'ss-dist-abort-'));
  t.after(() => rmSync(batchRoot, { recursive: true, force: true }));
  mkdirSync(path.join(batchRoot, 'tests'), { recursive: true });
  const batchRunDir = path.join(batchRoot, '.shardstack', 'runs', 'abcd1234');
  mkdirSync(batchRunDir, { recursive: true });
  const fakeProvider = {
    name: 'mariadb',
    prepare: () => {},
    start: async () => {},
    credentials: async () => ({ host: '127.0.0.1', port: 33101, database: 'd', user: 'u', password: 'p', rootPassword: 'r', url: 'mysql://u:p@127.0.0.1:33101/d' }),
    allowedDbPorts: () => [33101],
    placeholders: () => ({}),
    remove: async () => {},
  };
  const runAbort = new AbortController();
  const setupAbort = new AbortController();
  const t0 = Date.now();
  setTimeout(() => runAbort.abort('test cancel'), 150);
  const batchRes = await executeShardBatch({
    config: {
      root: batchRoot,
      paths: { app: batchRoot, runnerDir: path.join(batchRoot, 'tests') },
      app: { framework: 'custom', build: null, start: null, readyPath: '/' },
      database: { provider: 'mariadb', isolateNetwork: false },
      network: { internal: false, reuse: false },
      services: {},
      migrate: 'node -e "setTimeout(() => {}, 30000)"',
      seed: null,
      env: {},
      safety: { allowHosts: ['127.0.0.1', 'localhost', '::1'], passEnv: [], forbidEnv: [] },
      shards: { setupConcurrency: null },
      failFastSetup: true,
      dockerTracking: { allowCleanup: false },
      runner: { type: 'node-test', dir: 'tests', pattern: '*.test.mjs', args: [] },
    },
    provider: fakeProvider,
    pwSearchDirs: [batchRoot],
    env0: { PATH: process.env.PATH, HOME: process.env.HOME },
    runId: 'abcd1234',
    runDir: batchRunDir,
    total: 1,
    layout: [{ index: 1, slotIndex: 1, projectId: 'ss_abcd1234_1', web: 3101, db: { host: '127.0.0.1', port: 33101 } }],
    shardPlans: [{ index: 1, slotIndex: 1, groups: [{ project: 'node-test', file: 'a.test.mjs' }], tests: ['node-test|a.test.mjs|a.test.mjs'] }],
    runAbort,
    setupAbort,
    cleanupDeps: { stopServices: () => [], cleanupTracked: () => [], discardOwnerFile: () => {} },
  });
  assert.ok(Date.now() - t0 < 8000, 'executeShardBatch must abort hanging migrate promptly');
  assert.deepEqual(batchRes.cleanupFailed, []);

  // 1b. stopTree kills SIGTERM-ignoring descendant even after shell leader exits (P0 #5).
  const { startTree, stopTree } = await import('../src/platform.mjs');
  const descDir = mkdtempSync(path.join(os.tmpdir(), 'ss-desc-kill-'));
  t.after(() => rmSync(descDir, { recursive: true, force: true }));
  const descPidFile = path.join(descDir, 'desc.pid');
  const descScript = path.join(descDir, 'desc.mjs');
  writeFileSync(descScript, `import { writeFileSync } from 'node:fs';\nprocess.on('SIGTERM', () => {});\nwriteFileSync(${JSON.stringify(descPidFile)}, String(process.pid));\nsetTimeout(() => {}, 30000);\n`);
  const leader = startTree(
    `${JSON.stringify(process.execPath)} ${JSON.stringify(descScript)} & exit 0`,
    { cwd: descDir, env: { PATH: process.env.PATH, HOME: process.env.HOME }, logPath: path.join(descDir, 'log.txt') },
  );
  await new Promise((resolve, reject) => {
    const deadline = Date.now() + 5000;
    const chk = setInterval(() => {
      if (existsSync(descPidFile)) { clearInterval(chk); resolve(); }
      else if (Date.now() > deadline) { clearInterval(chk); reject(new Error('desc.pid not written in 5s')); }
    }, 20);
  });
  const descPid = Number(readFileSync(descPidFile, 'utf8').trim());
  const stopped = await stopTree(leader, { graceMs: 250 });
  assert.equal(stopped, true);
  let descAlive = true;
  try { process.kill(descPid, 0); } catch { descAlive = false; }
  assert.equal(descAlive, false, 'descendant process ignoring SIGTERM must be SIGKILLed');

  // 1c. Migration that spawns a background SIGTERM-ignoring process and exits 0 immediately
  //     must still have its descendant terminated during executeShardBatch teardown (P0 Round-3).
  const bgDir = mkdtempSync(path.join(os.tmpdir(), 'ss-bg-mig-'));
  t.after(() => rmSync(bgDir, { recursive: true, force: true }));
  mkdirSync(path.join(bgDir, 'tests'), { recursive: true });
  const bgRunDir = path.join(bgDir, '.shardstack', 'runs', 'efgh5678');
  mkdirSync(bgRunDir, { recursive: true });
  const bgPidFile = path.join(bgDir, 'bg.pid');
  const bgScript = path.join(bgDir, 'bg.mjs');
  const bgLauncher = path.join(bgDir, 'launch.mjs');
  writeFileSync(bgScript, `import { writeFileSync } from 'node:fs';\nprocess.on('SIGTERM', () => {});\nwriteFileSync(${JSON.stringify(bgPidFile)}, String(process.pid));\nsetTimeout(() => {}, 30000);\n`);
  writeFileSync(bgLauncher, `import { spawn } from 'node:child_process';\nimport { existsSync } from 'node:fs';\nconst c = spawn(process.execPath, [${JSON.stringify(bgScript)}], { stdio: 'ignore' });\nconst end = Date.now() + 3000;\nwhile (!existsSync(${JSON.stringify(bgPidFile)}) && Date.now() < end) { await new Promise((r) => setTimeout(r, 15)); }\nprocess.exit(0);\n`);
  await executeShardBatch({
    config: {
      root: bgDir,
      paths: { app: bgDir, runnerDir: path.join(bgDir, 'tests') },
      app: { framework: 'custom', build: null, start: null, readyPath: '/' },
      database: { provider: 'mariadb', isolateNetwork: false },
      network: { internal: false, reuse: false },
      services: {},
      migrate: `${JSON.stringify(process.execPath)} ${JSON.stringify(bgLauncher)}`,
      seed: null,
      env: {},
      safety: { allowHosts: ['127.0.0.1', 'localhost', '::1'], passEnv: [], forbidEnv: [] },
      shards: { setupConcurrency: null },
      failFastSetup: true,
      dockerTracking: { allowCleanup: false },
      runner: { type: 'node-test', dir: 'tests', pattern: '*.test.mjs', args: [] },
    },
    provider: fakeProvider,
    pwSearchDirs: [bgDir],
    env0: { PATH: process.env.PATH, HOME: process.env.HOME },
    runId: 'efgh5678',
    runDir: bgRunDir,
    total: 1,
    layout: [{ index: 1, slotIndex: 1, projectId: 'ss_efgh5678_1', web: 3101, db: { host: '127.0.0.1', port: 33101 } }],
    shardPlans: [{ index: 1, slotIndex: 1, groups: [{ project: 'node-test', file: 'a.test.mjs' }], tests: ['node-test|a.test.mjs|a.test.mjs'] }],
    runAbort: new AbortController(),
    setupAbort: new AbortController(),
    cleanupDeps: { stopServices: () => [], cleanupTracked: () => [], discardOwnerFile: () => {} },
  });
  assert.equal(existsSync(bgPidFile), true);
  const bgPid = Number(readFileSync(bgPidFile, 'utf8').trim());
  let bgAlive = true;
  try { process.kill(bgPid, 0); } catch { bgAlive = false; }
  assert.equal(bgAlive, false, 'background descendant from exited migration must be killed during teardown');

  // 1d. Isolated child calling stopTree() with NO other referenced handles must stay alive until SIGKILL completes (P0 Round-4).
  const refProbeDir = mkdtempSync(path.join(os.tmpdir(), 'ss-ref-probe-'));
  t.after(() => rmSync(refProbeDir, { recursive: true, force: true }));
  const refDescPid = path.join(refProbeDir, 'desc.pid');
  const refDesc = path.join(refProbeDir, 'desc.mjs');
  const refRunner = path.join(refProbeDir, 'runner.mjs');
  const platformUrl = new URL('../src/platform.mjs', import.meta.url).href;
  writeFileSync(refDesc, `import { writeFileSync } from 'node:fs';\nprocess.on('SIGTERM', () => {});\nwriteFileSync(${JSON.stringify(refDescPid)}, String(process.pid));\nsetTimeout(() => {}, 30000);\n`);
  writeFileSync(refRunner, `import { existsSync } from 'node:fs';\nimport { startTree, stopTree } from ${JSON.stringify(platformUrl)};\nconst c = startTree(${JSON.stringify(`${JSON.stringify(process.execPath)} ${JSON.stringify(refDesc)} & exit 0`)}, { cwd: ${JSON.stringify(refProbeDir)}, env: { PATH: process.env.PATH, HOME: process.env.HOME }, logPath: ${JSON.stringify(path.join(refProbeDir, 'l.txt'))} });\nwhile (!existsSync(${JSON.stringify(refDescPid)})) await new Promise((r) => setTimeout(r, 15));\nconst ok = await stopTree(c, { graceMs: 250 });\nconsole.log('STOPPED=' + ok);\n`);
  const probeRun = spawnSync(process.execPath, [refRunner], { encoding: 'utf8', timeout: 10000 });
  assert.equal(probeRun.status, 0, probeRun.stderr);
  assert.match(probeRun.stdout, /STOPPED=true/);
  const rPid = Number(readFileSync(refDescPid, 'utf8').trim());
  let rAlive = true;
  try { process.kill(rPid, 0); } catch { rAlive = false; }
  assert.equal(rAlive, false, 'descendant must be dead after isolated stopTree()');

  // 1e. runSharedPreflight terminates background descendant spawned by an exiting preflight command (P1 Round-4).
  const pfDir = mkdtempSync(path.join(os.tmpdir(), 'ss-pf-bg-'));
  t.after(() => rmSync(pfDir, { recursive: true, force: true }));
  const pfPidFile = path.join(pfDir, 'pf.pid');
  const pfDesc = path.join(pfDir, 'pf-desc.mjs');
  const pfLaunch = path.join(pfDir, 'pf-launch.mjs');
  writeFileSync(pfDesc, `import { writeFileSync } from 'node:fs';\nprocess.on('SIGTERM', () => {});\nwriteFileSync(${JSON.stringify(pfPidFile)}, String(process.pid));\nsetTimeout(() => {}, 30000);\n`);
  writeFileSync(pfLaunch, `import { spawn } from 'node:child_process';\nimport { existsSync } from 'node:fs';\nspawn(process.execPath, [${JSON.stringify(pfDesc)}], { stdio: 'ignore' });\nwhile (!existsSync(${JSON.stringify(pfPidFile)})) await new Promise((r) => setTimeout(r, 15));\nprocess.exit(0);\n`);
  const pfRes = await runSharedPreflight(`${JSON.stringify(process.execPath)} ${JSON.stringify(pfLaunch)}`, {
    cwd: pfDir,
    env: { PATH: process.env.PATH, HOME: process.env.HOME },
    logPath: path.join(pfDir, 'pf.log'),
    children: new Set(),
    signal: null,
  });
  assert.equal(pfRes, null);
  const pfPid = Number(readFileSync(pfPidFile, 'utf8').trim());
  let pfAlive = true;
  try { process.kill(pfPid, 0); } catch { pfAlive = false; }
  assert.equal(pfAlive, false, 'preflight background descendant must be dead before returning');

  // 2. Shared scheduler reserves FULL fixedSpecs count and waits when capacity is constrained (P1 #7).
  const schedDir = mkdtempSync(path.join(os.tmpdir(), 'ss-sched-fixed-'));
  t.after(() => rmSync(schedDir, { recursive: true, force: true }));
  const sharedCfg = {
    scheduler: { mode: 'shared', waitTimeoutSec: 0, pollIntervalMs: 25 },
    ports: { app: 3100, database: 33100, step: 1, services: 38000, autoReplan: true },
    shards: { max: 4, perShard: { cpuThreads: 2, ramGiB: 1, diskGiB: 1 }, reserve: { ramGiB: 0, diskGiB: 0 } },
    app: { start: 'node s.js' },
    database: { provider: 'mariadb', isolateNetwork: false },
    network: { internal: false },
    services: {},
    portPinned: { app: false, database: false, services: false },
  };
  const maria = { name: 'mariadb', layoutPorts: (slot, ports) => ({ db: { host: '127.0.0.1', port: ports.database + slot } }) };
  const first = await admitRun({
    runId: 'aaaa1111', root: schedDir, config: sharedCfg, provider: maria,
    shardSpecs: [{ index: 1, slotIndex: 1 }, { index: 2, slotIndex: 2 }], groups: 2,
    hostProbe: { cpuThreads: 4, availableGiB: 8, freeGiB: 20 },
    baseDir: schedDir, dockerEngineId: 'eng-fixed', checkFree: async () => true,
  });
  assert.equal(first.allocation.shards, 2);
  await assert.rejects(() => admitRun({
    runId: 'bbbb2222', root: schedDir, config: sharedCfg, provider: maria,
    shardSpecs: [{ index: 1, slotIndex: 1 }, { index: 2, slotIndex: 2 }], groups: 2,
    hostProbe: { cpuThreads: 4, availableGiB: 8, freeGiB: 20 },
    baseDir: schedDir, dockerEngineId: 'eng-fixed', checkFree: async () => true,
  }), /waiting for host capacity/);
  first.release();

  // 3. Worker PREPARE rejects path-traversal runId before touching filesystem (P1 #15).
  const wRoot = mkdtempSync(path.join(os.tmpdir(), 'ss-dist-trav-'));
  t.after(() => rmSync(wRoot, { recursive: true, force: true }));
  makeFakeProject(wRoot);
  const wTr = createChildProcessTransport({ id: 'w1', transport: 'ssh' }, { cliPath: CLI, workspace: wRoot });
  const waitMsg = (type) => new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error(`timeout ${type}`)), 10000);
    const off = wTr.onMessage((m) => { if (m.type === type) { clearTimeout(timer); off(); resolve(m); } });
  });
  const helloP = waitMsg('HELLO_ACK');
  wTr.send({ type: 'HELLO', workerId: 'w1' });
  await helloP;
  const prepP = waitMsg('PREPARE_ACK');
  wTr.send({
    type: 'PREPARE',
    runId: '../evil',
    planHash: 'a'.repeat(64),
    workerId: 'w1',
    shards: [{ index: 1, slotIndex: 1, attemptId: 'att1', groups: [{ project: 'node-test', file: 'a.test.mjs' }], tests: ['node-test|a.test.mjs|a.test.mjs'] }],
  });
  const prepAck = await prepP;
  assert.equal(prepAck.ok, false);
  assert.match(prepAck.error, /runId|phase/i);
  wTr.send({ type: 'SHUTDOWN' });
  await wTr.close();

  // 4. Monitor v2: two runs naming SSH worker "remote" on distinct hostIds do NOT conflict; local worker retains pids (P1 #16).
  const md1 = mkdtempSync(path.join(os.tmpdir(), 'ss-mon-h1-'));
  const md2 = mkdtempSync(path.join(os.tmpdir(), 'ss-mon-h2-'));
  t.after(() => { rmSync(md1, { recursive: true, force: true }); rmSync(md2, { recursive: true, force: true }); });
  const makeDistData = (rid, hostId) => {
    const pl = { planHash: 'h', shards: [{ index: 1, slotIndex: 1, workerId: 'remote', ms: 100 }, { index: 2, slotIndex: 1, workerId: 'local', ms: 100 }], byWorker: new Map([['remote', [{ index: 1 }]], ['local', [{ index: 2 }]]]) };
    const st = createDistributedStatus(rid === '1111aaaa' ? md1 : md2, rid, { database: { provider: 'mariadb' }, runner: { type: 'node-test' } }, pl, [
      { id: 'remote', transport: 'ssh', host: hostId, hostId, maxShards: 1 },
      { id: 'local', transport: 'local', maxShards: 1 },
    ]);
    st.phase('running');
    st.update(1, { state: 'testing', ports: { db: 33201 } });
    st.update(2, { state: 'testing', ports: { app: 3101 + (rid === '1111aaaa' ? 0 : 10) }, pids: { app: process.pid } });
    return JSON.parse(readFileSync(path.join(rid === '1111aaaa' ? md1 : md2, 'status.json'), 'utf8'));
  };
  const d1 = makeDistData('1111aaaa', 'engine-vm-1');
  const d2 = makeDistData('2222bbbb', 'engine-vm-2');
  assert.deepEqual(d1.shards[1].pids, { app: process.pid });
  const fr = snapshot([
    { runId: '1111aaaa', pid: process.pid, alive: true, root: md1, startedAt: new Date().toISOString(), runDir: md1, data: d1 },
    { runId: '2222bbbb', pid: process.pid, alive: true, root: md2, startedAt: new Date().toISOString(), runDir: md2, data: d2 },
  ], { rows: [{ pid: process.pid, ppid: 1, cpu: 0, ram: 10 }], ports: new Map([[3101, { pid: process.pid, docker: false }]]), docker: new Map() });
  assert.equal(fr.runs[0].portConflicts.length, 0);
  assert.equal(fr.runs[1].portConflicts.length, 0);
  assert.equal(fr.runs[0].shards[1].ports.app.status, 'bound');

  // 5. Distributed skips: 'file' reuses readSkips and rejects empty reason (P1 #19).
  const skRoot = mkdtempSync(path.join(os.tmpdir(), 'ss-dist-skip-'));
  t.after(() => rmSync(skRoot, { recursive: true, force: true }));
  makeFakeProject(skRoot, { configExtra: "skips: 'file'," });
  writeFileSync(path.join(skRoot, 'shardstack.skips.json'), JSON.stringify({ 'node-test|a.test.mjs|a.test.mjs': '' }));
  const skCfg = path.join(skRoot, 'workers.json');
  writeFileSync(skCfg, JSON.stringify({ workers: [{ id: 'local', transport: 'local', maxShards: 1 }] }));
  await assert.rejects(() => runDistributedCommand({ root: skRoot, workersFile: skCfg, deps: makeFakeDeps('x') }), /reason|skip/i);

  // 6. Worker rejects forged PREPARE groups & repeated HELLO unconditionally using a fake docker shim (P1 #6, P1 #7).
  const fakeBin = mkdtempSync(path.join(os.tmpdir(), 'ss-fake-docker-'));
  t.after(() => rmSync(fakeBin, { recursive: true, force: true }));
  const fakeDocker = path.join(fakeBin, 'docker');
  writeFileSync(fakeDocker, `#!/bin/sh
case "$*" in
  *"context inspect"*) echo "unix:///var/run/docker.sock" ;;
  *"ServerVersion"*) echo "27.0.0" ;;
  *"{{.ID}}"*) echo "eng-fake-worker-1" ;;
  *) exit 0 ;;
esac
`);
  chmodSync(fakeDocker, 0o755);
  const gRoot = mkdtempSync(path.join(os.tmpdir(), 'ss-dist-grp-'));
  t.after(() => rmSync(gRoot, { recursive: true, force: true }));
  makeFakeProject(gRoot, { testFiles: ['a.test.mjs', 'b.test.mjs'] });
  const gTr = createChildProcessTransport({ id: 'w1', transport: 'ssh' }, {
    cliPath: CLI, workspace: gRoot, env: { PATH: `${fakeBin}:${process.env.PATH}`, HOME: process.env.HOME },
  });
  const gWait = (type) => new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error(`timeout ${type}`)), 10000);
    const off = gTr.onMessage((m) => { if (m.type === type) { clearTimeout(timer); off(); resolve(m); } });
  });
  const gh1 = gWait('HELLO_ACK');
  gTr.send({ type: 'HELLO', workerId: 'w1' });
  const hAck = await gh1;
  assert.equal(hAck.ok, true, `expected HELLO_ACK ok=true with fake docker shim, got: ${JSON.stringify(hAck.problems)}`);
  const gh2 = gWait('HELLO_ACK');
  gTr.send({ type: 'HELLO', workerId: 'w1' });
  assert.equal((await gh2).ok, false);
  const gp = gWait('PREPARE_ACK');
  gTr.send({
    type: 'PREPARE', runId: 'abcd1234', planHash: 'a'.repeat(64), workerId: 'w1',
    shards: [{ index: 1, slotIndex: 1, attemptId: 'att1', groups: [{ project: 'node-test', file: 'b.test.mjs' }], tests: ['node-test|a.test.mjs|a.test.mjs'] }],
  });
  const gpAck = await gp;
  assert.equal(gpAck.ok, false);
  assert.match(gpAck.error, /groups/i);
  gTr.send({ type: 'SHUTDOWN' });
  await gTr.close();

  // 7. Coordinator re-check regressions: worker source drift retains healthy sibling timings (P1 #11),
  //    cross-worker SHARD_UPDATE ignored (P1 #12), literal secret NOT rebroadcast in CANCEL_SETUP (P1 #8),
  //    unused worker marked 'unused'/'not_started' (P2 #14).
  const cRoot = mkdtempSync(path.join(os.tmpdir(), 'ss-dist-r2-'));
  t.after(() => rmSync(cRoot, { recursive: true, force: true }));
  makeFakeProject(cRoot, { testFiles: ['a.test.mjs', 'b.test.mjs'] });
  const { captureWorkerParity } = await import('../src/distributed/parity.mjs');
  const { loadConfig } = await import('../src/config.mjs');
  const { getProvider } = await import('../src/providers/index.mjs');
  const { hashInventory } = await import('../src/distributed/protocol.mjs');
  const cCfg = await loadConfig(cRoot);
  const cParity = { ...(await captureWorkerParity({ root: cRoot, config: cCfg, provider: getProvider('mariadb'), pwSearchDirs: [cRoot], runCmd: async () => ({ code: 0, out: 'eng-coord\n', err: '' }) })), platform: 'linux' };
  const cInv = hashInventory(['node-test|a.test.mjs|a.test.mjs', 'node-test|b.test.mjs|b.test.mjs'], []);
  const cCfgDir = mkdtempSync(path.join(os.tmpdir(), 'ss-dist-r2-cfg-'));
  t.after(() => rmSync(cCfgDir, { recursive: true, force: true }));
  const cWorkers = path.join(cCfgDir, 'workers.json');
  writeFileSync(cWorkers, JSON.stringify({
    workers: [
      { id: 'spare', transport: 'ssh', host: 'vm-c', workspace: '/srv/proj', maxShards: 1 },
      { id: 'local', transport: 'local', maxShards: 1 },
      { id: 'remote', transport: 'ssh', host: 'vm-b', workspace: '/srv/proj', maxShards: 1 },
    ],
  }));

  const driftExit = await runDistributedCommand({
    root: cRoot, workersFile: cWorkers,
    deps: makeFakeDeps(cParity.git.head, cParity),
    transportFactory: (w) => makeFakeTransport(w, {
      engineId: `eng-${w.id}`, hostname: w.id, commit: cParity.git.head,
      configHash: cParity.effectiveConfigHash, invHash: cInv,
      shardstackVersion: cParity.shardstackVersion, lockfileHash: cParity.lockfileHash,
      onStart: ({ emit, runId, planHash, assigned }) => {
        for (const s of assigned) {
          const file = s.groups[0].file;
          emit({
            type: 'SHARD_RESULT', runId, planHash, workerId: w.id, shardIndex: s.index, slotIndex: s.slotIndex, attemptId: s.attemptId,
            exitCode: 0, cleanupStatus: 'confirmed',
            report: { config: { metadata: { shardstack: { mode: 'run', runId, shard: s.index } } }, suites: [{ title: file, file, specs: [{ title: file, file, tests: [{ projectName: 'node-test', status: 'expected', annotations: [], nodeCases: [{ key: `node-test|${file}|case:${file}`, status: 'passed' }], nodeTotal: 1, results: [{ duration: 120, status: 'passed', annotations: [] }] }] }] }] },
          });
        }
        if (w.id === 'local') {
          emit({ type: 'SHARD_UPDATE', runId, planHash, workerId: w.id, shardIndex: 2, patch: { state: 'failed', workerId: 'hacked', transport: 'evil' } });
        }
        emit({ type: 'RUN_DONE', runId, planHash, workerId: w.id, cleanupStatus: 'confirmed', sourceAfter: { isGit: true, head: cParity.git.head, clean: w.id !== 'remote' } });
      },
    }),
  });
  assert.equal(driftExit, 2);
  const driftSummary = JSON.parse(readFileSync(path.join(cRoot, '.shardstack', 'last-run.json'), 'utf8'));
  assert.ok(driftSummary.problems.some((p) => p.code === 'WORKER_SOURCE_CHANGED'));
  assert.equal(driftSummary.timingStats.accepted, 1);
  assert.equal(driftSummary.timingStats.pruned, false);
  const spareWorker = driftSummary.workers.find((x) => x.id === 'spare');
  assert.equal(spareWorker.allocatedShards, 0);
  assert.equal(spareWorker.cleanupStatus, 'not_started');
  const driftStatus = JSON.parse(readFileSync(path.join(cRoot, '.shardstack', 'runs', driftSummary.runId, 'status.json'), 'utf8'));
  assert.equal(driftStatus.workers.find((x) => x.id === 'spare').state, 'unused');
  assert.equal(driftStatus.shards.find((x) => x.index === 2).workerId, 'remote');

  // Verify CANCEL_SETUP never rebroadcasts literal secret detail to sibling SSH worker (P1 #8).
  const cancelReasons = [];
  await runDistributedCommand({
    root: cRoot, workersFile: cWorkers,
    deps: makeFakeDeps(cParity.git.head, cParity),
    transportFactory: (w) => {
      const tr = makeFakeTransport(w, {
        engineId: `eng-${w.id}`, hostname: w.id, commit: cParity.git.head,
        configHash: cParity.effectiveConfigHash, invHash: cInv,
        shardstackVersion: cParity.shardstackVersion, lockfileHash: cParity.lockfileHash,
        onStart: ({ emit, runId, planHash, assigned, receivedControl }) => {
          if (w.id === 'local') {
            emit({ type: 'SHARD_SETUP_FAILED', runId, planHash, workerId: w.id, shardIndex: assigned[0].index, detail: 'LEAK_TOKEN_XYZ_999' });
            for (const s of assigned) emit({ type: 'SHARD_RESULT', runId, planHash, workerId: w.id, shardIndex: s.index, slotIndex: s.slotIndex, attemptId: s.attemptId, exitCode: null, report: null, setupError: 'setup err', cleanupStatus: 'confirmed' });
            emit({ type: 'RUN_DONE', runId, planHash, workerId: w.id, cleanupStatus: 'confirmed', sourceAfter: { isGit: true, head: cParity.git.head, clean: true } });
          } else {
            setTimeout(() => {
              for (const m of receivedControl) if (m.type === 'CANCEL_SETUP') cancelReasons.push(m.reason);
              for (const s of assigned) emit({ type: 'SHARD_RESULT', runId, planHash, workerId: w.id, shardIndex: s.index, slotIndex: s.slotIndex, attemptId: s.attemptId, exitCode: null, report: null, cancelled: true, cleanupStatus: 'confirmed' });
              emit({ type: 'RUN_DONE', runId, planHash, workerId: w.id, cleanupStatus: 'confirmed', sourceAfter: { isGit: true, head: cParity.git.head, clean: true } });
            }, 30);
          }
        },
      });
      return tr;
    },
  });
  assert.ok(cancelReasons.length > 0);
  assert.equal(cancelReasons.some((r) => r.includes('LEAK_TOKEN_XYZ_999')), false);
});
