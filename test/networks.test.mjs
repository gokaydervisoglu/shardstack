import { test } from 'node:test';
import assert from 'node:assert/strict';
import { resolveConfig } from '../src/config.mjs';
import { checkResources } from '../src/checks.mjs';
import {
  evaluateDockerNetworkCheck,
  networkDemand,
  networksPerShard,
  parseAddressPoolsCapacity,
  preallocateShardNetworks,
  probeDockerNetworkCapacity,
} from '../src/networks.mjs';
import { explainAutoShardCount, layoutShards } from '../src/plan.mjs';
import { getProvider } from '../src/providers/index.mjs';

test('networksPerShard models isolated MySQL, isolation off, Supabase CLI and extra internal networks (#20)', () => {
  const isoMysql = resolveConfig('/repo', {
    app: { framework: 'custom', build: null, start: null },
    database: { provider: 'mariadb', isolateNetwork: true },
  });
  assert.equal(networksPerShard(isoMysql).total, 1);
  assert.equal(networkDemand(isoMysql, 4).total, 4);

  const noIsoMysql = resolveConfig('/repo', {
    app: { framework: 'custom', build: null, start: null },
    database: { provider: 'mysql', isolateNetwork: false },
  });
  assert.equal(networksPerShard(noIsoMysql).total, 0);

  const isoMysqlPlusInternal = resolveConfig('/repo', {
    app: { framework: 'custom', build: null, start: null },
    database: { provider: 'mariadb', isolateNetwork: true },
    network: { internal: true },
  });
  assert.equal(networksPerShard(isoMysqlPlusInternal).total, 2);
  assert.equal(networkDemand(isoMysqlPlusInternal, 8).total, 16);

  const noIsoMysqlPlusInternal = resolveConfig('/repo', {
    app: { framework: 'custom', build: null, start: null },
    database: { provider: 'mariadb', isolateNetwork: false },
    network: { internal: true },
  });
  assert.equal(networksPerShard(noIsoMysqlPlusInternal).total, 1);

  // Supabase ALWAYS consumes 1 DB network per shard (either ShardStack's isolated bridge or Supabase CLI's own network).
  const sbIso = resolveConfig('/repo', { database: { provider: 'supabase', isolateNetwork: true } });
  const sbNoIso = resolveConfig('/repo', { database: { provider: 'supabase', isolateNetwork: false } });
  const sbInternal = resolveConfig('/repo', { database: { provider: 'supabase', isolateNetwork: false }, network: { internal: true } });
  assert.equal(networksPerShard(sbIso).total, 1);
  assert.equal(networksPerShard(sbNoIso).total, 1);
  assert.equal(networksPerShard(sbNoIso).ownedTotal, 0);
  assert.equal(networksPerShard(sbInternal).total, 2);
});

test('probeDockerNetworkCapacity reports demand, known constraints and unknown capacity separately without creating networks (#20)', async () => {
  const calls = [];
  const runCmd = async (bin, args) => {
    calls.push([bin, ...args]);
    if (args[0] === 'network' && args[1] === 'ls') {
      return { code: 0, out: 'id1\tbridge\nid2\tapp_net\nid3\tother_net\n', err: '' };
    }
    if (args[0] === 'info') {
      return { code: 0, out: JSON.stringify({ ID: 'eng1', SecurityOptions: [] }), err: '' };
    }
    throw new Error(`unexpected command: ${bin} ${args.join(' ')}`);
  };

  const cfg = resolveConfig('/repo', {
    app: { framework: 'custom', build: null, start: null },
    database: { provider: 'mariadb', isolateNetwork: true },
    network: { internal: true },
  });

  // Unknown pool capacity when neither docker info nor daemon.json exposes default-address-pools.
  const unknownCap = await probeDockerNetworkCapacity({
    config: cfg,
    env: {},
    reservedNetworks: 4,
    runCmd,
    readFile: () => null,
    platformName: 'linux',
  });
  assert.equal(unknownCap.confidence, 'unknown');
  assert.equal(unknownCap.existingBridgeNetworks, 3);
  assert.equal(unknownCap.available, null);
  assert.ok(!calls.some((c) => c.includes('create')), 'probe must never create networks');

  const checkUnknown = evaluateDockerNetworkCheck(cfg, 4, unknownCap);
  assert.equal(checkUnknown.level, 'pass');
  assert.match(checkUnknown.detail, /demand 8/);
  assert.match(checkUnknown.detail, /existing bridge networks: 3/);
  assert.match(checkUnknown.detail, /reserved by active runs: 4/);
  assert.match(checkUnknown.detail, /pool capacity: unknown/);

  // Known capacity from daemon.json default-address-pools.
  assert.equal(parseAddressPoolsCapacity([{ base: '172.80.0.0/20', size: 24 }]), 16);
  const knownCap = await probeDockerNetworkCapacity({
    config: cfg,
    env: {},
    reservedNetworks: 2,
    runCmd,
    readFile: () => JSON.stringify({ 'default-address-pools': [{ base: '172.80.0.0/21', size: 24 }] }),
    platformName: 'linux',
  });
  assert.equal(knownCap.confidence, 'known');
  assert.equal(knownCap.totalCapacity, 8);
  assert.equal(knownCap.available, 1); // 8 total - 3 existing - 2 reserved - 2 headroom = 1
  const checkInsufficient = evaluateDockerNetworkCheck(cfg, 2, knownCap);
  assert.equal(checkInsufficient.level, 'fail');
  assert.match(checkInsufficient.detail, /demand 4/);
  assert.match(checkInsufficient.detail, /known capacity 1 available/);
});

