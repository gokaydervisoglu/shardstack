import { test } from 'node:test';
import assert from 'node:assert/strict';
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { ConfigError } from '../src/config.mjs';
import { PassThrough } from 'node:stream';
import { captureGitState, computeEffectiveConfigHash, parsePorcelainEntries, parsePorcelainZ } from '../src/distributed/parity.mjs';
import {
  acceptDistributedResults,
  aggregateDistributedMetrics,
  createDistributedPlan,
  createNdjsonChannel,
  projectMinimalReport,
  validateRunnerReportStructure,
} from '../src/distributed/protocol.mjs';
import { captureWorkerParity, verifyParityMatch } from '../src/distributed/parity.mjs';
import { buildRemoteWorkerCommand, buildSshArgs, buildSshClientEnv } from '../src/distributed/transport.mjs';
import { validateWorkersConfig } from '../src/distributed/workers-config.mjs';
import { layoutShards, planDistributedShards } from '../src/plan.mjs';
import { fileMatcher, supportProjectsByProject } from '../src/playwright.mjs';
import { effectivePortPlan } from '../src/ports.mjs';
import { getProvider } from '../src/providers/index.mjs';
import { evaluate } from '../src/report.mjs';
import { mergeRunnerReports } from '../src/runners/index.mjs';

const makeNodeReport = (runId, shard, file, cases) => ({
  config: { metadata: { shardstack: { mode: 'run', runId, shard } } },
  suites: [{
    title: file,
    file,
    specs: [{
      title: file,
      file,
      tests: [{
        projectName: 'node-test',
        status: cases.some((c) => c.status === 'failed') ? 'unexpected' : 'expected',
        annotations: [],
        nodeCases: cases,
        nodeTotal: cases.length,
        results: [{ duration: 100, status: cases.some((c) => c.status === 'failed') ? 'failed' : 'passed', annotations: [] }],
      }],
    }],
  }],
});

const makePwReport = (runId, shard, project, file, title, { status = 'expected', lastStatus = 'passed', errors = [] } = {}) => ({
  errors,
  config: { metadata: { shardstack: { mode: 'run', runId, shard } } },
  suites: [{
    title: file,
    file,
    specs: [{
      title,
      file,
      tests: [{
        projectName: project,
        status,
        annotations: [],
        results: [{ duration: 150, status: lastStatus, annotations: [] }],
      }],
    }],
  }],
});

test('layoutShards & planDistributedShards decouple global index (1..12) from local slotIndex (1..4 / 1..8) (#11)', () => {
  const tests = Array.from({ length: 12 }, (_, i) => ({
    key: `node-test|t${i + 1}.test.mjs|t${i + 1}.test.mjs`,
    project: 'node-test',
    file: `t${i + 1}.test.mjs`,
  }));
  const dist = planDistributedShards(tests, {}, [
    { workerId: 'local', shards: 4 },
    { workerId: 'remote', shards: 8 },
  ]);
  assert.equal(dist.totalShards, 12);
  assert.deepEqual(dist.byWorker.get('local').map((s) => s.index), [1, 2, 3, 4]);
  assert.deepEqual(dist.byWorker.get('local').map((s) => s.slotIndex), [1, 2, 3, 4]);
  assert.deepEqual(dist.byWorker.get('remote').map((s) => s.index), [5, 6, 7, 8, 9, 10, 11, 12]);
  assert.deepEqual(dist.byWorker.get('remote').map((s) => s.slotIndex), [1, 2, 3, 4, 5, 6, 7, 8]);

  const mariadb = getProvider('mariadb');
  const localLayout = layoutShards(dist.byWorker.get('local'), 'abcd1234', { app: 3100, database: 33100, step: 1 }, mariadb, null);
  const remoteLayout = layoutShards(dist.byWorker.get('remote'), 'abcd1234', { app: 3100, database: 33100, step: 1 }, mariadb, null);
  assert.equal(localLayout[0].projectId, 'ss_abcd1234_1');
  assert.equal(localLayout[0].web, 3101);
  assert.equal(localLayout[0].db.port, 33101);
  // Remote shard 5 uses global projectId ss_abcd1234_5 but host-local slot 1 (3101 / 33101)!
  assert.equal(remoteLayout[0].projectId, 'ss_abcd1234_5');
  assert.equal(remoteLayout[0].slotIndex, 1);
  assert.equal(remoteLayout[0].web, 3101);
  assert.equal(remoteLayout[0].db.port, 33101);
  assert.equal(remoteLayout[7].projectId, 'ss_abcd1234_12');
  assert.equal(remoteLayout[7].web, 3108);
  assert.equal(remoteLayout[7].db.port, 33108);

  const eff = effectivePortPlan(
    dist.byWorker.get('remote'),
    'abcd1234',
    { app: { start: 'node s.js' }, services: {}, portPinned: { app: false, database: false, services: false } },
    mariadb,
    { app: 3100, database: 33100, step: 1 },
  );
  assert.equal(eff.entries.filter((e) => e.group === 'app')[0].port, 3101);
  assert.equal(eff.entries.filter((e) => e.group === 'app')[0].shard, 5);

  // Global capacity limit enforced & trimming removes from largest worker first.
  const trimmed = planDistributedShards(tests.slice(0, 5), {}, [
    { workerId: 'local', shards: 4 },
    { workerId: 'remote', shards: 8 },
  ]);
  assert.equal(trimmed.totalShards, 5);
  assert.equal(new Set(trimmed.shards.map((s) => s.index)).size, 5);
  assert.throws(() => layoutShards([{ index: 100, slotIndex: 1 }], 'abcd1234', { app: 3100, database: 33100, step: 1 }, mariadb), /global shard index/);
  assert.throws(() => layoutShards([{ index: 1, slotIndex: 33 }], 'abcd1234', { app: 3100, database: 33100, step: 1 }, mariadb), /slotIndex/);
});

