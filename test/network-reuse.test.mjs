import { test } from 'node:test';
import assert from 'node:assert/strict';
import { resolveConfig } from '../src/config.mjs';
import {
  createInternalNetwork,
  dbNetworkOf,
  ensureReusableNetwork,
  GATEWAY_MODE_OPTION,
  parseDockerMajorVersion,
  pickSubnetFromPool,
  preallocateShardNetworks,
  removeReusableNetworks,
  REUSABLE_LABEL,
  reusableNetworkName,
  SLOT_LABEL,
  supportsIsolatedGateway,
} from '../src/networks.mjs';
import { layoutShards } from '../src/plan.mjs';
import { buildDockerRunSpec, generateCredentials, MANAGED_LABEL, mariadbProvider, OWNER_LABEL } from '../src/providers/mysql.mjs';
import { supabaseProvider } from '../src/providers/supabase.mjs';

test('reusable network names are scoped by OS user and slot port, and dbNetworkOf feeds {db.network} (#38)', () => {
  const n1 = reusableNetworkName(33101, 'uid-1000');
  const n2 = reusableNetworkName(33101, 'uid-1001');
  assert.equal(n1, 'shardstack-uid1000-33101');
  assert.notEqual(n1, n2);

  const cfg = resolveConfig('/repo', {
    app: { framework: 'custom', build: null, start: null },
    database: { provider: 'mariadb', isolateNetwork: true },
    network: { reuse: true, subnetPool: { base: '10.220.0.0/20', size: 24 } },
  });
  const [shard] = layoutShards(1, 'abcd1234', cfg.ports, mariadbProvider);
  const creds = generateCredentials(shard, cfg.database, { reuseNetwork: true, owner: 'uid-1000' });
  assert.equal(creds.network, 'shardstack-uid1000-33101');
  const spec = buildDockerRunSpec('mariadb', shard, cfg.database, creds, { root: '/repo', owner: 'uid-1000' });
  const netIdx = spec.args.indexOf('--network');
  assert.equal(spec.args[netIdx + 1], 'shardstack-uid1000-33101');
  assert.equal(dbNetworkOf(shard, cfg, { owner: 'uid-1000', providerName: 'mariadb' }), 'shardstack-uid1000-33101');

  const sbCfg = resolveConfig('/repo', { database: { provider: 'supabase' }, network: { reuse: true } });
  const [sbShard] = layoutShards(1, 'abcd1234', sbCfg.ports, supabaseProvider);
  assert.equal(dbNetworkOf(sbShard, sbCfg, { owner: 'uid-1000', providerName: 'supabase' }), `shardstack-uid1000-${sbShard.supabase.db}`);

  assert.throws(() => resolveConfig('/repo', {
    app: { framework: 'custom', build: null, start: null },
    database: { provider: 'mariadb' },
    network: { subnetPool: { base: 'bad-cidr', size: 24 } },
  }), /subnetPool/);
});

