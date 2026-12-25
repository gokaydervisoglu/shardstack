// End-to-end CLI integration tests for v0.5.0 (#19, #20, #21, #22, #23, #24) using an isolated
// temp sandbox and a fake `docker` binary in PATH (so host Docker resources are never touched).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { isAlive } from '../src/platform.mjs';

const cli = fileURLToPath(new URL('../bin/shardstack.mjs', import.meta.url));

function listenLoopback(port = 0) {
  return new Promise((resolve, reject) => {
    const server = net.createServer();
    server.once('error', reject);
    server.listen(port, '127.0.0.1', () => resolve(server));
  });
}

function makeSandbox(t, { dockerBehavior = 'ok' } = {}) {
  const root = mkdtempSync(path.join(os.tmpdir(), 'ss-e2e-v050-'));
  const tmpDir = path.join(root, 'tmp');
  const binDir = path.join(root, 'bin');
  const repoDir = path.join(root, 'repo');
  const testDir = path.join(repoDir, 'test');
  const dockerLog = path.join(root, 'docker.log');
  const behaviorFile = path.join(tmpDir, 'docker-behavior.txt');
  mkdirSync(tmpDir, { recursive: true });
  mkdirSync(binDir, { recursive: true });
  mkdirSync(testDir, { recursive: true });
  writeFileSync(behaviorFile, dockerBehavior);
  t.after(() => {
    try {
      for (const name of readdirSync(tmpDir)) {
        if (name.startsWith('p-') && name.endsWith('.pid')) {
          try { process.kill(Number(readFileSync(path.join(tmpDir, name), 'utf8')), 'SIGTERM'); } catch {}
        }
      }
    } catch {}
    rmSync(root, { recursive: true, force: true });
  });

  // Fake `docker` CLI that logs every call and can simulate DB startup + MySQL greeting on loopback,
  // or slow startup for SIGTERM cancellation tests, or pool exhaustion.
  const dockerPath = path.join(binDir, 'docker');
  const dockerScript = `#!/usr/bin/env node
import { appendFileSync, existsSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import path from 'node:path';
const args = process.argv.slice(2);
const logFile = ${JSON.stringify(dockerLog)};
const stateDir = ${JSON.stringify(tmpDir)};
const behaviorFile = ${JSON.stringify(behaviorFile)};
appendFileSync(logFile, JSON.stringify(args) + '\\n');
const behavior = existsSync(behaviorFile) ? readFileSync(behaviorFile, 'utf8').trim() : 'ok';

if (args[0] === 'context' && args[1] === 'inspect') {
  console.log('unix:///var/run/docker.sock');
  process.exit(0);
}
if (args[0] === 'info') {
  const fmt = args.includes('--format') ? args[args.indexOf('--format') + 1] : '';
  if (fmt === '{{.ServerVersion}}') console.log('27.0.0-fake');
  else if (fmt === '{{.ID}}') console.log('fake-engine-id');
  else console.log(JSON.stringify({ ID: 'fake-engine-id', ServerVersion: '27.0.0-fake', SecurityOptions: [] }));
  process.exit(0);
}
if (args[0] === 'image' && args[1] === 'inspect') {
  process.exit(0);
}
if (args[0] === 'network' && args[1] === 'ls') {
  const fmtIdx = args.indexOf('--format');
  const fmt = fmtIdx >= 0 ? args[fmtIdx + 1] : '';
  if (args.includes('--filter') && args[args.indexOf('--filter') + 1] === 'driver=bridge') {
    console.log('net0\\tbridge\\nnet1\\tpreexisting');
  } else if (fmt.includes('{{.Name}}')) {
    // no stale networks
  }
  process.exit(0);
}
if (args[0] === 'ps') {
  const projFilter = args.find((a) => a.startsWith('label=dev.shardstack.project='));
  if (projFilter && args.includes('-aq')) {
    const proj = projFilter.split('=')[2];
    const { readdirSync } = await import('node:fs');
    for (const f of readdirSync(stateDir)) {
      if (f.startsWith('p-' + proj + '_') && f.endsWith('.pid')) {
        console.log(f.slice(2, -4));
      }
    }
  }
  process.exit(0);
}
if (args[0] === 'volume') {
  process.exit(0);
}
if (args[0] === 'network' && args[1] === 'create') {
  if (behavior === 'pool-exhaust' && args.at(-1).includes('_2_')) {
    console.error('Error response from daemon: all predefined address pools have been fully subnetted');
    process.exit(1);
  }
  if (behavior === 'slow-net') {
    await new Promise((r) => setTimeout(r, 10000));
  }
  process.exit(0);
}
if (args[0] === 'network' && args[1] === 'rm') {
  process.exit(0);
}
if (args[0] === 'run') {
  const name = args[args.indexOf('--name') + 1];
  const pub = args[args.indexOf('-p') + 1];
  const port = Number(pub.split(':')[1]);
  const owner = (args.find((a) => a.startsWith('dev.shardstack.owner=')) || '').split('=')[1] || '';
  const project = (args.find((a) => a.startsWith('dev.shardstack.project=')) || '').split('=')[1] || '';
  writeFileSync(path.join(stateDir, 'c-' + name + '.json'), JSON.stringify({ name, port, owner, project }));
  if (behavior === 'slow-db') {
    await new Promise((r) => setTimeout(r, 15000));
    process.exit(0);
  }
  // Spawn a tiny detached TCP server that sends a valid MySQL v10 greeting packet on loopback,
  // and wait until it is actually listening before exiting fake docker run.
  const { spawn } = await import('node:child_process');
  const readyFile = path.join(stateDir, 'r-' + name);
  const srv = spawn(process.execPath, ['-e', \`
    const fs = require('node:fs');
    const net = require('node:net');
    const s = net.createServer(sock => { sock.write(Buffer.from([5, 0, 0, 0, 10, 56, 46, 48, 0])); sock.end(); });
    s.listen(\${port}, '127.0.0.1', () => fs.writeFileSync(\${JSON.stringify(readyFile)}, '1'));
    process.on('SIGTERM', () => { s.close(() => process.exit(0)); });
  \`], { detached: true, stdio: 'ignore' });
  srv.unref();
  writeFileSync(path.join(stateDir, 'p-' + name + '.pid'), String(srv.pid));
  const dl = Date.now() + 2000;
  while (!existsSync(readyFile) && Date.now() < dl) await new Promise(r => setTimeout(r, 15));
  console.log(name);
  process.exit(0);
}
if (args[0] === 'inspect') {
  const name = args.at(-1);
  const metaFile = path.join(stateDir, 'c-' + name + '.json');
  const meta = existsSync(metaFile) ? JSON.parse(readFileSync(metaFile, 'utf8')) : { name, port: 33101, owner: '', project: '' };
  if (args.includes('--format')) {
    console.log('true 0');
    process.exit(0);
  }
  console.log(JSON.stringify([{
    State: { Running: true },
    Config: { Labels: { 'dev.shardstack.managed': 'true', 'dev.shardstack.owner': meta.owner, 'dev.shardstack.project': meta.project } },
    HostConfig: { SecurityOpt: ['no-new-privileges:true'] },
    NetworkSettings: { Ports: { '3306/tcp': [{ HostIp: '127.0.0.1', HostPort: String(meta.port) }] } },
  }]));
  process.exit(0);
}
if (args[0] === 'exec') {
  process.exit(0);
}
if (args[0] === 'rm') {
  for (const id of args.slice(1)) {
    const pidFile = path.join(stateDir, 'p-' + id + '.pid');
    if (existsSync(pidFile)) {
      try { process.kill(Number(readFileSync(pidFile, 'utf8')), 'SIGTERM'); } catch {}
      rmSync(pidFile, { force: true });
    }
  }
  process.exit(0);
}
process.exit(0);
`;
  writeFileSync(dockerPath, dockerScript);
  chmodSync(dockerPath, 0o755);

  const env = {
    ...process.env,
    TMPDIR: tmpDir,
    TEMP: tmpDir,
    TMP: tmpDir,
    PATH: `${binDir}${path.delimiter}${process.env.PATH}`,
    NO_COLOR: '1',
  };

  return { root, tmpDir, repoDir, testDir, dockerLog, behaviorFile, env };
}