test('fileMatcher anchors exact relative path against Playwright rootDir including nested & sibling testDirs (#11)', () => {
  const unanchored = fileMatcher('login.spec.ts');
  assert.ok(unanchored.test('/repo/e2e/login.spec.ts'));
  assert.ok(unanchored.test('/repo/e2e/admin/login.spec.ts'));

  const anchored = fileMatcher('login.spec.ts', '/repo/e2e');
  assert.ok(anchored.test('/repo/e2e/login.spec.ts'));
  assert.ok(!anchored.test('/repo/e2e/admin/login.spec.ts'));
  assert.ok(!anchored.test('/other/e2e/login.spec.ts'));

  // Nested project testDir: Playwright JSON reporter emits `admin/login.spec.ts` relative to rootDir `/repo/tests`.
  const nested = fileMatcher('admin/login.spec.ts', '/repo/tests');
  assert.ok(nested.test('/repo/tests/admin/login.spec.ts'));
  assert.ok(!nested.test('/repo/tests/admin/admin/login.spec.ts'));
  assert.ok(!nested.test('/repo/tests/login.spec.ts'));

  // Sibling project testDir: reporter emits `../sibling/login.spec.ts` relative to rootDir `/repo/tests`.
  const sibling = fileMatcher('../sibling/login.spec.ts', '/repo/tests');
  assert.ok(sibling.test('/repo/sibling/login.spec.ts'));
  assert.ok(!sibling.test('/repo/tests/sibling/login.spec.ts'));
});

test('acceptDistributedResults enforces all 7 P0 integrity invariants before evaluate() (#11)', () => {
  const runId = 'abcd1234';
  const parity = { git: { head: 'aaa111', clean: true }, effectiveConfigHash: 'cfg1' };
  const makePlan = (runner = 'node-test', support = []) => createDistributedPlan({
    runId,
    provider: 'mariadb',
    runner,
    parity,
    inventory: runner === 'node-test'
      ? ['node-test|a.test.mjs|a.test.mjs', 'node-test|b.test.mjs|b.test.mjs']
      : ['chromium|a.spec.ts|a', 'chromium|b.spec.ts|b'],
    planned: runner === 'node-test'
      ? ['node-test|a.test.mjs|a.test.mjs', 'node-test|b.test.mjs|b.test.mjs']
      : ['chromium|a.spec.ts|a', 'chromium|b.spec.ts|b'],
    support,
    shardAssignments: [
      {
        index: 1, slotIndex: 1, workerId: 'w1', ms: 100,
        groups: [{ project: runner === 'node-test' ? 'node-test' : 'chromium', file: runner === 'node-test' ? 'a.test.mjs' : 'a.spec.ts' }],
        tests: [runner === 'node-test' ? 'node-test|a.test.mjs|a.test.mjs' : 'chromium|a.spec.ts|a'],
      },
      {
        index: 2, slotIndex: 1, workerId: 'w2', ms: 100,
        groups: [{ project: runner === 'node-test' ? 'node-test' : 'chromium', file: runner === 'node-test' ? 'b.test.mjs' : 'b.spec.ts' }],
        tests: [runner === 'node-test' ? 'node-test|b.test.mjs|b.test.mjs' : 'chromium|b.spec.ts|b'],
      },
    ],
  });
  const okStates = (p = 'aaa111') => new Map([
    ['w1', { cleanupStatus: 'confirmed', sourceAfter: { isGit: true, clean: true, head: p } }],
    ['w2', { cleanupStatus: 'confirmed', sourceAfter: { isGit: true, clean: true, head: p } }],
  ]);

  // 1. Swapped assignments (would pass evaluate() alone!) -> ASSIGNMENT_MISMATCH!
  const np = makePlan('node-test');
  const swapped = acceptDistributedResults(np, [
    {
      runId, planHash: np.planHash, workerId: 'w1', shardIndex: 1, attemptId: np.byIndex.get(1).attemptId, exitCode: 0, cleanupStatus: 'confirmed',
      report: makeNodeReport(runId, 1, 'b.test.mjs', [{ key: 'node-test|b.test.mjs|case:b', status: 'passed' }]),
    },
    {
      runId, planHash: np.planHash, workerId: 'w2', shardIndex: 2, attemptId: np.byIndex.get(2).attemptId, exitCode: 0, cleanupStatus: 'confirmed',
      report: makeNodeReport(runId, 2, 'a.test.mjs', [{ key: 'node-test|a.test.mjs|case:a', status: 'passed' }]),
    },
  ], okStates());
  assert.ok(swapped.extraProblems.some((p) => p.code === 'ASSIGNMENT_MISMATCH'));

  // 2. Duplicate shard index result -> DUPLICATE_SHARD_RESULT!
  const dup = acceptDistributedResults(np, [
    {
      runId, planHash: np.planHash, workerId: 'w1', shardIndex: 1, attemptId: np.byIndex.get(1).attemptId, exitCode: 0, cleanupStatus: 'confirmed',
      report: makeNodeReport(runId, 1, 'a.test.mjs', [{ key: 'node-test|a.test.mjs|case:a', status: 'passed' }]),
    },
    {
      runId, planHash: np.planHash, workerId: 'w1', shardIndex: 1, attemptId: np.byIndex.get(1).attemptId, exitCode: 0, cleanupStatus: 'confirmed',
      report: makeNodeReport(runId, 1, 'a.test.mjs', [{ key: 'node-test|a.test.mjs|case:a', status: 'passed' }]),
    },
    {
      runId, planHash: np.planHash, workerId: 'w2', shardIndex: 2, attemptId: np.byIndex.get(2).attemptId, exitCode: 0, cleanupStatus: 'confirmed',
      report: makeNodeReport(runId, 2, 'b.test.mjs', [{ key: 'node-test|b.test.mjs|case:b', status: 'passed' }]),
    },
  ], okStates());
  assert.ok(dup.extraProblems.some((p) => p.code === 'DUPLICATE_SHARD_RESULT'));

  // 3. Omitted nodeCases -> NODE_INVALID_REPORT!
  const noCasesReport = makeNodeReport(runId, 1, 'a.test.mjs', []);
  delete noCasesReport.suites[0].specs[0].tests[0].nodeCases;
  const omitted = acceptDistributedResults(np, [
    {
      runId, planHash: np.planHash, workerId: 'w1', shardIndex: 1, attemptId: np.byIndex.get(1).attemptId, exitCode: 0, cleanupStatus: 'confirmed',
      report: noCasesReport,
    },
    {
      runId, planHash: np.planHash, workerId: 'w2', shardIndex: 2, attemptId: np.byIndex.get(2).attemptId, exitCode: 0, cleanupStatus: 'confirmed',
      report: makeNodeReport(runId, 2, 'b.test.mjs', [{ key: 'node-test|b.test.mjs|case:b', status: 'passed' }]),
    },
  ], okStates());
  assert.ok(omitted.extraProblems.some((p) => p.code === 'NODE_INVALID_REPORT'));

  // 4. exitCode: null -> SHARD_MISSING_EXIT_CODE!
  const nullExit = acceptDistributedResults(np, [
    {
      runId, planHash: np.planHash, workerId: 'w1', shardIndex: 1, attemptId: np.byIndex.get(1).attemptId, exitCode: null, cleanupStatus: 'confirmed',
      report: makeNodeReport(runId, 1, 'a.test.mjs', [{ key: 'node-test|a.test.mjs|case:a', status: 'passed' }]),
    },
  ], okStates());
  assert.ok(nullExit.extraProblems.some((p) => p.code === 'SHARD_MISSING_EXIT_CODE'));
  assert.ok(nullExit.extraProblems.some((p) => p.code === 'SHARD_MISSING_RESULT' && p.shard === 2));
  assert.ok(nullExit.extraProblems.some((p) => p.code === 'CLEANUP_UNCONFIRMED' && p.shard === 2));

  // 5. Playwright top-level errors -> RUNNER_TOP_LEVEL_ERROR!
  const pp = makePlan('playwright');
  const topErr = acceptDistributedResults(pp, [
    {
      runId, planHash: pp.planHash, workerId: 'w1', shardIndex: 1, attemptId: pp.byIndex.get(1).attemptId, exitCode: 0, cleanupStatus: 'confirmed',
      report: makePwReport(runId, 1, 'chromium', 'a.spec.ts', 'a', { errors: [{ message: 'fatal global teardown crash' }] }),
    },
    {
      runId, planHash: pp.planHash, workerId: 'w2', shardIndex: 2, attemptId: pp.byIndex.get(2).attemptId, exitCode: 0, cleanupStatus: 'confirmed',
      report: makePwReport(runId, 2, 'chromium', 'b.spec.ts', 'b'),
    },
  ], okStates());
  assert.ok(topErr.extraProblems.some((p) => p.code === 'RUNNER_TOP_LEVEL_ERROR'));

  // 6. Foreign planHash & dirty sourceAfter -> rejected!
  const foreign = acceptDistributedResults(np, [
    {
      runId, planHash: 'wrong-hash', workerId: 'w1', shardIndex: 1, attemptId: np.byIndex.get(1).attemptId, exitCode: 0, cleanupStatus: 'confirmed',
      report: makeNodeReport(runId, 1, 'a.test.mjs', [{ key: 'node-test|a.test.mjs|case:a', status: 'passed' }]),
    },
  ], okStates('dirty-head'));
  assert.ok(foreign.extraProblems.some((p) => p.code === 'DISTRIBUTED_ENVELOPE_INVALID'));
  assert.ok(foreign.extraProblems.some((p) => p.code === 'WORKER_SOURCE_CHANGED'));

  // 7. Unconfirmed cleanup ALWAYS produces blocking problem (strictCleanup: true enforced in coordinator).
  const unconf = acceptDistributedResults(np, [
    {
      runId, planHash: np.planHash, workerId: 'w1', shardIndex: 1, attemptId: np.byIndex.get(1).attemptId, exitCode: 0, cleanupStatus: 'unknown',
      report: makeNodeReport(runId, 1, 'a.test.mjs', [{ key: 'node-test|a.test.mjs|case:a', status: 'passed' }]),
    },
    {
      runId, planHash: np.planHash, workerId: 'w2', shardIndex: 2, attemptId: np.byIndex.get(2).attemptId, exitCode: 0, cleanupStatus: 'confirmed',
      report: makeNodeReport(runId, 2, 'b.test.mjs', [{ key: 'node-test|b.test.mjs|case:b', status: 'passed' }]),
    },
  ], okStates());
  assert.ok(unconf.extraProblems.some((p) => p.code === 'CLEANUP_UNCONFIRMED' && p.shard === 1));
  const verdict = evaluate({
    planned: np.planned, inventory: np.inventory, runId, shards: unconf.acceptedShards, cleanupFailed: unconf.cleanupFailed, strictCleanup: true, skips: 'reason',
  });
  assert.equal(verdict.exitCode, 2);

  // Valid clean run passes 100% cleanly.
  const valid = acceptDistributedResults(np, [
    {
      runId, planHash: np.planHash, workerId: 'w1', shardIndex: 1, attemptId: np.byIndex.get(1).attemptId, exitCode: 0, cleanupStatus: 'confirmed',
      report: makeNodeReport(runId, 1, 'a.test.mjs', [{ key: 'node-test|a.test.mjs|case:a', status: 'passed' }]),
    },
    {
      runId, planHash: np.planHash, workerId: 'w2', shardIndex: 2, attemptId: np.byIndex.get(2).attemptId, exitCode: 0, cleanupStatus: 'confirmed',
      report: makeNodeReport(runId, 2, 'b.test.mjs', [{ key: 'node-test|b.test.mjs|case:b', status: 'passed' }]),
    },
  ], okStates());
  assert.deepEqual(valid.extraProblems, []);
  assert.deepEqual(valid.cleanupFailed, []);
  assert.deepEqual([...valid.trustworthyTimingShardIndices].sort(), [1, 2]);
});