test('second run reuses existing idle slot network without create/remove and rollback never deletes reused networks (#38)', async () => {
  const cfg = resolveConfig('/repo', {
    app: { framework: 'custom', build: null, start: null },
    database: { provider: 'mariadb', isolateNetwork: true },
    network: { reuse: true, subnetPool: { base: '10.220.0.0/22', size: 24 } },
  });
  const layout = layoutShards(2, 'run11111', cfg.ports, mariadbProvider);
  const networks = new Map();
  const createdCalls = [];
  const removedCalls = [];
  const owner = 'uid-1000';

  const makeRunCmd = (failOnCreate = null) => async (_bin, args) => {
    if (args[0] === 'info') return { code: 0, out: '29.10.2', err: '' };
    if (args[0] === 'network' && args[1] === 'inspect') {
      const target = args[2];
      if (args.length > 3) {
        return { code: 0, out: JSON.stringify([...networks.values()]), err: '' };
      }
      if (!networks.has(target)) return { code: 1, out: '', err: 'not found' };
      return { code: 0, out: JSON.stringify([networks.get(target)]), err: '' };
    }
    if (args[0] === 'network' && args[1] === 'ls') {
      return { code: 0, out: [...networks.keys()].join('\n'), err: '' };
    }
    if (args[0] === 'ps') return { code: 0, out: '', err: '' };
    if (args[0] === 'network' && args[1] === 'create') {
      const name = args.at(-1);
      if (failOnCreate && name === failOnCreate) {
        return { code: 1, out: '', err: 'all predefined address pools have been fully subnetted' };
      }
      const slotIdx = args.indexOf('--label') !== -1
        ? args.find((a) => a.startsWith(`${SLOT_LABEL}=`))?.split('=')[1]
        : null;
      const subnetIdx = args.indexOf('--subnet');
      const subnet = subnetIdx !== -1 ? args[subnetIdx + 1] : null;
      networks.set(name, {
        Name: name,
        Driver: 'bridge',
        Internal: false,
        Options: { 'com.docker.network.bridge.host_binding_ipv4': '127.0.0.1' },
        Labels: { [MANAGED_LABEL]: 'true', [REUSABLE_LABEL]: 'true', [OWNER_LABEL]: owner, [SLOT_LABEL]: slotIdx },
        Containers: {},
        IPAM: { Config: subnet ? [{ Subnet: subnet }] : [] },
      });
      createdCalls.push(name);
      return { code: 0, out: name, err: '' };
    }
    if (args[0] === 'network' && args[1] === 'rm') {
      removedCalls.push(args.at(-1));
      networks.delete(args.at(-1));
      return { code: 0, out: '', err: '' };
    }
    throw new Error(`unexpected docker args: ${args.join(' ')}`);
  };

  // Run 1 creates both reusable networks with non-overlapping subnets.
  const p1 = await preallocateShardNetworks(layout, { config: cfg, provider: mariadbProvider, env: {}, owner, runCmd: makeRunCmd() });
  assert.equal(p1.newlyCreated.size, 2);
  assert.equal(p1.reused.size, 0);
  assert.equal(createdCalls.length, 2);

  // Run 2 reuses both networks with ZERO create or remove calls!
  createdCalls.length = 0;
  const p2 = await preallocateShardNetworks(layout, { config: cfg, provider: mariadbProvider, env: {}, owner, runCmd: makeRunCmd() });
  assert.equal(p2.newlyCreated.size, 0);
  assert.equal(p2.reused.size, 2);
  assert.equal(createdCalls.length, 0);
  assert.equal(removedCalls.length, 0);

  // Run 3 where shard 1 is reused and shard 2 is missing & fails: rollback must NOT delete shard 1!
  const slot2 = reusableNetworkName(layout[1].db.port, owner);
  networks.delete(slot2);
  await assert.rejects(
    () => preallocateShardNetworks(layout, { config: cfg, provider: mariadbProvider, env: {}, owner, runCmd: makeRunCmd(slot2) }),
    (err) => err.code === 'NETWORK_POOL_EXHAUSTED' && err.rolledBack === 0,
  );
  assert.equal(networks.has(reusableNetworkName(layout[0].db.port, owner)), true);
});

test('ensureReusableNetwork refuses occupied, wrong-owner, or unsafe-binding networks (#38)', async () => {
  const mkInspect = (obj, psOut = '') => async (_bin, args) => {
    if (args[0] === 'network' && args[1] === 'inspect') return { code: 0, out: JSON.stringify([obj]), err: '' };
    if (args[0] === 'ps') return { code: 0, out: psOut, err: '' };
    throw new Error(`unexpected ${args.join(' ')}`);
  };

  await assert.rejects(
    () => ensureReusableNetwork('shardstack-uid1000-33101', 33101, {
      env: {}, owner: 'uid-1000',
      runCmd: mkInspect({
        Driver: 'bridge', Internal: false,
        Options: { 'com.docker.network.bridge.host_binding_ipv4': '127.0.0.1' },
        Labels: { [MANAGED_LABEL]: 'true', [REUSABLE_LABEL]: 'true', [OWNER_LABEL]: 'uid-1000', [SLOT_LABEL]: '33101' },
        Containers: { c1: { Name: 'running-db' } },
      }),
    }),
    /occupied/,
  );

  await assert.rejects(
    () => ensureReusableNetwork('shardstack-uid1000-33101', 33101, {
      env: {}, owner: 'uid-1000',
      runCmd: mkInspect({
        Driver: 'bridge', Internal: false,
        Options: { 'com.docker.network.bridge.host_binding_ipv4': '127.0.0.1' },
        Labels: { [MANAGED_LABEL]: 'true', [REUSABLE_LABEL]: 'true', [OWNER_LABEL]: 'uid-9999', [SLOT_LABEL]: '33101' },
        Containers: {},
      }),
    }),
    /not owned/,
  );

  await assert.rejects(
    () => ensureReusableNetwork('shardstack-uid1000-33101', 33101, {
      env: {}, owner: 'uid-1000',
      runCmd: mkInspect({
        Driver: 'bridge', Internal: false,
        Options: { 'com.docker.network.bridge.host_binding_ipv4': '0.0.0.0' },
        Labels: { [MANAGED_LABEL]: 'true', [REUSABLE_LABEL]: 'true', [OWNER_LABEL]: 'uid-1000', [SLOT_LABEL]: '33101' },
        Containers: {},
      }),
    }),
    /incompatible driver or binding/,
  );
});

