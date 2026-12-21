import { test } from 'node:test';
import assert from 'node:assert/strict';
import { resolveConfig } from '../src/config.mjs';
import { layoutShards } from '../src/plan.mjs';
import {
  buildDockerRunSpec,
  CONTAINER_CAPS,
  findStaleMysql,
  generateCredentials,
  MANAGED_LABEL,
  mariadbProvider,
  mysqlProvider,
  OWNER_LABEL,
  PROJECT_LABEL,
  PROVIDER_LABEL,
  readinessCommand,
  verifyContainerBinding,
} from '../src/providers/mysql.mjs';
import { ownerId } from '../src/state.mjs';

test('mariadb and mysql layout allocates unique ports and detects overlap with app ports', () => {
  const cfg = resolveConfig('/repo', {
    app: { framework: 'custom', build: null, start: 'node app.js --port {port}' },
    database: { provider: 'mariadb' },
    ports: { app: 3100, database: 33100, step: 1 },
  });
  const shards = layoutShards(3, 'abcd1234', cfg.ports, mariadbProvider);
  assert.deepEqual(shards.map((s) => s.web), [3101, 3102, 3103]);
  assert.deepEqual(shards.map((s) => s.db.port), [33101, 33102, 33103]);
  assert.equal(mariadbProvider.portSummary(shards[0]), 'mariadb 33101');
  assert.equal(mysqlProvider.portSummary(shards[1]), 'mysql 33102');

  assert.throws(
    () => resolveConfig('/repo', {
      app: { framework: 'custom', build: null, start: 'node app.js --port {port}' },
      database: { provider: 'mysql' },
      ports: { app: 33100, database: 33100, step: 1 },
    }),
    /overlaps/,
  );
});

test('buildDockerRunSpec binds strictly to 127.0.0.1 and keeps passwords out of CLI argv', () => {
  const cfg = resolveConfig('/repo', {
    app: { framework: 'custom', build: null, start: 'node app.js --port {port}' },
    database: {
      provider: 'mariadb',
      image: 'mariadb:11.4.14',
      database: 'app_test',
      user: 'tester',
      tmpfs: true,
      initDir: 'db/init',
      timezone: '+03:00',
      args: ['--max-connections=50'],
    },
  });
  const [shard] = layoutShards(1, 'abcd1234', cfg.ports, mariadbProvider);
  const creds = generateCredentials(shard, cfg.database);
  const spec = buildDockerRunSpec('mariadb', shard, cfg.database, creds, { root: '/repo', initDir: '/repo/db/init' });

  // Loopback-only port publish, container hardening and shardstack ownership labels
  assert.ok(spec.args.includes('--init'));
  assert.ok(spec.args.includes('no-new-privileges:true'));
  assert.ok(spec.args.includes('--cap-drop'));
  assert.ok(spec.args.includes('ALL'));
  for (const cap of CONTAINER_CAPS) assert.ok(spec.args.includes(cap));
  assert.ok(spec.args.includes(`${MANAGED_LABEL}=true`));
  assert.ok(spec.args.includes(`${OWNER_LABEL}=${ownerId()}`));
  assert.ok(spec.args.includes(`127.0.0.1:${shard.db.port}:3306`));
  assert.ok(spec.args.includes(`${PROJECT_LABEL}=${shard.projectId}`));
  assert.ok(spec.args.includes(`${PROVIDER_LABEL}=mariadb`));
  assert.ok(spec.args.includes('--tmpfs'));
  assert.ok(spec.args.includes('/repo/db/init:/docker-entrypoint-initdb.d:ro'));
  assert.ok(spec.args.includes('--character-set-server=utf8mb4'));
  assert.ok(spec.args.includes('--collation-server=utf8mb4_unicode_ci'));
  assert.ok(spec.args.includes('--default-time-zone=+03:00'));
  assert.ok(spec.args.includes('--max-connections=50'));

  // Passwords MUST NOT appear in docker argv; they pass via child-process env only.
  const joinedArgs = spec.args.join(' ');
  assert.ok(!joinedArgs.includes(creds.password), 'user password leaked into docker argv');
  assert.ok(!joinedArgs.includes(creds.rootPassword), 'root password leaked into docker argv');
  assert.equal(spec.secretEnv.MARIADB_PASSWORD, creds.password);
  assert.equal(spec.secretEnv.MARIADB_ROOT_PASSWORD, creds.rootPassword);
  assert.equal(spec.secretEnv.MARIADB_DATABASE, 'app_test');
  assert.equal(spec.secretEnv.MARIADB_USER, 'tester');

  // URL contains the shard loopback host, port and credentials.
  const parsed = new URL(creds.url);
  assert.equal(parsed.protocol, 'mysql:');
  assert.equal(parsed.hostname, '127.0.0.1');
  assert.equal(Number(parsed.port), shard.db.port);
  assert.equal(parsed.username, 'tester');
  assert.equal(parsed.password, creds.password);
  assert.equal(parsed.pathname, '/app_test');
});

