import { test } from 'node:test';
import assert from 'node:assert/strict';
import { resolveConfig } from '../src/config.mjs';
import { checkEnv } from '../src/checks.mjs';
import { layoutShards } from '../src/plan.mjs';
import { getProvider } from '../src/providers/index.mjs';
import {
  buildSidecarSpec,
  internalNetworkOf,
  needsInternalNetwork,
  serviceContainerOf,
  verifySidecarBinding,
} from '../src/services.mjs';

test('network.internal and services config validate cleanly and expose placeholders (#3)', () => {
  const cfg = resolveConfig('/repo', {
    app: { dir: '.', framework: 'custom', build: null, start: 'node server.mjs --port {port}' },
    database: { provider: 'mariadb' },
    network: { internal: true, dbAlias: 'db' },
    services: {
      mock: {
        image: 'node:24-alpine',
        network: 'internal',
        aliases: ['api.example.test'],
        env: { MOCK_SECRET: 'ephemeral-token', INTERNAL_DB: 'mysql://{db.user}:{db.password}@db:3306/{db.name}' },
        capAdd: ['NET_BIND_SERVICE'],
        readOnly: true,
        tmpfs: ['/tmp'],
      },
      proxy: {
        image: 'caddy:2-alpine',
        network: 'both',
        port: 8080,
        ready: { path: '/health', timeoutSec: 15 },
      },
    },
    env: {
      INTERNAL_NET: '{network.internal}',
      MOCK_CONTAINER: '{service.mock.container}',
      PROXY_URL: '{service.proxy.url}',
      PROXY_PORT: '{service.proxy.port}',
      DATABASE_URL: '{db.url}',
    },
  });
  assert.equal(needsInternalNetwork(cfg), true);
  assert.equal(checkEnv(cfg).level, 'pass');

  const layout = layoutShards(2, 'abcd1234', cfg.ports, getProvider('mariadb'), cfg.services);
  assert.equal(layout[0].services.proxy, 38001);
  assert.equal(layout[1].services.proxy, 38002);
});

test('services validation rejects unsafe network/port/capability/alias configs (#3)', () => {
  assert.throws(() => resolveConfig('/repo', {
    app: { dir: '.', framework: 'custom', build: null, start: 'node s.mjs --port {port}' },
    database: { provider: 'mariadb' },
    network: { internal: false },
    services: { mock: { image: 'node:24', network: 'internal' } },
  }), /requires network\.internal/);

  assert.throws(() => resolveConfig('/repo', {
    app: { dir: '.', framework: 'custom', build: null, start: 'node s.mjs --port {port}' },
    database: { provider: 'mariadb' },
    network: { internal: true },
    services: { mock: { image: 'node:24', network: 'internal', port: 8080 } },
  }), /cannot be published when/);

  assert.throws(() => resolveConfig('/repo', {
    app: { dir: '.', framework: 'custom', build: null, start: 'node s.mjs --port {port}' },
    database: { provider: 'mariadb' },
    services: { mock: { image: 'node:24', capAdd: ['bad-cap'] } },
  }), /Linux capability/);

  assert.throws(() => resolveConfig('/repo', {
    app: { dir: '.', framework: 'custom', build: null, start: 'node s.mjs --port {port}' },
    database: { provider: 'mariadb' },
    ports: { app: 38000, database: 33100, step: 1, services: 38000 },
    services: { proxy: { image: 'caddy:2-alpine', port: 8080 } },
  }), /overlaps ports\.app/);
});