test('workers.json validation, SSH hardening, porcelain rename parsing, and skew-safe metrics (#11)', () => {
  // Valid SSH + local config.
  const cfg = validateWorkersConfig({
    workers: [
      { id: 'local', transport: 'local', maxShards: 4 },
      { id: 'remote', transport: 'ssh', host: 'test-vm', user: 'ci', port: 2222, workspace: '/srv/my app', sshOptions: ['StrictHostKeyChecking=yes'], maxShards: 8 },
    ],
  });
  const remote = cfg.workers[1];
  const cmd = buildRemoteWorkerCommand(remote);
  assert.match(cmd, /cd '\/srv\/my app'/);
  const sshArgs = buildSshArgs(remote, cmd);
  assert.ok(sshArgs.includes('-F'));
  assert.equal(sshArgs[sshArgs.indexOf('-F') + 1], '/dev/null');
  assert.ok(sshArgs.includes('ClearAllForwardings=yes'));
  assert.ok(sshArgs.includes('ControlMaster=no'));
  assert.ok(sshArgs.includes('ForwardX11=no'));
  assert.ok(sshArgs.includes('ForwardAgent=no'));
  assert.ok(sshArgs.includes('Tunnel=no'));
  assert.ok(sshArgs.includes('BatchMode=yes'));
  assert.ok(sshArgs.includes('--'));
  const withKey = buildSshArgs({ ...remote, identityFile: '/home/ci/.ssh/id_ed25519' }, cmd);
  assert.equal(withKey[withKey.indexOf('-i') + 1], '/home/ci/.ssh/id_ed25519');
  assert.ok(withKey.includes('IdentitiesOnly=yes'));
  const cleanEnv = buildSshClientEnv({ PATH: '/usr/bin', HOME: '/home/u', TERM: 'xterm', LANG: 'C.UTF-8', DOCKER_HOST: 'tcp://bad', SHARDSTACK_SECRET: 'nope', AWS_SECRET_ACCESS_KEY: 'nope' });
  assert.deepEqual(cleanEnv, { PATH: '/usr/bin', HOME: '/home/u' });

  // Reject option injection, non-allowlisted SSH options, duplicate IDs, relative workspace, >1 local worker.
  assert.throws(() => validateWorkersConfig({ workers: [{ id: 'a', transport: 'ssh', host: '-oProxyCommand=id', workspace: '/srv/app' }] }), ConfigError);
  assert.throws(() => validateWorkersConfig({ workers: [{ id: 'a', transport: 'ssh', host: 'vm', workspace: '/srv/app', sshOptions: ['ProxyCommand=nc x 22'] }] }), ConfigError);
  assert.throws(() => validateWorkersConfig({ workers: [{ id: 'a', transport: 'ssh', host: 'vm', workspace: '/srv/app', sshOptions: ['ForwardAgent=yes'] }] }), ConfigError);
  assert.throws(() => validateWorkersConfig({ workers: [{ id: 'a', transport: 'ssh', host: 'vm', workspace: '/srv/app', sshOptions: ['LocalForward=8080 localhost:80'] }] }), ConfigError);
  assert.throws(() => validateWorkersConfig({ workers: [{ id: 'a', transport: 'ssh', host: 'vm', workspace: '/srv/app', sshOptions: ['RemoteForward=8080 localhost:80'] }] }), ConfigError);
  assert.throws(() => validateWorkersConfig({ workers: [{ id: 'a', transport: 'ssh', host: 'vm', workspace: '/srv/app', sshOptions: ['ControlMaster=auto'] }] }), ConfigError);
  assert.throws(() => validateWorkersConfig({ workers: [{ id: 'a', transport: 'ssh', host: 'vm', workspace: '/srv/app', identityFile: 'relative/key' }] }), ConfigError);
  assert.throws(() => validateWorkersConfig({ workers: [{ id: 'a', transport: 'ssh', host: 'vm', workspace: 'relative/path' }] }), ConfigError);
  assert.throws(() => validateWorkersConfig({ workers: [{ id: 'a', transport: 'local' }, { id: 'b', transport: 'local' }] }), ConfigError);

  // Porcelain -z parser captures BOTH destination and original paths on renames.
  assert.deepEqual(parsePorcelainZ('R  new-name.ts\0old-name.ts\0M  app.ts\0'), ['new-name.ts', 'old-name.ts', 'app.ts']);

  // Multi-host metrics never union cross-host timestamps (immune to NTP clock skew).
  const metrics = aggregateDistributedMetrics(
    new Map([
      ['w1', { shardsWallMs: 5000, phases: { test: { wallMs: 2000 } } }],
      ['w2', { shardsWallMs: 9000, phases: { test: { wallMs: 4000 } } }],
    ]),
    [
      { index: 1, workerId: 'w1', slotIndex: 1, phases: { test: { durationMs: 2000, status: 'ok' } } },
      { index: 2, workerId: 'w2', slotIndex: 1, phases: { test: { durationMs: 4000, status: 'ok' } } },
    ],
    { cliStartedAt: 1000, cliEndedAt: 11000, provider: 'mariadb' },
  );
  assert.equal(metrics.cliWallMs, 10000);
  assert.equal(metrics.shardsWallMs, null);
  assert.equal(metrics.runnerWallMs, null);
  assert.equal(metrics.phases.test.wallMs, null);
  assert.equal(metrics.phases.test.sumMs, 6000);
  assert.equal(metrics.clockModel, 'coordinator-wall+worker-monotonic');
});