test('E2E CLI: occupied app port fails BEFORE DB, preflight or build (#19)', async t => {
  const sb = makeSandbox(t);
  const occupied = await listenLoopback(0);
  t.after(() => new Promise((r) => occupied.close(r)));
  const busyPort = occupied.address().port;
  const preflightMarker = path.join(sb.root, 'preflight-ran');

  writeFileSync(path.join(sb.testDir, 'a.test.mjs'), "import { test } from 'node:test'; test('a', () => {});\n");
  writeFileSync(path.join(sb.repoDir, 'shardstack.config.json'), JSON.stringify({
    app: { framework: 'custom', build: null, start: 'node -e "setTimeout(()=>{},1000)" --port {port}' },
    database: { provider: 'mariadb', isolateNetwork: true },
    runner: { type: 'node-test', dir: 'test' },
    preflight: `${JSON.stringify(process.execPath)} -e "require('node:fs').writeFileSync(${JSON.stringify(preflightMarker)}, '1')"`,
    ports: { app: busyPort - 1, database: 15100, step: 1 },
  }));

  const res = spawnSync(process.execPath, [cli, 'run', '--shards', '1'], { cwd: sb.repoDir, env: sb.env, encoding: 'utf8' });
  assert.equal(res.status, 2, res.stdout + res.stderr);
  assert.match(res.stdout, /PORT_CONFLICT/);
  assert.equal(existsSync(preflightMarker), false, 'preflight must not run on occupied port');
  const dockerCalls = existsSync(sb.dockerLog) ? readFileSync(sb.dockerLog, 'utf8') : '';
  assert.doesNotMatch(dockerCalls, /"run"/, 'docker run must not start on occupied app port');
  assert.doesNotMatch(dockerCalls, /"create"/, 'docker network create must not start on occupied app port');
});

