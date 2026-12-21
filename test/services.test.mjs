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
  resolveVolumeMount,
  serviceContainerOf,
  verifySidecarBinding,
} from '../src/services.mjs';

test('network.internal and services config validate cleanly and support hyphenated service placeholders (#3)', () => {
  const cfg = resolveConfig('/repo', {
    app: { dir: '.', framework: 'custom', build: null, start: 'node server.mjs --port {port}' },
    database: { provider: 'mariadb' },
    network: { internal: true, dbAlias: 'db' },
    services: {
      'mock-api': {
        image: 'node:24-alpine',
        network: 'internal',
        aliases: ['api.example.test'],
        env: { MOCK_SECRET: 'ephemeral-token', INTERNAL_DB: 'mysql://{db.user}:{db.password}@db:3306/{db.name}' },
        capAdd: ['NET_BIND_SERVICE'],
        readOnly: true,
        tmpfs: ['/tmp'],
      },
      proxy2: {
        image: 'caddy:2-alpine',
        network: 'both',
        port: 8080,
        ready: { path: '/health', timeoutSec: 15 },
      },
    },
    env: {
      INTERNAL_NET: '{network.internal}',
      MOCK_CONTAINER: '{service.mock-api.container}',
      PROXY_URL: '{service.proxy2.url}',
      PROXY_PORT: '{service.proxy2.port}',
      DATABASE_URL: '{db.url}',
    },
  });
  assert.equal(needsInternalNetwork(cfg), true);
  assert.equal(checkEnv(cfg).level, 'pass');

  const layout = layoutShards(2, 'abcd1234', cfg.ports, getProvider('mariadb'), cfg.services);
  assert.equal(layout[0].services.proxy2, 38001);
  assert.equal(layout[1].services.proxy2, 38002);
});

test('services validation rejects unsafe dbAlias, images, capabilities, volumes and ports (#3)', () => {
  // H2: loopback/IP dbAlias rejected
  for (const badAlias of ['127.0.0.1', 'localhost', '::1']) {
    assert.throws(() => resolveConfig('/repo', {
      app: { dir: '.', framework: 'custom', build: null, start: 'node s.mjs --port {port}' },
      database: { provider: 'mariadb' },
      network: { internal: true, dbAlias: badAlias },
    }), /dbAlias/);
  }

  // H3: Docker flag injection in image & privileged capAdd rejected
  assert.throws(() => resolveConfig('/repo', {
    app: { dir: '.', framework: 'custom', build: null, start: 'node s.mjs --port {port}' },
    database: { provider: 'mariadb' },
    services: { mock: { image: '--privileged' } },
  }), /valid Docker image/);

  for (const badCap of ['ALL', 'SYS_ADMIN', 'NET_ADMIN', 'bad-cap']) {
    assert.throws(() => resolveConfig('/repo', {
      app: { dir: '.', framework: 'custom', build: null, start: 'node s.mjs --port {port}' },
      database: { provider: 'mariadb' },
      services: { mock: { image: 'node:24', capAdd: [badCap] } },
    }), /allowed capabilities/);
  }

  // M3: Docker socket & invalid mount modes rejected; external path escape rejected
  assert.throws(() => resolveConfig('/repo', {
    app: { dir: '.', framework: 'custom', build: null, start: 'node s.mjs --port {port}' },
    database: { provider: 'mariadb' },
    services: { mock: { image: 'node:24', volumes: ['/var/run/docker.sock:/var/run/docker.sock:ro'] } },
  }), /Docker sockets/);

  assert.throws(() => resolveConfig('/repo', {
    app: { dir: '.', framework: 'custom', build: null, start: 'node s.mjs --port {port}' },
    database: { provider: 'mariadb' },
    services: { mock: { image: 'node:24', volumes: ['./mocks:/mocks:z'] } },
  }), /unsupported volume mount mode/);

  assert.throws(() => resolveVolumeMount('../outside:/mnt:ro', '/repo'), /escapes repository root/);

  // Internal + published port / explicit internal: false rejected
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
    ports: { app: 38000, database: 33100, step: 1, services: 38000 },
    services: { proxy: { image: 'caddy:2-alpine', port: 8080 } },
  }), /overlaps ports\.app/);
});