test('automatic plan explains reductions when Docker network capacity is the bottleneck (#20)', async () => {
  const cfg = resolveConfig('/repo', {
    app: { framework: 'custom', build: null, start: null },
    database: { provider: 'mariadb', isolateNetwork: true },
    network: { internal: true },
    shards: { max: 8, perShard: { ramGiB: 0.5, cpuThreads: 1, diskGiB: 0.1 }, reserve: { ramGiB: 0, diskGiB: 0, networks: 2 } },
  });
  const explained = explainAutoShardCount({
    cpuThreads: 16,
    availableGiB: 32,
    freeGiB: 100,
    freeWatches: 64,
    freeNetworks: 6,
    networksPerShard: 2,
  }, cfg.shards);
  assert.equal(explained.count, 3);
  assert.deepEqual(explained.limitingFactors, ['networks']);

  const res = await checkResources(cfg, process.cwd(), {
    networkCapacity: {
      existingBridgeNetworks: 2,
      reservedNetworks: 0,
      headroom: 2,
      totalCapacity: 10,
      freeBeforeHeadroom: 8,
      available: 6,
      confidence: 'known',
      source: 'config (network.poolCapacity)',
      error: null,
    },
  });
  assert.ok(res.count <= 3);
  const netCheck = res.checks.find((c) => c.name === 'Docker networks');
  assert.equal(netCheck.level, 'pass');
});

test('pool exhaustion partway through preallocation rolls back ONLY owned networks and preserves concurrent resources (#20)', async () => {
  const cfg = resolveConfig('/repo', {
    app: { framework: 'custom', build: null, start: null },
    database: { provider: 'mariadb', isolateNetwork: true },
    network: { internal: true },
  });
  const provider = getProvider('mariadb');
  const layout = layoutShards(3, 'pool0001', cfg.ports, provider);

  // Pretend a concurrent run already owns two networks on the same host.
  const existing = new Set(['ss_other001_1_net', 'ss_other001_1_int']);
  const createdOrder = [];
  const removedOrder = [];

  const runCmd = async (_bin, args) => {
    if (args[0] === 'network' && args[1] === 'create') {
      const name = args.at(-1);
      // Fail on the 5th created network (shard 3's DB network) with Docker's IPAM pool exhaustion message.
      if (createdOrder.length === 4) {
        return { code: 1, out: '', err: 'Error response from daemon: all predefined address pools have been fully subnetted', aborted: false };
      }
      existing.add(name);
      createdOrder.push(name);
      return { code: 0, out: name, err: '', aborted: false };
    }
    if (args[0] === 'network' && args[1] === 'rm') {
      const name = args.at(-1);
      existing.delete(name);
      removedOrder.push(name);
      return { code: 0, out: name, err: '', aborted: false };
    }
    throw new Error(`unexpected docker args: ${args.join(' ')}`);
  };

  await assert.rejects(
    () => preallocateShardNetworks(layout, { config: cfg, provider, env: {}, runCmd }),
    (err) => {
      assert.equal(err.code, 'NETWORK_POOL_EXHAUSTED');
      assert.equal(err.rolledBack, 4);
      assert.deepEqual(err.rollbackErrors, []);
      return true;
    },
  );

  // All 4 networks created by this run were rolled back in reverse order.
  assert.deepEqual(removedOrder, [...createdOrder].reverse());
  // Concurrent run's networks are completely untouched.
  assert.deepEqual([...existing].sort(), ['ss_other001_1_int', 'ss_other001_1_net']);
});
