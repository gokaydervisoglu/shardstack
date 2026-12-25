import { test } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import net from 'node:net';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { waitForApp } from '../src/build.mjs';
import { checkPorts } from '../src/checks.mjs';
import { resolveConfig } from '../src/config.mjs';
import { createStatus } from '../src/monitor-state.mjs';
import { ephemeralPortRange, reservedPortRanges, startTree, stopTree } from '../src/platform.mjs';
import { activeShardPorts, activeSupabasePortKeys, detectRangeOverlaps, formatRangeOverlapWarning, resolvePortPlan } from '../src/ports.mjs';
import { getProvider } from '../src/providers/index.mjs';
import { placeholders } from '../src/env.mjs';
import { shardConfigToml } from '../src/supabase.mjs';

function listenLoopback(port = 0) {
  return new Promise((resolve, reject) => {
    const server = net.createServer();
    server.once('error', reject);
    server.listen(port, '127.0.0.1', () => resolve(server));
  });
}

test('activeShardPorts skips app in DB-only mode and accounts for excluded/disabled Supabase services (#19)', t => {
  const dir = mkdtempSync(path.join(os.tmpdir(), 'ss-ports-sb-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  mkdirSync(path.join(dir, 'supabase'));
  writeFileSync(path.join(dir, 'supabase/config.toml'), [
    'project_id = "demo"',
    '[api]',
    'port = 54321',
    '[db]',
    'port = 54322',
    '[db.pooler]',
    'enabled = false',
    'port = 54329',
    '[inbucket]',
    'enabled = true',
    'port = 54324',
  ].join('\n'));

  const sbCfg = resolveConfig(dir, {
    database: { provider: 'supabase', exclude: ['studio', 'edge-runtime', 'logflare', 'inbucket'] },
  });
  assert.deepEqual(activeSupabasePortKeys(sbCfg), ['api', 'db']);

  const sbWithMail = resolveConfig(dir, {
    database: { provider: 'supabase', exclude: ['studio', 'edge-runtime', 'logflare'] },
  });
  assert.deepEqual(activeSupabasePortKeys(sbWithMail), ['api', 'db', 'inbucket', 'smtp']);

  const dbOnly = resolveConfig(dir, {
    app: { framework: 'custom', build: null, start: null },
    database: { provider: 'mariadb' },
    services: { proxy: { image: 'caddy:2-alpine', port: 8080 } },
  });
  const provider = getProvider('mariadb');
  const ports = activeShardPorts({ index: 1, web: 3101, db: { port: 33101 }, services: { proxy: 38001 } }, dbOnly, provider);
  assert.ok(!ports.some((p) => p.group === 'app'), 'DB-only mode must not include app port');
  assert.deepEqual(ports.map((p) => [p.name, p.port]), [['db', 33101], ['services.proxy', 38001]]);
});

test('occupied app port fails preflight before DB or build; DB-only ignores occupied app port (#19)', async t => {
  const occupied = await listenLoopback(0);
  t.after(() => new Promise((r) => occupied.close(r)));
  const busyPort = occupied.address().port;
  const appBase = busyPort - 1;

  const cfgWithApp = resolveConfig('/repo', {
    app: { framework: 'custom', build: null, start: 'node s.mjs --port {port}' },
    database: { provider: 'mariadb' },
    ports: { app: appBase, database: 14100, step: 1 },
  });
  const provider = getProvider('mariadb');
  const failed = await resolvePortPlan({ count: 2, runId: 'port0001', config: cfgWithApp, provider, allowReplan: false });
  assert.equal(failed.ok, false);
  assert.equal(failed.conflicts[0].name, 'app');
  assert.equal(failed.conflicts[0].port, busyPort);

  const cfgDbOnly = resolveConfig('/repo', {
    app: { framework: 'custom', build: null, start: null },
    database: { provider: 'mariadb' },
    ports: { app: appBase, database: 14100, step: 1 },
  });
  const dbOnlyRes = await resolvePortPlan({
    count: 1,
    runId: 'port0002',
    config: cfgDbOnly,
    provider,
    checkFree: async (p) => { if (p === busyPort) throw new Error('EADDRINUSE'); },
  });
  assert.equal(dbOnlyRes.ok, true);
});

test('warns on host ephemeral/reserved range overlap without universal threshold and handles unavailable probes (#19)', async () => {
  assert.deepEqual(ephemeralPortRange({ platform: 'linux', linuxRange: '32768\t60999\n' }), [32768, 60999]);
  assert.deepEqual(ephemeralPortRange({ platform: 'darwin', darwinFirst: '49152', darwinLast: '65535' }), [49152, 65535]);
  assert.equal(ephemeralPortRange({ platform: 'linux', linuxRange: null }), null);
  assert.deepEqual(reservedPortRanges({ platform: 'linux', linuxReserved: '3101, 33100-33108' }), [[3101, 3101], [33100, 33108]]);

  const cfg = resolveConfig('/repo', {
    app: { framework: 'custom', build: null, start: 'node s.mjs --port {port}' },
    database: { provider: 'mariadb' },
  });
  const provider = getProvider('mariadb');
  const checksWarn = await checkPorts(cfg, provider, 2, {
    checkFree: async () => {},
    rangeProbe: { ephemeralRange: [32768, 60999], reservedRanges: [] },
  });
  assert.equal(checksWarn.find((c) => c.name === 'Ports').level, 'pass');
  const rangeWarn = checksWarn.find((c) => c.name === 'Port ranges');
  assert.equal(rangeWarn.level, 'warn');
  assert.match(rangeWarn.detail, /33101/);
  assert.match(rangeWarn.detail, /32768\.\.60999/);

  // Unavailable OS probe degrades cleanly without assuming Linux thresholds.
  const unavailable = detectRangeOverlaps([{ shard: 1, group: 'database', name: 'db', port: 33101, pinned: false }], {
    ephemeralRange: null,
    reservedRanges: [],
  });
  assert.equal(unavailable.available, false);
  assert.equal(formatRangeOverlapWarning(unavailable), null);
  const checksUnavail = await checkPorts(cfg, provider, 2, {
    checkFree: async () => {},
    rangeProbe: { ephemeralRange: null, reservedRanges: [] },
  });
  assert.equal(checksUnavail.find((c) => c.name === 'Port ranges').level, 'pass');
});

test('honors pinned ports and replans only automatic allocations consistently across config, env and monitoring (#19)', async t => {
  const dir = mkdtempSync(path.join(os.tmpdir(), 'ss-replan-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const provider = getProvider('mariadb');

  // Pinned app port must NEVER be replanned even when allowReplan=true.
  const pinnedCfg = resolveConfig(dir, {
    app: { framework: 'custom', build: null, start: 'node s.mjs --port {port}' },
    database: { provider: 'mariadb' },
    ports: { app: 3100, autoReplan: true },
  });
  assert.equal(pinnedCfg.portPinned.app, true);
  assert.equal(pinnedCfg.portPinned.database, false);
  const pinnedRes = await resolvePortPlan({
    count: 2,
    runId: 'repl0001',
    config: pinnedCfg,
    provider,
    allowReplan: true,
    checkFree: async (p) => { if (p === 3101) throw new Error('EADDRINUSE'); },
  });
  assert.equal(pinnedRes.ok, false);
  assert.equal(pinnedRes.replanned.length, 0);

  // Automatic (unpinned) ports replan cleanly, move outside Linux ephemeral range, and keep pinned sibling untouched.
  const autoCfg = resolveConfig(dir, {
    app: { framework: 'custom', build: null, start: 'node s.mjs --port {port}' },
    database: { provider: 'mariadb' },
    ports: { app: 5200, autoReplan: true },
  });
  const autoRes = await resolvePortPlan({
    count: 2,
    runId: 'repl0002',
    config: autoCfg,
    provider,
    allowReplan: true,
    checkFree: async (p) => { if (p === 33101) throw new Error('EADDRINUSE'); },
    rangeProbe: { ephemeralRange: [32768, 60999], reservedRanges: [] },
  });
  assert.equal(autoRes.ok, true);
  assert.deepEqual(autoRes.replanned.map((r) => r.group), ['database']);
  assert.equal(autoRes.layout[0].web, 5201, 'pinned app port stays unchanged');
  assert.ok(autoRes.layout[0].db.port < 32768, 'replanned automatic db port prefers outside ephemeral range');
  assert.equal(autoRes.overlaps.overlaps.length, 0);

  // Consistent across env placeholders, Supabase config rewrite, and monitor status.json.
  const creds = provider.dryCredentials(autoRes.layout[0], autoCfg);
  const vals = placeholders(autoRes.layout[0], creds, { runId: 'repl0002', total: 2 }, provider, autoCfg);
  assert.equal(vals['db.port'], String(autoRes.layout[0].db.port));
  assert.equal(vals['app.port'], '5201');

  const status = createStatus(dir, 'repl0002', autoCfg, autoRes.layout, [{ ms: 100 }, { ms: 100 }]);
  status.phase('running');
  const statusJson = JSON.parse(await (await import('node:fs/promises')).readFile(path.join(dir, 'status.json'), 'utf8'));
  assert.equal(statusJson.shards[0].ports.db, autoRes.layout[0].db.port);
  assert.equal(statusJson.shards[0].ports.app, 5201);

  // Supabase config rewrite honors replanned Supabase block too.
  const sbCfg = resolveConfig(dir, { database: { provider: 'supabase' } });
  const sbProvider = getProvider('supabase');
  const sbRes = await resolvePortPlan({
    count: 1,
    runId: 'repl0003',
    config: sbCfg,
    provider: sbProvider,
    allowReplan: true,
    checkFree: async (p) => { if (p === 24011) throw new Error('EADDRINUSE'); },
  });
  assert.equal(sbRes.ok, true);
  const rewritten = shardConfigToml('project_id = "demo"\n[api]\nport = 54321\n[db]\nport = 54322\n', sbRes.layout[0], `http://127.0.0.1:${sbRes.layout[0].web}`);
  assert.match(rewritten, new RegExp(`port = ${sbRes.layout[0].supabase.api}`));
  assert.match(rewritten, new RegExp(`port = ${sbRes.layout[0].supabase.db}`));
});

test('bind race after preflight: an unrelated HTTP 200 server cannot satisfy waitForApp readiness (#19)', async t => {
  // 1. Start an unrelated HTTP 200 server on loopback (simulating a foreign process grabbing the port after preflight).
  const foreign = http.createServer((_req, res) => { res.writeHead(200); res.end('foreign'); });
  await new Promise((resolve) => foreign.listen(0, '127.0.0.1', resolve));
  t.after(() => new Promise((resolve) => foreign.close(resolve)));
  const port = foreign.address().port;

  // 2. Start a real shard child that stays alive briefly without owning the port (e.g. slow boot / retry loop).
  const tmp = mkdtempSync(path.join(os.tmpdir(), 'ss-bindrace-'));
  t.after(() => rmSync(tmp, { recursive: true, force: true }));
  const child = startTree(`${JSON.stringify(process.execPath)} -e "setTimeout(() => {}, 10000)"`, {
    cwd: tmp,
    env: process.env,
    logPath: path.join(tmp, 'app.log'),
  });
  t.after(() => stopTree(child, { graceMs: 1000 }));

  // 3. Even though http://127.0.0.1:<port>/ returns HTTP 200, waitForApp MUST reject the foreign owner!
  await assert.rejects(
    () => waitForApp(`http://127.0.0.1:${port}/`, {
      child,
      timeoutSec: 5,
      // Explicitly verify both real probe behavior (when available) and deterministic foreign-PID rejection:
      listenerProbe: async () => new Map([[port, { pid: process.pid, docker: false }]]),
      processProbe: async () => [
        { pid: process.pid, parent: 1, group: process.pid },
        { pid: child.pid, parent: process.pid, group: child.pid },
      ],
    }),
    /held by an unrelated process/,
  );

  // 4. When the listener IS inside child's process tree, waitForApp succeeds.
  await waitForApp(`http://127.0.0.1:${port}/`, {
    child,
    timeoutSec: 5,
    listenerProbe: async () => new Map([[port, { pid: child.pid + 500000, docker: false }]]),
    processProbe: async () => [
      { pid: child.pid, parent: process.pid, group: child.pid },
      { pid: child.pid + 500000, parent: child.pid, group: child.pid },
    ],
  });
});
