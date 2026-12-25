import { test } from 'node:test';
import assert from 'node:assert/strict';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  cleanupStaleTracked,
  cleanupTrackedResources,
  readTrackedResources,
  trackDockerResource,
  trackedOwnerFile,
} from '../src/docker-tracking.mjs';
import { assembleDockerSample } from '../src/monitor-probes.mjs';
import { MANAGED_LABEL, OWNER_LABEL, PROJECT_LABEL } from '../src/providers/mysql.mjs';
import { ownerId } from '../src/state.mjs';

function mockDocker(inventory, { engine = 'eng-1' } = {}) {
  const removed = [];
  const exec = (args) => {
    if (args[0] === 'info') return `${engine}\n`;
    if (args[0] === 'inspect') {
      const type = args[2];
      const target = args[3];
      const bucket = inventory[`${type}s`] ?? {};
      const found = bucket[target] ?? Object.values(bucket).find((o) => (o.Id === target || o.Name === target || o.Name === `/${target}`));
      if (!found) {
        const e = new Error(`Error: No such ${type}: ${target}`);
        e.stderr = e.message;
        throw e;
      }
      return JSON.stringify([found]);
    }
    if (args[0] === 'rm') {
      const id = args.at(-1);
      removed.push(`container:${id}`);
      delete inventory.containers[id];
      return id;
    }
    if (args[0] === 'volume' && args[1] === 'rm') {
      const name = args.at(-1);
      removed.push(`volume:${name}`);
      delete inventory.volumes[name];
      return name;
    }
    if (args[0] === 'network' && args[1] === 'rm') {
      const id = args.at(-1);
      removed.push(`network:${id}`);
      delete inventory.networks[id];
      return id;
    }
    throw new Error(`unexpected docker call: ${args.join(' ')}`);
  };
  return { exec, removed };
}