test('supportProjectsByProject & acceptDistributedResults scope required support projects per shard (#11)', () => {
  const byProj = supportProjectsByProject([
    { name: 'cleanup' },
    { name: 'setup', teardown: 'cleanup' },
    { name: 'chromium', dependencies: ['setup'] },
    { name: 'api' },
  ]);
  assert.deepEqual(byProj, {
    setup: ['cleanup'],
    chromium: ['cleanup', 'setup'],
  });

  const runId = 'abcd1234';
  const parity = { git: { head: 'aaa111', clean: true }, effectiveConfigHash: 'cfg1' };
  const plan = createDistributedPlan({
    runId,
    provider: 'mariadb',
    runner: 'playwright',
    parity,
    inventory: ['setup|auth.setup.ts|auth', 'chromium|ui.spec.ts|ui', 'api|health.spec.ts|health'],
    planned: ['chromium|ui.spec.ts|ui', 'api|health.spec.ts|health'],
    support: ['setup'],
    supportByProject: { chromium: ['setup'] },
    shardAssignments: [
      {
        index: 1, slotIndex: 1, workerId: 'w1', ms: 100,
        groups: [{ project: 'chromium', file: 'ui.spec.ts' }],
        tests: ['chromium|ui.spec.ts|ui'],
      },
      {
        index: 2, slotIndex: 1, workerId: 'w2', ms: 100,
        groups: [{ project: 'api', file: 'health.spec.ts' }],
        tests: ['api|health.spec.ts|health'],
      },
    ],
  });
  const okStates = new Map([
    ['w1', { cleanupStatus: 'confirmed', sourceAfter: { isGit: true, clean: true, head: 'aaa111' } }],
    ['w2', { cleanupStatus: 'confirmed', sourceAfter: { isGit: true, clean: true, head: 'aaa111' } }],
  ]);

  const shard1WithSetup = {
    runId, planHash: plan.planHash, workerId: 'w1', shardIndex: 1, attemptId: plan.byIndex.get(1).attemptId, exitCode: 0, cleanupStatus: 'confirmed',
    report: {
      errors: [],
      config: { metadata: { shardstack: { mode: 'run', runId, shard: 1 } } },
      suites: [
        {
          title: 'auth.setup.ts',
          file: 'auth.setup.ts',
          specs: [{ title: 'auth', file: 'auth.setup.ts', tests: [{ projectName: 'setup', status: 'expected', annotations: [], results: [{ duration: 50, status: 'passed', annotations: [] }] }] }],
        },
        {
          title: 'ui.spec.ts',
          file: 'ui.spec.ts',
          specs: [{ title: 'ui', file: 'ui.spec.ts', tests: [{ projectName: 'chromium', status: 'expected', annotations: [], results: [{ duration: 150, status: 'passed', annotations: [] }] }] }],
        },
      ],
    },
  };
  const shard2ApiOnly = {
    runId, planHash: plan.planHash, workerId: 'w2', shardIndex: 2, attemptId: plan.byIndex.get(2).attemptId, exitCode: 0, cleanupStatus: 'confirmed',
    report: makePwReport(runId, 2, 'api', 'health.spec.ts', 'health'),
  };

  // Shard 2 runs only `api` (no dependency on `setup`) -> passes cleanly!
  const okRes = acceptDistributedResults(plan, [shard1WithSetup, shard2ApiOnly], okStates);
  assert.deepEqual(okRes.extraProblems, []);

  // Shard 1 runs `chromium` without `setup` -> SUPPORT_PROJECT_MISSING!
  const shard1NoSetup = {
    ...shard1WithSetup,
    report: makePwReport(runId, 1, 'chromium', 'ui.spec.ts', 'ui'),
  };
  const missingRes = acceptDistributedResults(plan, [shard1NoSetup, shard2ApiOnly], okStates);
  assert.ok(missingRes.extraProblems.some((p) => p.code === 'SUPPORT_PROJECT_MISSING' && p.shard === 1));

  // Shard 1 has `setup` in `listed` (unrun) state -> SUPPORT_PROJECT_MISSING!
  const shard1ListedSetup = {
    ...shard1WithSetup,
    report: {
      ...shard1WithSetup.report,
      suites: [
        {
          title: 'auth.setup.ts',
          file: 'auth.setup.ts',
          specs: [{ title: 'auth', file: 'auth.setup.ts', tests: [{ projectName: 'setup', status: 'listed', annotations: [], results: [] }] }],
        },
        shard1WithSetup.report.suites[1],
      ],
    },
  };
  const listedRes = acceptDistributedResults(plan, [shard1ListedSetup, shard2ApiOnly], okStates);
  assert.ok(listedRes.extraProblems.some((p) => p.code === 'SUPPORT_PROJECT_MISSING' && p.shard === 1));
});