test('E2E CLI: failing shared preflight executes once and starts zero DBs or networks (#23)', t => {
  const sb = makeSandbox(t);
  const countFile = path.join(sb.root, 'preflight.count');
  const checkScript = path.join(sb.repoDir, 'typecheck.mjs');
  writeFileSync(checkScript, `
    import { appendFileSync } from 'node:fs';
    appendFileSync(${JSON.stringify(countFile)}, '1\\n');
    console.error('Shared typecheck failed');
    process.exit(1);
  `);
  writeFileSync(path.join(sb.testDir, 'a.test.mjs'), "import { test } from 'node:test'; test('a', () => {});\n");
  writeFileSync(path.join(sb.testDir, 'b.test.mjs'), "import { test } from 'node:test'; test('b', () => {});\n");
  writeFileSync(path.join(sb.repoDir, 'shardstack.config.json'), JSON.stringify({
    app: { framework: 'custom', build: null, start: null },
    database: { provider: 'mariadb', isolateNetwork: true },
    runner: { type: 'node-test', dir: 'test' },
    preflight: `${JSON.stringify(process.execPath)} ${JSON.stringify(checkScript)}`,
    ports: { database: 15200, step: 1 },
  }));

  const res = spawnSync(process.execPath, [cli, 'run', '--shards', '2'], { cwd: sb.repoDir, env: sb.env, encoding: 'utf8' });
  assert.equal(res.status, 2, res.stdout + res.stderr);
  assert.match(res.stdout, /PREFLIGHT_FAILED/);
  assert.equal(readFileSync(countFile, 'utf8').trim().split('\n').length, 1);
  const dockerCalls = readFileSync(sb.dockerLog, 'utf8');
  assert.doesNotMatch(dockerCalls, /"run"/);
  assert.doesNotMatch(dockerCalls, /"network","create"/);
  // Lock is released cleanly after summary publication.
  assert.equal(existsSync(path.join(sb.repoDir, '.shardstack/lock.d')), false);
  assert.equal(existsSync(path.join(sb.repoDir, '.shardstack/last-run.json')), true);
});