test('observe-only resources contribute to monitor metrics, deduplicate with provider resources and are never deleted (#30)', async t => {
  const dir = mkdtempSync(path.join(os.tmpdir(), 'ss-track-obs-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const trackFile = path.join(dir, 'docker-resources.jsonl');
  const owner = ownerId();
  const projectId = 'ss_obs00001_1';

  const inv = {
    containers: {
      'cid_db_111111111111': { Id: 'cid_db_111111111111', Name: '/ss_obs00001_1_db', Created: '2026-12-25T10:00:00Z', Config: { Labels: { [MANAGED_LABEL]: 'true', [OWNER_LABEL]: owner, [PROJECT_LABEL]: projectId } } },
      'cid_app_222222222222': { Id: 'cid_app_222222222222', Name: '/test-app-1', Created: '2026-12-25T10:01:00Z', Config: { Labels: {} } },
    },
    volumes: { 'vol_extra_1': { Name: 'vol_extra_1', CreatedAt: '2026-12-25T10:01:00Z', Labels: {} } },
    networks: { 'nid_extra_111111111111': { Id: 'nid_extra_111111111111', Name: 'test-net-1', Created: '2026-12-25T10:01:00Z', Labels: {}, Containers: {} } },
  };
  const { exec, removed } = mockDocker(inv);

  // Register BOTH a provider container (duplicate!) and a test-created app container/network/volume as observe-only.
  trackDockerResource({ kind: 'container', id: 'cid_db_111111111111', mode: 'observe' }, { file: trackFile, projectId, runId: 'obs00001', shard: 1, dockerExec: exec });
  trackDockerResource({ kind: 'container', id: 'cid_app_222222222222', mode: 'observe' }, { file: trackFile, projectId, runId: 'obs00001', shard: 1, dockerExec: exec });
  trackDockerResource({ kind: 'volume', id: 'vol_extra_1', mode: 'observe' }, { file: trackFile, projectId, runId: 'obs00001', shard: 1, dockerExec: exec });
  trackDockerResource({ kind: 'network', id: 'nid_extra_111111111111', mode: 'observe' }, { file: trackFile, projectId, runId: 'obs00001', shard: 1, dockerExec: exec });

  const records = readTrackedResources(trackFile);
  assert.equal(records.length, 4);

  // Even with allowCleanup: true, observe-only registrations MUST NEVER be deleted!
  const cleanRes = cleanupTrackedResources(records, { projectId, owner, allowCleanup: true, dockerExec: exec });
  assert.deepEqual(removed, []);
  assert.equal(cleanRes.skippedObserve, 4);
  assert.deepEqual(cleanRes.errors, []);

  // Monitor assembly deduplicates cid_db_111111111111 against provider container and includes test-created app container!
  const projects = await assembleDockerSample(
    {
      containers: [
        `cid_db_111111111111\t${projectId}\t${owner}\t\trunning\t127.0.0.1:33101->3306/tcp\tss_obs00001_1_db`,
        `cid_app_222222222222\t\t\t\trunning\t127.0.0.1:4101->3000/tcp\ttest-app-1`,
        `cid_foreign_99999999\t\t\t\trunning\t127.0.0.1:8080->80/tcp\tforeign-web`,
      ],
      volumes: ['vol_extra_1\t\t\t', 'vol_foreign\t\t\t'],
      networks: ['nid_extra_111111111111\t\t\t\t\ttest-net-1', 'nid_foreign\t\t\t\t\tforeign-net'],
    },
    {
      owner,
      trackedByProject: new Map([[projectId, records]]),
      sampleStats: async () => [
        JSON.stringify({ ID: 'cid_db_111111111111', CPUPerc: '4.0%', MemUsage: '100MiB / 4GiB' }),
        JSON.stringify({ ID: 'cid_app_222222222222', CPUPerc: '6.0%', MemUsage: '200MiB / 4GiB' }),
      ],
    },
  );

  const item = projects.get(projectId);
  assert.equal(item.containers, 2, 'provider DB + tracked test app counted once each (not 3!)');
  assert.equal(item.volumes, 1);
  assert.equal(item.networks, 1);
  assert.equal(item.stats.length, 2);
  assert.equal(item.tracking.coverage, 'complete');
  assert.equal(item.tracking.observed, 4);
  assert.equal(item.tracking.cleanupEligible, 0);

  // Sampling failure preserves unknown stats (expected > stats.length -> monitor reports null).
  const failedStats = await assembleDockerSample(
    { containers: [`cid_app_222222222222\t\t\t\trunning\t\ttest-app-1`], volumes: [], networks: [] },
    { owner, trackedByProject: new Map([[projectId, [records[1]]]]), sampleStats: async () => null },
  );
  assert.equal(failedStats.get(projectId).expected, 1);
  assert.equal(failedStats.get(projectId).stats.length, 0);
});

test('opt-in cleanup verifies immutable identity, blocks reused names, unverified names, shared networks and live runs (#30)', t => {
  const dir = mkdtempSync(path.join(os.tmpdir(), 'ss-track-clean-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const owner = ownerId();
  const projectId = 'ss_cln00001_1';

  const inv = {
    containers: {
      'cid_ok_111111111111': { Id: 'cid_ok_111111111111', Name: '/owned-app', Created: '2026-12-25T11:00:00Z', Config: { Labels: {} } },
      'cid_reused_22222222': { Id: 'cid_reused_22222222', Name: '/reused-name', Created: '2026-12-25T12:99:00Z', Config: { Labels: {} } },
      'cid_unver_33333333': { Id: 'cid_unver_33333333', Name: '/bare-foreign', Created: '2026-12-25T11:00:00Z', Config: { Labels: {} } },
      'cid_foreign_4444444': { Id: 'cid_foreign_4444444', Name: '/other-team', Created: '2026-12-25T11:00:00Z', Config: { Labels: {} } },
    },
    volumes: {
      'vol_ok_1': { Name: 'vol_ok_1', CreatedAt: '2026-12-25T11:00:00Z', Labels: {} },
    },
    networks: {
      'nid_ok_111111111111': { Id: 'nid_ok_111111111111', Name: 'owned-net', Created: '2026-12-25T11:00:00Z', Labels: {}, Containers: {} },
      'nid_shared_22222222': { Id: 'nid_shared_22222222', Name: 'shared-net', Created: '2026-12-25T11:00:00Z', Labels: {}, Containers: { cid_foreign_4444444: {} } },
    },
  };
  const { exec, removed } = mockDocker(inv, { engine: 'eng-1' });

  const records = [
    // Valid immutable ID + Created + engine match -> ALLOWED
    { kind: 'container', id: 'cid_ok_111111111111', name: 'owned-app', createdAt: '2026-12-25T11:00:00Z', engine: 'eng-1', mode: 'cleanup', owner, projectId },
    // Reused name: timestamp changed -> REFUSED
    { kind: 'container', id: 'cid_reused_22222222', name: 'reused-name', createdAt: '2026-12-25T10:00:00Z', engine: 'eng-1', mode: 'cleanup', owner, projectId },
    // Bare name whose ID does not match immutable ID -> REFUSED (possible reused name)
    { kind: 'container', id: 'bare-foreign', name: 'bare-foreign', createdAt: null, engine: 'eng-1', mode: 'cleanup', owner, projectId },
    // ID matches, but no createdAt proof and no ShardStack labels -> REFUSED (ownership unverified)
    { kind: 'container', id: 'cid_unver_33333333', name: 'bare-foreign', createdAt: null, engine: 'eng-1', mode: 'cleanup', owner, projectId },
    // Valid volume -> ALLOWED
    { kind: 'volume', id: 'vol_ok_1', name: 'vol_ok_1', createdAt: '2026-12-25T11:00:00Z', engine: 'eng-1', mode: 'cleanup', owner, projectId },
    // Valid isolated network -> ALLOWED
    { kind: 'network', id: 'nid_ok_111111111111', name: 'owned-net', createdAt: '2026-12-25T11:00:00Z', engine: 'eng-1', mode: 'cleanup', owner, projectId },
    // Shared network still attached to foreign container -> REFUSED
    { kind: 'network', id: 'nid_shared_22222222', name: 'shared-net', createdAt: '2026-12-25T11:00:00Z', engine: 'eng-1', mode: 'cleanup', owner, projectId },
  ];

  // With allowCleanup: false (default), ZERO resources are deleted.
  const denied = cleanupTrackedResources(records, { projectId, owner, allowCleanup: false, dockerExec: exec });
  assert.deepEqual(removed, []);
  assert.equal(denied.skippedObserve, records.length);

  // With allowCleanup: true, ONLY verified own resources are removed in 3-phase order (container -> volume -> network).
  const res = cleanupTrackedResources(records, { projectId, owner, allowCleanup: true, dockerExec: exec });
  assert.deepEqual(removed, ['container:cid_ok_111111111111', 'volume:vol_ok_1', 'network:nid_ok_111111111111']);
  assert.equal(res.skippedUnverified, 4);
  assert.ok(res.errors.some((e) => /reused name/.test(e)));
  assert.ok(res.errors.some((e) => /ownership unverified/.test(e)));
  assert.ok(res.errors.some((e) => /shared with unrelated/.test(e)));
  // Foreign & reused & shared resources are still intact in inventory!
  assert.ok(inv.containers.cid_reused_22222222);
  assert.ok(inv.containers.cid_unver_33333333);
  assert.ok(inv.containers.cid_foreign_4444444);
  assert.ok(inv.networks.nid_shared_22222222);
});

test('stale opt-in recovery removes crashed-run tracked containers while preserving live concurrent runs (#30)', t => {
  const baseDir = mkdtempSync(path.join(os.tmpdir(), 'ss-track-stale-'));
  chmodSync(baseDir, 0o700);
  t.after(() => rmSync(baseDir, { recursive: true, force: true }));
  const owner = ownerId();

  const inv = {
    containers: {
      'cid_dead_111111111111': { Id: 'cid_dead_111111111111', Name: '/dead-c', Created: '2026-12-25T10:00:00Z', Config: { Labels: {} } },
      'cid_live_222222222222': { Id: 'cid_live_222222222222', Name: '/live-c', Created: '2026-12-25T10:00:00Z', Config: { Labels: {} } },
    },
    volumes: {},
    networks: {},
  };
  const { exec, removed } = mockDocker(inv, { engine: 'eng-1' });

  // Write durable private tracked-cleanup claim files for one dead run and one live concurrent run.
  const deadFile = trackedOwnerFile('ss_dead0001_1', baseDir);
  const liveFile = trackedOwnerFile('ss_live0002_1', baseDir);
  mkdirSync(path.dirname(deadFile), { recursive: true, mode: 0o700 });
  writeFileSync(deadFile, JSON.stringify({
    kind: 'container', id: 'cid_dead_111111111111', name: 'dead-c', createdAt: '2026-12-25T10:00:00Z',
    engine: 'eng-1', mode: 'cleanup', owner, projectId: 'ss_dead0001_1', runId: 'dead0001', pid: 999999999,
  }) + '\n', { mode: 0o600 });
  writeFileSync(liveFile, JSON.stringify({
    kind: 'container', id: 'cid_live_222222222222', name: 'live-c', createdAt: '2026-12-25T10:00:00Z',
    engine: 'eng-1', mode: 'cleanup', owner, projectId: 'ss_live0002_1', runId: 'live0002', pid: process.pid,
  }) + '\n', { mode: 0o600 });

  const recovered = cleanupStaleTracked(new Set(['live0002']), { baseDir, owner, dockerExec: exec });
  assert.deepEqual(removed, ['container:cid_dead_111111111111']);
  assert.equal(recovered.containers, 1);
  assert.deepEqual(recovered.errors, []);
  assert.equal(existsSync(deadFile), false, 'dead claim retired after clean removal');
  assert.equal(existsSync(liveFile), true, 'live run claim untouched');
  assert.ok(inv.containers.cid_live_222222222222, 'live run container untouched');
});