test('validateWorkersConfig allows ports.step: 1 for non-supabase workers (#11)', () => {
  const cfg = validateWorkersConfig({
    workers: [
      { id: 'local', transport: 'local', maxShards: 2, ports: { database: 33400, step: 1 } },
    ],
  });
  assert.equal(cfg.workers[0].ports.step, 1);
  assert.throws(() => validateWorkersConfig({
    workers: [{ id: 'local', transport: 'local', ports: { step: 0 } }],
  }), ConfigError);
});

test('createNdjsonChannel preserves split multibyte UTF-8 characters and enforces raw-byte limit (#11)', () => {
  const rx = new PassThrough();
  const tx = new PassThrough();
  const received = [];
  const errors = [];
  createNdjsonChannel(rx, tx, {
    maxLineBytes: 128,
    onMessage: (m) => received.push(m),
    onError: (e) => errors.push(e),
  });
  const payload = Buffer.from(`${JSON.stringify({ v: 1, type: 'ECHO', text: 'Türkçe ğşıöüç testi' })}\n`, 'utf8');
  const idxG = payload.indexOf(Buffer.from('ğ', 'utf8'));
  assert.ok(idxG > 0);
  // Split right inside the 2-byte UTF-8 character 'ğ'.
  rx.write(payload.subarray(0, idxG + 1));
  rx.write(payload.subarray(idxG + 1));
  assert.equal(errors.length, 0);
  assert.equal(received.length, 1);
  assert.equal(received[0].text, 'Türkçe ğşıöüç testi');

  // Enforce raw-byte maxLineBytes even without trailing newline.
  rx.write(Buffer.alloc(200, 0x61));
  assert.ok(errors.some((e) => /maxLineBytes/.test(e.message)));
});