test('internal networks use gateway_mode_ipv4=isolated on Docker 28+ and fall back cleanly on older engines (#38)', async () => {
  assert.equal(parseDockerMajorVersion('29.10.2'), 29);
  assert.equal(supportsIsolatedGateway('28.0.0'), true);
  assert.equal(supportsIsolatedGateway('27.5.1'), false);

  const calls29 = [];
  await createInternalNetwork('ss_abcd1234_1_int', { projectId: 'ss_abcd1234_1', index: 1 }, {
    root: '/repo', env: {}, owner: 'uid-1000', dockerVersion: '29.10.2',
    runCmd: async (_bin, args) => { calls29.push(args); return { code: 0, out: '', err: '' }; },
  });
  assert.equal(calls29.length, 1);
  assert.ok(calls29[0].includes(`${GATEWAY_MODE_OPTION}=isolated`));

  const callsOld = [];
  await createInternalNetwork('ss_abcd1234_1_int', { projectId: 'ss_abcd1234_1', index: 1 }, {
    root: '/repo', env: {}, owner: 'uid-1000', dockerVersion: null,
    runCmd: async (_bin, args) => {
      callsOld.push(args);
      if (args.includes(`${GATEWAY_MODE_OPTION}=isolated`)) {
        return { code: 1, out: '', err: 'invalid option gateway_mode_ipv4' };
      }
      return { code: 0, out: '', err: '' };
    },
  });
  assert.equal(callsOld.length, 2);
  assert.ok(!callsOld[1].includes(`${GATEWAY_MODE_OPTION}=isolated`));
});

test('pickSubnetFromPool skips overlapping subnets and removeReusableNetworks skips active ones (#38)', () => {
  const s1 = pickSubnetFromPool({ base: '10.220.0.0/22', size: 24 }, ['10.220.0.0/24', '10.220.1.0/24'], 0);
  assert.equal(s1, '10.220.2.0/24');
  assert.throws(
    () => pickSubnetFromPool({ base: '10.220.0.0/23', size: 24 }, ['10.220.0.0/24', '10.220.1.0/24'], 0),
    /no free non-overlapping subnets/,
  );

  const removed = [];
  const res = removeReusableNetworks('uid-1000', {
    dockerExec: (args) => {
      if (args[0] === 'network' && args[1] === 'ls') return 'net-idle\t33101\nnet-busy\t33102\n';
      if (args[0] === 'network' && args[1] === 'inspect') {
        const name = args[2];
        return JSON.stringify([{
          Labels: { [MANAGED_LABEL]: 'true', [REUSABLE_LABEL]: 'true', [OWNER_LABEL]: 'uid-1000' },
          Containers: name === 'net-busy' ? { c1: {} } : {},
        }]);
      }
      if (args[0] === 'ps') return args.at(-1).includes('net-busy') ? 'c1\n' : '';
      if (args[0] === 'network' && args[1] === 'rm') { removed.push(args[2]); return ''; }
      throw new Error(`unexpected ${args.join(' ')}`);
    },
  });
  assert.equal(res.removed, 1);
  assert.equal(res.skipped, 1);
  assert.deepEqual(removed, ['net-idle']);
});