test('E2E CLI: explicit --shards fails cleanly when known Docker network poolCapacity is insufficient (#20)', t => {
  const sb = makeSandbox(t);
  writeFileSync(path.join(sb.testDir, 'a.test.mjs'), "import { test } from 'node:test'; test('a', () => {});\n");
  writeFileSync(path.join(sb.testDir, 'b.test.mjs'), "import { test } from 'node:test'; test('b', () => {});\n");
  writeFileSync(path.join(sb.repoDir, 'shardstack.config.json'), JSON.stringify({
    app: { framework: 'custom', build: null, start: null },
    database: { provider: 'mariadb', isolateNetwork: true },
    network: { internal: true, poolCapacity: 5 }, // fake docker reports 2 existing, reserve 2 -> 1 available; 2 shards need 4
    runner: { type: 'node-test', dir: 'test' },
    ports: { database: 15300, step: 1 },
  }));

  const res = spawnSync(process.execPath, [cli, 'run', '--shards', '2'], { cwd: sb.repoDir, env: sb.env, encoding: 'utf8' });
  assert.equal(res.status, 2);
  assert.match(res.stdout, /Docker network capacity insufficient for --shards 2/);
  const dockerCalls = readFileSync(sb.dockerLog, 'utf8');
  assert.doesNotMatch(dockerCalls, /"network","create"/);
});

test('E2E CLI: setup fail-fast stops queued sibling setup and retains first cause (#23)', { timeout: 10000 }, t => {
  const sb = makeSandbox(t);
  const migrateCount = path.join(sb.root, 'migrate.count');
  const migrateScript = path.join(sb.repoDir, 'migrate.mjs');
  writeFileSync(migrateScript, `
    import { appendFileSync } from 'node:fs';
    appendFileSync(${JSON.stringify(migrateCount)}, process.env.SHARD_IDX + '\\n');
    console.error('migration failed on shard ' + process.env.SHARD_IDX);
    process.exit(1);
  `);
  writeFileSync(path.join(sb.testDir, 'a.test.mjs'), "import { test } from 'node:test'; test('a', () => {});\n");
  writeFileSync(path.join(sb.testDir, 'b.test.mjs'), "import { test } from 'node:test'; test('b', () => {});\n");
  writeFileSync(path.join(sb.repoDir, 'shardstack.config.json'), JSON.stringify({
    app: { framework: 'custom', build: null, start: null },
    database: { provider: 'mariadb', isolateNetwork: false },
    runner: { type: 'node-test', dir: 'test' },
    migrate: `${JSON.stringify(process.execPath)} ${JSON.stringify(migrateScript)}`,
    env: { SHARD_IDX: '{shard.index}' },
    shards: { setupConcurrency: 1 },
    failFastSetup: true,
    ports: { database: 15400, step: 1 },
  }));

  const res = spawnSync(process.execPath, [cli, 'run', '--shards', '2'], { cwd: sb.repoDir, env: sb.env, encoding: 'utf8' });
  assert.equal(res.status, 2, res.stdout + res.stderr);
  // Because setupConcurrency=1 and failFastSetup=true, shard 2 never ran migrate at all!
  assert.equal(existsSync(migrateCount), true, `migrate did not run:\n${res.stdout}\n${res.stderr}`);
  assert.equal(readFileSync(migrateCount, 'utf8').trim().split('\n').length, 1);
  const lastRun = JSON.parse(readFileSync(path.join(sb.repoDir, '.shardstack/last-run.json'), 'utf8'));
  assert.equal(lastRun.problems.filter((p) => p.code === 'SHARD_SETUP_FAILED').length, 1);
  assert.equal(lastRun.problems.filter((p) => p.code === 'SHARD_SETUP_CANCELLED').length, 1);
  assert.equal(existsSync(path.join(sb.repoDir, '.shardstack/lock.d')), false);
});