test('mysql dialect uses MYSQL_* env vars and refuses foreign project ids', () => {
  const cfg = resolveConfig('/repo', {
    app: { framework: 'custom', build: null, start: 'node app.js --port {port}' },
    database: { provider: 'mysql', tmpfs: false, isolateNetwork: false },
  });
  const [shard] = layoutShards(1, 'abcd1234', cfg.ports, mysqlProvider);
  const creds = generateCredentials(shard, cfg.database);
  const spec = buildDockerRunSpec('mysql', shard, cfg.database, creds, { root: '/repo' });
  assert.ok('MYSQL_PASSWORD' in spec.secretEnv);
  assert.ok('MYSQL_ROOT_PASSWORD' in spec.secretEnv);
  assert.ok(!spec.args.includes('--tmpfs'));
  assert.ok(!spec.args.includes('--network'));

  assert.throws(
    () => buildDockerRunSpec('mysql', { projectId: 'prod_db', db: { port: 3306 } }, cfg.database, creds, { root: '/repo' }),
    /foreign project id/,
  );
});

test('readinessCommand uses TCP probe with container env credentials (no inline password)', () => {
  const mariaCmd = readinessCommand('mariadb').join(' ');
  const mysqlCmd = readinessCommand('mysql').join(' ');
  assert.match(mariaCmd, /healthcheck\.sh --connect --innodb_initialized/);
  assert.match(mariaCmd, /--protocol=tcp -h 127\.0\.0\.1/);
  assert.match(mariaCmd, /MYSQL_PWD="\$MARIADB_PASSWORD"/);
  assert.match(mysqlCmd, /--protocol=tcp -h 127\.0\.0\.1/);
  assert.match(mysqlCmd, /MYSQL_PWD="\$MYSQL_PASSWORD"/);
});

test('database config rejects unsafe user or database identifiers', () => {
  assert.throws(
    () => resolveConfig('/repo', {
      app: { framework: 'custom', build: null, start: 'node app.js --port {port}' },
      database: { provider: 'mariadb', user: 'root' },
    }),
    /must not be "root"/,
  );
  assert.throws(
    () => resolveConfig('/repo', {
      app: { framework: 'custom', build: null, start: 'node app.js --port {port}' },
      database: { provider: 'mysql', database: 'bad;drop' },
    }),
    /letters, digits and underscores/,
  );
});

test('verifyContainerBinding enforces ownership labels, hardening and strict 127.0.0.1:<port> publish', () => {
  const shard = { projectId: 'ss_abcd1234_1', db: { port: 33101 } };
  const owner = ownerId();
  const valid = {
    State: { Running: true },
    Config: { Labels: { [MANAGED_LABEL]: 'true', [OWNER_LABEL]: owner, [PROJECT_LABEL]: 'ss_abcd1234_1' } },
    HostConfig: { SecurityOpt: ['no-new-privileges:true'] },
    NetworkSettings: { Ports: { '3306/tcp': [{ HostIp: '127.0.0.1', HostPort: '33101' }] } },
  };
  verifyContainerBinding(valid, shard);

  assert.throws(() => verifyContainerBinding({
    ...valid,
    Config: { Labels: { [OWNER_LABEL]: owner, [PROJECT_LABEL]: 'ss_abcd1234_1' } },
  }, shard), /missing dev\.shardstack\.managed=true/);

  assert.throws(() => verifyContainerBinding({
    ...valid,
    Config: { Labels: { [MANAGED_LABEL]: 'true', [OWNER_LABEL]: 'uid-999999', [PROJECT_LABEL]: 'ss_abcd1234_1' } },
  }, shard), /owner mismatch/);

  assert.throws(() => verifyContainerBinding({
    ...valid,
    Config: { Labels: { [MANAGED_LABEL]: 'true', [OWNER_LABEL]: owner, [PROJECT_LABEL]: 'foreign' } },
  }, shard), /label mismatch/);

  assert.throws(() => verifyContainerBinding({
    ...valid,
    HostConfig: { SecurityOpt: [] },
  }, shard), /no-new-privileges/);

  assert.throws(() => verifyContainerBinding({
    ...valid,
    NetworkSettings: { Ports: { '3306/tcp': [{ HostIp: '0.0.0.0', HostPort: '33101' }] } },
  }, shard), /unsafe port binding/);

  assert.throws(() => verifyContainerBinding({
    ...valid,
    NetworkSettings: { Ports: { '3306/tcp': [{ HostIp: '127.0.0.1', HostPort: '3306' }] } },
  }, shard), /unsafe port binding/);

  assert.throws(() => verifyContainerBinding({
    ...valid,
    NetworkSettings: { Ports: { '3306/tcp': [{ HostIp: '127.0.0.1', HostPort: '33101' }], '33060/tcp': [{ HostIp: '0.0.0.0', HostPort: '33060' }] } },
  }, shard), /unsafe port binding/);
});

test('findStaleMysql fails safe when liveRunIds is null (unreadable registry)', () => {
  const res = findStaleMysql(null);
  assert.deepEqual(res.containers, []);
  assert.deepEqual(res.volumes, []);
  assert.deepEqual(res.networks, []);
  assert.ok(res.errors.length > 0);
});