test('buildSidecarSpec uses --env-file (never inline env values) and least-privilege flags (#3)', () => {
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
    envFile: '/tmp/shardstack-env-test.env',
    owner: 'uid-1000',
  });

  assert.equal(internalSpec.containerName, serviceContainerOf(shard, 'mock'));
  assert.ok(internalSpec.args.includes('--init'));
  assert.ok(internalSpec.args.includes('no-new-privileges:true'));
  assert.ok(internalSpec.args.includes('--cap-drop'));
  assert.ok(internalSpec.args.includes('--read-only'));
  assert.ok(internalSpec.args.includes('--env-file'));
  assert.ok(internalSpec.args.includes('/tmp/shardstack-env-test.env'));
  assert.equal(internalSpec.connectArgs, null);
});

test('verifySidecarBinding enforces privilege, Internal=true network, exact membership and loopback port (#3)', () => {
  const shard = { index: 1, projectId: 'ss_abcd1234_1', services: { proxy: 38001 } };
  const internalSpec = {
    containerName: 'ss_abcd1234_1_svc_mock',
    mode: 'internal',
    primaryNetwork: 'ss_abcd1234_1_int',
    secondaryNetwork: null,
    hostPort: null,
    containerPort: null,
  };
  const validInternal = {
    Config: { Labels: { 'dev.shardstack.managed': 'true', 'dev.shardstack.owner': 'uid-1000', 'dev.shardstack.project': 'ss_abcd1234_1' } },
    State: { Running: true },
    HostConfig: { Privileged: false, SecurityOpt: ['no-new-privileges:true'], CapDrop: ['ALL'], CapAdd: ['NET_BIND_SERVICE'] },
    NetworkSettings: { Networks: { ss_abcd1234_1_int: {} }, Ports: {} },
  };
  assert.doesNotThrow(() => verifySidecarBinding(validInternal, internalSpec, shard, {
    owner: 'uid-1000',
    internalNetworkInspect: { Name: 'ss_abcd1234_1_int', Internal: true },
  }));

  // Non-internal network rejected
  assert.throws(() => verifySidecarBinding(validInternal, internalSpec, shard, {
    owner: 'uid-1000',
    internalNetworkInspect: { Name: 'ss_abcd1234_1_int', Internal: false },
  }), /not an internal air-gapped/);

  // Privileged mode rejected
  const priv = structuredClone(validInternal);
  priv.HostConfig.Privileged = true;
  assert.throws(() => verifySidecarBinding(priv, internalSpec, shard, { owner: 'uid-1000' }), /privileged mode/);

  // Disallowed CapAdd rejected
  const badCap = structuredClone(validInternal);
  badCap.HostConfig.CapAdd = ['SYS_ADMIN'];
  assert.throws(() => verifySidecarBinding(badCap, internalSpec, shard, { owner: 'uid-1000' }), /disallowed capability/);

  // Missing required loopback port binding on proxy rejected
  const proxySpec = {
    containerName: 'ss_abcd1234_1_svc_proxy',
    mode: 'both',
    primaryNetwork: 'ss_abcd1234_1_net',
    secondaryNetwork: 'ss_abcd1234_1_int',
    hostPort: 38001,
    containerPort: 8080,
  };
  const missingPort = {
    ...validInternal,
    NetworkSettings: { Networks: { ss_abcd1234_1_net: {}, ss_abcd1234_1_int: {} }, Ports: {} },
  };
  assert.throws(() => verifySidecarBinding(missingPort, proxySpec, shard, { owner: 'uid-1000' }), /missing expected loopback binding/);

  // Wildcard 0.0.0.0 bind rejected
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