test('buildSidecarSpec hardens containers, keeps env values out of argv, and supports both networks (#3)', () => {
  const shard = { index: 1, projectId: 'ss_abcd1234_1', web: 3101, db: { host: '127.0.0.1', port: 33101 }, services: { proxy: 38001 } };
  const internalSpec = buildSidecarSpec('mock', {
    image: 'node:24-alpine',
    network: 'internal',
    aliases: ['api.example.test'],
    command: ['node', '/mock.mjs'],
    capAdd: ['NET_BIND_SERVICE'],
    readOnly: true,
    tmpfs: ['/tmp'],
  }, shard, {
    root: '/repo',
    bridgeNetwork: 'ss_abcd1234_1_net',
    internalNetwork: internalNetworkOf(shard),
    envValues: { API_SECRET: 'super-secret-value' },
    owner: 'uid-1000',
  });

  assert.equal(internalSpec.containerName, serviceContainerOf(shard, 'mock'));
  assert.ok(internalSpec.args.includes('--init'));
  assert.ok(internalSpec.args.includes('no-new-privileges:true'));
  assert.ok(internalSpec.args.includes('--cap-drop'));
  assert.ok(internalSpec.args.includes('--read-only'));
  assert.ok(internalSpec.args.includes(internalNetworkOf(shard)));
  assert.ok(internalSpec.args.includes('api.example.test'));
  assert.equal(internalSpec.connectArgs, null);
  assert.ok(!internalSpec.args.join(' ').includes('super-secret-value'));

  const bothSpec = buildSidecarSpec('proxy', {
    image: 'caddy:2-alpine',
    network: 'both',
    port: 8080,
    aliases: ['edge'],
  }, shard, {
    root: '/repo',
    bridgeNetwork: 'ss_abcd1234_1_net',
    internalNetwork: internalNetworkOf(shard),
    owner: 'uid-1000',
  });
  assert.ok(bothSpec.args.includes('127.0.0.1:38001:8080'));
  assert.ok(bothSpec.connectArgs.includes(internalNetworkOf(shard)));
  assert.ok(bothSpec.connectArgs.includes('edge'));
});

test('verifySidecarBinding enforces internal-only network isolation and 127.0.0.1 port binding (#3)', () => {
  const shard = { index: 1, projectId: 'ss_abcd1234_1', services: { proxy: 38001 } };
  const internalSpec = {
    containerName: 'ss_abcd1234_1_svc_mock',
    mode: 'internal',
    primaryNetwork: 'ss_abcd1234_1_int',
    hostPort: null,
    containerPort: null,
  };
  const validInternal = {
    Config: { Labels: { 'dev.shardstack.managed': 'true', 'dev.shardstack.owner': 'uid-1000', 'dev.shardstack.project': 'ss_abcd1234_1' } },
    State: { Running: true },
    HostConfig: { SecurityOpt: ['no-new-privileges:true'] },
    NetworkSettings: { Networks: { ss_abcd1234_1_int: {} }, Ports: {} },
  };
  assert.doesNotThrow(() => verifySidecarBinding(validInternal, internalSpec, shard, { owner: 'uid-1000' }));

  const leakedBridge = structuredClone(validInternal);
  leakedBridge.NetworkSettings.Networks.bridge = {};
  assert.throws(() => verifySidecarBinding(leakedBridge, internalSpec, shard, { owner: 'uid-1000' }), /must be attached only to/);

  const proxySpec = {
    containerName: 'ss_abcd1234_1_svc_proxy',
    mode: 'both',
    primaryNetwork: 'ss_abcd1234_1_net',
    hostPort: 38001,
    containerPort: 8080,
  };
  const unsafeWildcard = {
    ...validInternal,
    NetworkSettings: {
      Networks: { ss_abcd1234_1_net: {}, ss_abcd1234_1_int: {} },
      Ports: { '8080/tcp': [{ HostIp: '0.0.0.0', HostPort: '38001' }] },
    },
  };
  assert.throws(() => verifySidecarBinding(unsafeWildcard, proxySpec, shard, { owner: 'uid-1000' }), /unsafe port binding/);
});

test('checkEnv rejects remote URLs inside sidecar env and command (#3)', () => {
  const badSidecarEnv = resolveConfig('/repo', {
    app: { dir: '.', framework: 'custom', build: null, start: 'node s.mjs --port {port}' },
    database: { provider: 'mariadb' },
    services: {
      mock: { image: 'node:24', env: { DATABASE_URL: 'mysql://root:pass@prod.db.example.com:3306/app' } },
    },
  });
  assert.equal(checkEnv(badSidecarEnv).level, 'fail');
});