test('acceptDistributedResults rejects invalid RUN_DONE, malformed reports, skipped support & dirty coordinator (#11)', () => {
  const runId = 'abcd1234';
  const parity = { git: { head: 'aaa111', clean: true }, effectiveConfigHash: 'cfg1' };
  const plan = createDistributedPlan({
    runId,
    provider: 'mariadb',
    runner: 'node-test',
    parity,
    inventory: ['node-test|a.test.mjs|a.test.mjs', 'node-test|b.test.mjs|b.test.mjs'],
    planned: ['node-test|a.test.mjs|a.test.mjs', 'node-test|b.test.mjs|b.test.mjs'],
    shardAssignments: [
      { index: 1, slotIndex: 1, workerId: 'w1', ms: 100, groups: [{ project: 'node-test', file: 'a.test.mjs' }], tests: ['node-test|a.test.mjs|a.test.mjs'] },
      { index: 2, slotIndex: 1, workerId: 'w2', ms: 100, groups: [{ project: 'node-test', file: 'b.test.mjs' }], tests: ['node-test|b.test.mjs|b.test.mjs'] },
    ],
  });
  const okEnvs = [
    { runId, planHash: plan.planHash, workerId: 'w1', shardIndex: 1, attemptId: plan.byIndex.get(1).attemptId, exitCode: 0, cleanupStatus: 'confirmed', report: makeNodeReport(runId, 1, 'a.test.mjs', [{ key: 'node-test|a.test.mjs|case:a', status: 'passed' }]) },
    { runId, planHash: plan.planHash, workerId: 'w2', shardIndex: 2, attemptId: plan.byIndex.get(2).attemptId, exitCode: 0, cleanupStatus: 'confirmed', report: makeNodeReport(runId, 2, 'b.test.mjs', [{ key: 'node-test|b.test.mjs|case:b', status: 'passed' }]) },
  ];
  const goodWs = () => ({ receivedDone: true, cleanupStatus: 'confirmed', cleanupFailed: [], sourceAfter: { isGit: true, clean: true, head: 'aaa111' } });

  // RUN_DONE with aborted + missing sourceAfter must NEVER pass and blocks timings for that worker.
  const abortedRes = acceptDistributedResults(plan, okEnvs, new Map([
    ['w1', goodWs()],
    ['w2', { receivedDone: true, cleanupStatus: 'confirmed', aborted: 'coordinator lease expired', sourceAfter: null }],
  ]));
  assert.ok(abortedRes.extraProblems.some((p) => p.code === 'WORKER_ABORTED'));
  assert.ok(abortedRes.extraProblems.some((p) => p.code === 'WORKER_SOURCE_CHANGED'));
  assert.deepEqual([...abortedRes.trustworthyTimingShardIndices], [1]);

  // Fatal error, duplicate RUN_DONE, and bogus cleanupStatus all fail with exit 2.
  const fatalRes = acceptDistributedResults(plan, okEnvs, new Map([
    ['w1', { ...goodWs(), duplicateDone: true, fatalError: { code: 'BOOM', detail: 'boom' } }],
    ['w2', { ...goodWs(), cleanupStatus: 'maybe' }],
  ]));
  assert.ok(fatalRes.extraProblems.some((p) => p.code === 'DUPLICATE_WORKER_DONE'));
  assert.ok(fatalRes.extraProblems.some((p) => p.code === 'WORKER_FATAL_ERROR'));
  assert.ok(fatalRes.cleanupFailed.includes(2));
  assert.equal(fatalRes.trustworthyTimingShardIndices.size, 0);

  // Malformed cleanupFailed: ['1'] and string clean: 'false' MUST fail with exit 2 & 0 timings (P0 #2).
  const malformedDone = acceptDistributedResults(plan, okEnvs, new Map([
    ['w1', { receivedDone: true, cleanupStatus: 'confirmed', cleanupFailed: ['1'], sourceAfter: { isGit: true, clean: 'false', head: 'aaa111' } }],
    ['w2', { receivedDone: true, cleanupStatus: 'confirmed', cleanupFailed: [2], sourceAfter: { isGit: true, clean: true, head: 'aaa111' } }],
  ]));
  assert.ok(malformedDone.extraProblems.some((p) => p.code === 'DISTRIBUTED_ENVELOPE_INVALID'));
  assert.ok(malformedDone.extraProblems.some((p) => p.code === 'WORKER_SOURCE_CHANGED'));
  assert.ok(malformedDone.cleanupFailed.includes(1) && malformedDone.cleanupFailed.includes(2));
  assert.equal(malformedDone.trustworthyTimingShardIndices.size, 0);

  // Contradictory node-test reports -> NODE_INVALID_REPORT (P0 #3, Round-3).
  const contraNode = makeNodeReport(runId, 1, 'a.test.mjs', [{ key: 'node-test|a.test.mjs|case:a', status: 'passed' }]);
  contraNode.suites[0].specs[0].tests[0].status = 'unexpected';
  contraNode.suites[0].specs[0].tests[0].results[0].status = 'failed';
  assert.equal(validateRunnerReportStructure(contraNode, 'node-test').ok, false);
  const contraNodeRes = acceptDistributedResults(plan, [
    { ...okEnvs[0], exitCode: 0, report: contraNode },
    okEnvs[1],
  ], new Map([['w1', goodWs()], ['w2', goodWs()]]));
  assert.ok(contraNodeRes.extraProblems.some((p) => p.code === 'NODE_INVALID_REPORT'));

  const todoTimedOut = makeNodeReport(runId, 1, 'a.test.mjs', [{ key: 'node-test|a.test.mjs|case:t', status: 'todo' }]);
  todoTimedOut.suites[0].specs[0].tests[0].status = 'listed';
  todoTimedOut.suites[0].specs[0].tests[0].results[0].status = 'timedOut';
  assert.equal(validateRunnerReportStructure(todoTimedOut, 'node-test').ok, false);
  const todoRes = acceptDistributedResults(plan, [
    { ...okEnvs[0], exitCode: 0, report: todoTimedOut },
    okEnvs[1],
  ], new Map([['w1', goodWs()], ['w2', goodWs()]]));
  assert.ok(todoRes.extraProblems.some((p) => p.code === 'NODE_INVALID_REPORT'));

  // Playwright expected-failure contradictions rejected while unexpected pass stays exit 1 (P0 #3, Round-3).
  const contraPwExpected = {
    errors: [],
    config: { metadata: { shardstack: { mode: 'run', runId, shard: 1 } } },
    suites: [{ title: 'f.spec.ts', file: 'f.spec.ts', specs: [{ title: 'f', file: 'f.spec.ts', tests: [{ projectName: 'chromium', status: 'expected', expectedStatus: 'failed', annotations: [{ type: 'fail' }], results: [{ status: 'passed', duration: 10, annotations: [] }] }] }] }],
  };
  assert.equal(validateRunnerReportStructure(contraPwExpected, 'playwright').ok, false);

  // Failed Playwright support project with missing or invalid status must be rejected (P0 Round-4).
  const badSupportMissingStatus = {
    errors: [],
    config: { metadata: { shardstack: { mode: 'run', runId, shard: 1 } } },
    suites: [
      { title: 'auth.setup.ts', file: 'auth.setup.ts', specs: [{ title: 'auth', file: 'auth.setup.ts', tests: [{ projectName: 'setup', annotations: [], results: [{ status: 'failed', duration: 10, annotations: [] }] }] }] },
      { title: 'ui.spec.ts', file: 'ui.spec.ts', specs: [{ title: 'ui', file: 'ui.spec.ts', tests: [{ projectName: 'chromium', status: 'expected', annotations: [], results: [{ status: 'passed', duration: 10, annotations: [] }] }] }] },
    ],
  };
  assert.equal(validateRunnerReportStructure(badSupportMissingStatus, 'playwright', new Set(['setup'])).ok, false);
  const badSupportInvalidStatus = structuredClone(badSupportMissingStatus);
  badSupportInvalidStatus.suites[0].specs[0].tests[0].status = 'failed';
  assert.equal(validateRunnerReportStructure(badSupportInvalidStatus, 'playwright', new Set(['setup'])).ok, false);

  // Cancelled envelope with malformed report discards report instead of crashing evaluate() (P1 #9).
  const cancelledMalformed = acceptDistributedResults(plan, [
    { ...okEnvs[0], cancelled: true, exitCode: null, report: { config: { metadata: { shardstack: { mode: 'run', runId, shard: 1 } } }, suites: [null] } },
    okEnvs[1],
  ], new Map([['w1', goodWs()], ['w2', goodWs()]]));
  assert.equal(cancelledMalformed.acceptedShards[0].report, null);

  // Unnamed Playwright project with dependency still enforces setup verification (P0 #4).
  assert.deepEqual(supportProjectsByProject([{ name: 'setup' }, { dependencies: ['setup'] }]), { '': ['setup'] });
  const unnamedPlan = createDistributedPlan({
    runId, provider: 'mariadb', runner: 'playwright', parity,
    inventory: ['setup|auth.setup.ts|auth', '|home.spec.ts|home'],
    planned: ['|home.spec.ts|home'],
    support: ['setup'],
    supportTests: ['setup|auth.setup.ts|auth'],
    supportByProject: { '': ['setup'] },
    shardAssignments: [
      { index: 1, slotIndex: 1, workerId: 'w1', ms: 100, groups: [{ project: '', file: 'home.spec.ts' }], tests: ['|home.spec.ts|home'] },
    ],
  });
  const unnamedMissing = acceptDistributedResults(unnamedPlan, [
    { runId, planHash: unnamedPlan.planHash, workerId: 'w1', shardIndex: 1, attemptId: unnamedPlan.byIndex.get(1).attemptId, exitCode: 0, cleanupStatus: 'confirmed', report: makePwReport(runId, 1, '', 'home.spec.ts', 'home') },
  ], new Map([['w1', goodWs()]]));
  assert.ok(unnamedMissing.extraProblems.some((p) => p.code === 'SUPPORT_PROJECT_MISSING'));

  // Playwright test.fail() unexpected pass stays legitimate test failure (P1 #10).
  const unexpectedPass = {
    errors: [],
    config: { metadata: { shardstack: { mode: 'run', runId, shard: 1 } } },
    suites: [{ title: 'f.spec.ts', file: 'f.spec.ts', specs: [{ title: 'f', file: 'f.spec.ts', tests: [{ projectName: 'chromium', status: 'unexpected', expectedStatus: 'failed', annotations: [{ type: 'fail' }], results: [{ status: 'passed', duration: 10, annotations: [] }] }] }] }],
  };
  assert.equal(validateRunnerReportStructure(unexpectedPass, 'playwright').ok, true);
  assert.equal(projectMinimalReport(unexpectedPass, 'playwright').suites[0].specs[0].tests[0].expectedStatus, 'failed');

  // Coordinator source changed blocks timings globally.
  const coordDirty = acceptDistributedResults(plan, okEnvs, new Map([['w1', goodWs()], ['w2', goodWs()]]), {
    coordSourceAfter: { isGit: true, clean: false, head: 'aaa111' },
  });
  assert.ok(coordDirty.extraProblems.some((p) => p.code === 'SOURCE_CHANGED'));
  assert.equal(coordDirty.trustworthyTimingShardIndices.size, 0);

  // Malformed runner reports rejected cleanly without crashing.
  const badResults = makeNodeReport(runId, 1, 'a.test.mjs', [{ key: 'node-test|a.test.mjs|case:a', status: 'passed' }]);
  badResults.suites[0].specs[0].tests[0].results = 'bad';
  assert.equal(validateRunnerReportStructure(badResults, 'node-test').ok, false);

  const emptyResults = makeNodeReport(runId, 1, 'a.test.mjs', [{ key: 'node-test|a.test.mjs|case:a', status: 'passed' }]);
  emptyResults.suites[0].specs[0].tests[0].results = [];
  assert.equal(validateRunnerReportStructure(emptyResults, 'node-test').ok, false);

  const contradictoryPw = makePwReport(runId, 1, 'chromium', 'a.spec.ts', 'a', { status: 'expected', lastStatus: 'skipped' });
  assert.equal(validateRunnerReportStructure(contradictoryPw, 'playwright').ok, false);

  // Required Playwright support project whose tests are ALL skipped -> SUPPORT_PROJECT_SKIPPED.
  const pwPlan = createDistributedPlan({
    runId, provider: 'mariadb', runner: 'playwright', parity,
    inventory: ['setup|auth.setup.ts|auth', 'chromium|ui.spec.ts|ui'],
    planned: ['chromium|ui.spec.ts|ui'],
    support: ['setup'],
    supportTests: ['setup|auth.setup.ts|auth'],
    supportByProject: { chromium: ['setup'] },
    shardAssignments: [
      { index: 1, slotIndex: 1, workerId: 'w1', ms: 100, groups: [{ project: 'chromium', file: 'ui.spec.ts' }], tests: ['chromium|ui.spec.ts|ui'] },
    ],
  });
  const skippedSetupReport = {
    errors: [],
    config: { metadata: { shardstack: { mode: 'run', runId, shard: 1 } } },
    suites: [
      { title: 'auth.setup.ts', file: 'auth.setup.ts', specs: [{ title: 'auth', file: 'auth.setup.ts', tests: [{ projectName: 'setup', status: 'skipped', annotations: [], results: [{ duration: 0, status: 'skipped', annotations: [] }] }] }] },
      { title: 'ui.spec.ts', file: 'ui.spec.ts', specs: [{ title: 'ui', file: 'ui.spec.ts', tests: [{ projectName: 'chromium', status: 'expected', annotations: [], results: [{ duration: 100, status: 'passed', annotations: [] }] }] }] },
    ],
  };
  const skippedRes = acceptDistributedResults(pwPlan, [
    { runId, planHash: pwPlan.planHash, workerId: 'w1', shardIndex: 1, attemptId: pwPlan.byIndex.get(1).attemptId, exitCode: 0, cleanupStatus: 'confirmed', report: skippedSetupReport },
  ], new Map([['w1', goodWs()]]));
  assert.ok(skippedRes.extraProblems.some((p) => p.code === 'SUPPORT_PROJECT_SKIPPED'));

  // Minimal report projection strips secrets/env/attachments and redacts nested suite/spec titles & node keys cleanly.
  const projected = projectMinimalReport({
    config: { secretToken: 'SUPERSECRET', metadata: { shardstack: { mode: 'run', runId, shard: 1 } } },
    errors: [{ message: 'fail postgres://user:pass123@127.0.0.1:5432/db' }],
    suites: [{ title: 'a.spec.ts', file: 'a.spec.ts', suites: [{ title: 'nested describe MY_SECRET_999', file: 'a.spec.ts', specs: [{ title: 'uses MY_SECRET_999', file: 'a.spec.ts', tests: [{ projectName: 'chromium', status: 'unexpected', annotations: [], results: [{ status: 'failed', duration: 10, attachments: [{ body: 'secret' }], error: { message: 'token=postgres://u:pw@localhost/d' } }] }] }] }] }],
  }, 'playwright', ['MY_SECRET_999']);
  assert.equal(projected.config.secretToken, undefined);
  assert.equal(projected.suites[0].suites[0].specs[0].tests[0].results[0].attachments, undefined);
  assert.ok(!JSON.stringify(projected).includes('pass123'));
  assert.ok(!JSON.stringify(projected).includes('MY_SECRET_999'));

  const projectedNode = projectMinimalReport(
    makeNodeReport(runId, 1, 'a.test.mjs', [{ key: 'node-test|a.test.mjs|case:uses MY_SECRET_999', status: 'passed' }]),
    'node-test',
    ['MY_SECRET_999'],
  );
  const projKey = projectedNode.suites[0].specs[0].tests[0].nodeCases[0].key;
  assert.ok(projKey.startsWith('node-test|a.test.mjs|case:'));
  assert.ok(!projKey.includes('MY_SECRET_999'));

  // Multi-host metrics stay null even when only 1 of 2 planned workers reports metrics.
  const skewMetrics = aggregateDistributedMetrics(
    new Map([['w1', { shardsWallMs: 5000, phases: { test: { wallMs: 2000 } } }]]),
    [{ index: 1, workerId: 'w1', slotIndex: 1, phases: { test: { durationMs: 2000, status: 'ok' } } }],
    { cliStartedAt: 1000, cliEndedAt: 6000, provider: 'mariadb', plannedWorkerCount: 2 },
  );
  assert.equal(skewMetrics.shardsWallMs, null);
  assert.equal(skewMetrics.phases.test.wallMs, null);
  assert.equal(skewMetrics.clockModel, 'coordinator-wall+worker-monotonic');
});