test('E2E CLI: SIGTERM during provider start aborts promptly, cleans locks/reservations and exits 2 (#24)', { timeout: 10000 }, async t => {
  const sb = makeSandbox(t, { dockerBehavior: 'slow-db' });
  writeFileSync(path.join(sb.testDir, 'a.test.mjs'), "import { test } from 'node:test'; test('a', () => {});\n");
  writeFileSync(path.join(sb.repoDir, 'shardstack.config.json'), JSON.stringify({
    app: { framework: 'custom', build: null, start: null },
    database: { provider: 'mariadb', isolateNetwork: true },
    runner: { type: 'node-test', dir: 'test' },
    scheduler: { mode: 'exclusive', waitTimeoutSec: 5, pollIntervalMs: 50 },
    ports: { database: 15500, step: 1 },
  }));

  const child = spawn(process.execPath, [cli, 'run', '--shards', '1'], {
    cwd: sb.repoDir,
    env: sb.env,
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  let out = '';
  let err = '';
  child.stdout.on('data', (d) => { out += d; });
  child.stderr.on('data', (d) => { err += d; });

  // Wait until fake docker `run` has been invoked (meaning DB provisioning is in flight).
  const deadline = Date.now() + 4000;
  while (Date.now() < deadline) {
    if (existsSync(sb.dockerLog) && readFileSync(sb.dockerLog, 'utf8').includes('"run"')) break;
    await new Promise((r) => setTimeout(r, 30));
  }
  assert.match(readFileSync(sb.dockerLog, 'utf8'), /"run"/);

  const tAbort = Date.now();
  child.kill('SIGTERM');
  const code = await new Promise((resolve) => child.once('close', (c) => resolve(c)));
  const elapsed = Date.now() - tAbort;

  assert.equal(code, 2, `expected exit 2 on SIGTERM, got ${code}\nOUT:\n${out}\nERR:\n${err}`);
  assert.ok(elapsed < 4000, `expected prompt abort instead of waiting 15s for slow-db, took ${elapsed}ms`);
  assert.match(out, /RUN_ABORTED/);
  assert.match(out, /received SIGTERM/);
  // Lock & scheduler reservations must be completely released after teardown.
  assert.equal(existsSync(path.join(sb.repoDir, '.shardstack/lock.d')), false);
  const lastRun = JSON.parse(readFileSync(path.join(sb.repoDir, '.shardstack/last-run.json'), 'utf8'));
  assert.equal(lastRun.exitCode, 2);
  assert.equal(lastRun.problems[0].code, 'RUN_ABORTED');

  // Verify next-run recovery works immediately after an aborted run (no stale locks/reservations left behind).
  writeFileSync(sb.behaviorFile, 'ok');
  const res2 = spawnSync(process.execPath, [cli, 'run', '--shards', '1'], {
    cwd: sb.repoDir,
    env: sb.env,
    encoding: 'utf8',
  });
  assert.equal(res2.status, 0, res2.stdout + res2.stderr);
  assert.equal(isAlive(child.pid), false);
});

test('E2E CLI: ordinary test failure continues sibling shard even with failFastSetup: true (#23)', { timeout: 10000 }, t => {
  const sb = makeSandbox(t);
  writeFileSync(path.join(sb.testDir, 'a.test.mjs'), "import { test } from 'node:test'; import assert from 'node:assert/strict'; test('fail-case', () => { assert.equal(1, 2); });\n");
  writeFileSync(path.join(sb.testDir, 'b.test.mjs'), "import { test } from 'node:test'; test('pass-case', async () => { await new Promise(r => setTimeout(r, 150)); });\n");
  writeFileSync(path.join(sb.repoDir, 'shardstack.config.json'), JSON.stringify({
    app: { framework: 'custom', build: null, start: null },
    database: { provider: 'mariadb', isolateNetwork: false },
    runner: { type: 'node-test', dir: 'test' },
    failFastSetup: true,
    ports: { database: 15600, step: 1 },
  }));

  const res = spawnSync(process.execPath, [cli, 'run', '--shards', '2'], { cwd: sb.repoDir, env: sb.env, encoding: 'utf8' });
  assert.equal(res.status, 1, res.stdout + res.stderr);
  const lastRun = JSON.parse(readFileSync(path.join(sb.repoDir, '.shardstack/last-run.json'), 'utf8'));
  assert.equal(lastRun.counts.passed, 1);
  assert.equal(lastRun.counts.failed, 1);
  assert.equal(lastRun.problems.length, 0);
});

test('E2E CLI: pool exhaustion during network preallocation rolls back shard 1 network and starts zero DBs (#20)', { timeout: 10000 }, t => {
  const sb = makeSandbox(t, { dockerBehavior: 'pool-exhaust' });
  writeFileSync(path.join(sb.testDir, 'a.test.mjs'), "import { test } from 'node:test'; test('a', () => {});\n");
  writeFileSync(path.join(sb.testDir, 'b.test.mjs'), "import { test } from 'node:test'; test('b', () => {});\n");
  writeFileSync(path.join(sb.repoDir, 'shardstack.config.json'), JSON.stringify({
    app: { framework: 'custom', build: null, start: null },
    database: { provider: 'mariadb', isolateNetwork: true },
    runner: { type: 'node-test', dir: 'test' },
    ports: { database: 15700, step: 1 },
  }));

  const res = spawnSync(process.execPath, [cli, 'run', '--shards', '2'], { cwd: sb.repoDir, env: sb.env, encoding: 'utf8' });
  assert.equal(res.status, 2, res.stdout + res.stderr);
  assert.match(res.stdout, /NETWORK_POOL_EXHAUSTED/);
  const calls = readFileSync(sb.dockerLog, 'utf8');
  assert.match(calls, /"network","rm"/, 'shard 1 preallocated network must be rolled back');
  assert.doesNotMatch(calls, /"run"/, 'no DB containers may start after preallocation failure');
});

test('E2E CLI: hard kill (SIGKILL) leaves recoverable stale lock and scheduler reservation for next run (#24, #22, #21)', { timeout: 10000 }, async t => {
  const sb = makeSandbox(t, { dockerBehavior: 'slow-db' });
  writeFileSync(path.join(sb.testDir, 'a.test.mjs'), "import { test } from 'node:test'; test('a', () => {});\n");
  writeFileSync(path.join(sb.repoDir, 'shardstack.config.json'), JSON.stringify({
    app: { framework: 'custom', build: null, start: null },
    database: { provider: 'mariadb', isolateNetwork: true },
    runner: { type: 'node-test', dir: 'test' },
    scheduler: { mode: 'exclusive', waitTimeoutSec: 5, pollIntervalMs: 30 },
    ports: { database: 15800, step: 1 },
  }));

  const killed = spawn(process.execPath, [cli, 'run', '--shards', '1'], { cwd: sb.repoDir, env: sb.env, stdio: 'ignore' });
  const deadline = Date.now() + 4000;
  while (Date.now() < deadline) {
    if (existsSync(sb.dockerLog) && readFileSync(sb.dockerLog, 'utf8').includes('"run"')) break;
    await new Promise((r) => setTimeout(r, 30));
  }
  killed.kill('SIGKILL');
  await new Promise((r) => killed.once('close', r));

  // Stale lock is still on disk after SIGKILL; next run must recover automatically and pass!
  assert.equal(existsSync(path.join(sb.repoDir, '.shardstack/lock.d')), true);
  writeFileSync(sb.behaviorFile, 'ok');
  const recovery = spawnSync(process.execPath, [cli, 'run', '--shards', '1'], {
    cwd: sb.repoDir,
    env: sb.env,
    encoding: 'utf8',
  });
  assert.equal(recovery.status, 0, recovery.stdout + recovery.stderr);
  assert.equal(existsSync(path.join(sb.repoDir, '.shardstack/lock.d')), false);
});