test('captureGitState flags tracked test-results/next-env.d.ts changes & computeEffectiveConfigHash tracks critical fields (#11)', async (t) => {
  const { execFileSync } = await import('node:child_process');
  const repo = mkdtempSync(path.join(os.tmpdir(), 'ss-git-clean-'));
  t.after(() => rmSync(repo, { recursive: true, force: true }));
  mkdirSync(path.join(repo, 'nested', 'test-results'), { recursive: true });
  writeFileSync(path.join(repo, 'nested', 'test-results', 'keep.txt'), 'v1');
  writeFileSync(path.join(repo, 'nested', 'next-env.d.ts'), 'v1');
  execFileSync('git', ['init', '-b', 'main'], { cwd: repo, stdio: 'ignore' });
  execFileSync('git', ['config', 'user.email', 't@example.com'], { cwd: repo, stdio: 'ignore' });
  execFileSync('git', ['config', 'user.name', 'T'], { cwd: repo, stdio: 'ignore' });
  execFileSync('git', ['add', '-A'], { cwd: repo, stdio: 'ignore' });
  execFileSync('git', ['commit', '-m', 'init'], { cwd: repo, stdio: 'ignore' });

  // Symlinked checkout root (mirrors macOS /var -> /private/var tmpdir symlinks) must match gitRoot.
  const symParent = mkdtempSync(path.join(os.tmpdir(), 'ss-git-sym-'));
  t.after(() => rmSync(symParent, { recursive: true, force: true }));
  const symRepo = path.join(symParent, 'repo-link');
  symlinkSync(repo, symRepo);
  const symRootState = captureGitState(symRepo);
  assert.equal(symRootState.clean, true);
  assert.equal(symRootState.workspaceRel, '.');

  // Untracked file under configured outDir in nested workspace -> clean (both real and symlinked paths)!
  mkdirSync(path.join(repo, 'nested', '.custom-out'), { recursive: true });
  writeFileSync(path.join(repo, 'nested', '.custom-out', 'x.json'), '{}');
  const realNestedState = captureGitState(path.join(repo, 'nested'), { outDir: '.custom-out' });
  assert.equal(realNestedState.clean, true);
  assert.equal(realNestedState.workspaceRel, 'nested');
  const symNestedState = captureGitState(path.join(symRepo, 'nested'), { outDir: '.custom-out' });
  assert.equal(symNestedState.clean, true);
  assert.equal(symNestedState.workspaceRel, 'nested');

  // Tracked modification inside test-results/ or next-env.d.ts -> DIRTY!
  writeFileSync(path.join(repo, 'nested', 'test-results', 'keep.txt'), 'v2');
  assert.equal(captureGitState(path.join(repo, 'nested'), { outDir: '.custom-out' }).clean, false);
  execFileSync('git', ['checkout', '--', 'nested/test-results/keep.txt'], { cwd: repo, stdio: 'ignore' });
  writeFileSync(path.join(repo, 'nested', 'next-env.d.ts'), 'v2');
  assert.equal(captureGitState(path.join(repo, 'nested'), { outDir: '.custom-out' }).clean, false);

  assert.deepEqual(parsePorcelainEntries('R  new.ts\0old.ts\0?? out/a.json\0'), [
    { code: 'R ', path: 'new.ts' },
    { code: 'R ', path: 'old.ts' },
    { code: '??', path: 'out/a.json' },
  ]);

  const mariadb = getProvider('mariadb');
  const baseCfg = {
    root: '/r',
    paths: { app: '/r/app', playwrightConfig: '/r/playwright.config.ts', playwrightShardConfig: '/r/playwright.shard.config.ts', runnerDir: '/r/test' },
    database: { provider: 'mariadb', initDir: null },
    app: { framework: 'custom', build: null, start: null },
    runner: { type: 'node-test', dir: 'test' },
    failFastSetup: true,
    services: { mock: { image: 'alpine', volumes: ['./a:/a:ro'] } },
  };
  const h0 = computeEffectiveConfigHash(baseCfg, mariadb);
  assert.notEqual(h0, computeEffectiveConfigHash({ ...baseCfg, paths: { ...baseCfg.paths, app: '/r/other' } }, mariadb));
  assert.notEqual(h0, computeEffectiveConfigHash({ ...baseCfg, database: { ...baseCfg.database, initDir: '/r/sql' } }, mariadb));
  assert.notEqual(h0, computeEffectiveConfigHash({ ...baseCfg, database: { ...baseCfg.database, readyTimeoutSec: 500 } }, mariadb));
  assert.notEqual(h0, computeEffectiveConfigHash({ ...baseCfg, failFastSetup: false }, mariadb));
  assert.notEqual(h0, computeEffectiveConfigHash({ ...baseCfg, services: { mock: { image: 'alpine', volumes: ['./b:/a:ro'] } } }, mariadb));

  // Different subprojects or omitted workspaceRel must fail verifyParityMatch (P1 #13).
  const parityA = { platform: 'linux', runnerType: 'node-test', runnerVersion: process.version, shardstackVersion: '0.7.0', providerName: 'mariadb', lockfileHash: 'l', effectiveConfigHash: 'h', git: { isGit: true, head: 'abc', clean: true, workspaceRel: 'apps/a' } };
  const parityB = { ...parityA, git: { ...parityA.git, workspaceRel: 'apps/b' } };
  const parityMissingWs = { ...parityA, git: { isGit: true, head: 'abc', clean: true } };
  const parityTrailingSpace = { ...parityA, git: { ...parityA.git, workspaceRel: 'apps/a ' } };
  assert.equal(verifyParityMatch(parityA, parityB, 'w2').ok, false);
  assert.equal(verifyParityMatch(parityA, parityMissingWs, 'w2').ok, false);
  assert.equal(verifyParityMatch(parityA, parityTrailingSpace, 'w2').ok, false);
  assert.equal(verifyParityMatch({ ...parityA, platform: 'darwin' }, parityA, 'w2').ok, false);
});
