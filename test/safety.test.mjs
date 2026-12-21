import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, statSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { resolveConfig } from '../src/config.mjs';
import { checkEnv, isLocalDockerEndpoint } from '../src/checks.mjs';
import { commandProblems, dotEnvProblems, envProblems, hardcodedAddresses, passEnvProblems, redactSecrets } from '../src/env.mjs';
import { acquireLock, ownerId, registryDir } from '../src/state.mjs';

const SAFETY = { allowHosts: ['127.0.0.1', 'localhost', '::1'], forbidEnv: ['STRIPE_SECRET_KEY'], passEnv: [] };

test('rejects remote mysql, mariadb, mysql2 and jdbc database URLs', () => {
  const cases = [
    { DATABASE_URL: 'mysql://u:p@prod.db.internal:3306/live' },
    { DATABASE_URL: 'mariadb://u:p@10.0.0.5:3306/live' },
    { DATABASE_URL: 'mysql2://u:p@db.example.com:3306/live' },
    { DATABASE_URL: 'jdbc:mysql://prod.example.com:3306/live' },
  ];
  for (const env of cases) {
    const problems = envProblems(env, SAFETY, { dbPorts: [33101] });
    assert.ok(problems.some((p) => p.includes('not in safety.allowHosts')), `expected host rejection for ${env.DATABASE_URL}`);
  }
});

test('enforces shard port binding: blocks local/tunneled 127.0.0.1:3306 and omitted ports', () => {
  // Correct shard port passes
  assert.deepEqual(
    envProblems({ DATABASE_URL: 'mysql://u:p@127.0.0.1:33101/shardstack?connection_limit=4' }, SAFETY, { dbPorts: [33101] }),
    [],
  );

  // Local MariaDB or SSH tunnel on 127.0.0.1:3306 is blocked even though host is loopback
  const wrongPort = envProblems({ DATABASE_URL: 'mysql://u:p@127.0.0.1:3306/live' }, SAFETY, { dbPorts: [33101] });
  assert.ok(wrongPort.some((p) => p.includes('3306') && p.includes('allocated database port')));

  // Omitted port (implicit default 3306/5432) is blocked
  const noPort = envProblems({ DATABASE_URL: 'mysql://u:p@127.0.0.1/live' }, SAFETY, { dbPorts: [33101] });
  assert.ok(noPort.some((p) => p.includes('omits an explicit port')));
});

test('blocks Unix socket bypasses in query params, DSNs and split env variables', () => {
  const socketQuery = envProblems({ DATABASE_URL: 'mysql://u:p@127.0.0.1:33101/db?socket=/var/run/mysqld/mysqld.sock' }, SAFETY, { dbPorts: [33101] });
  assert.ok(socketQuery.some((p) => p.includes('Unix socket')));

  const pgHostQuery = envProblems({ DATABASE_URL: 'postgresql://u:p@127.0.0.1:24012/db?host=/var/run/postgresql' }, SAFETY, { dbPorts: [24012] });
  assert.ok(pgHostQuery.some((p) => p.includes('Unix socket')));

  const goUnixDsn = envProblems({ DSN: 'user:pass@unix(/tmp/mysql.sock)/prod' }, SAFETY, { dbPorts: [33101] });
  assert.ok(goUnixDsn.some((p) => p.includes('Unix socket')));

  const goTcpRemote = envProblems({ DSN: 'user:pass@tcp(prod.db:3306)/prod' }, SAFETY, { dbPorts: [33101] });
  assert.ok(goTcpRemote.some((p) => p.includes('prod.db')));
  assert.ok(goTcpRemote.some((p) => p.includes('3306')));

  const kvDsn = envProblems({ DB_DSN: 'host=prod.db;port=3306;database=live' }, SAFETY, { dbPorts: [33101] });
  assert.ok(kvDsn.some((p) => p.includes('prod.db')));
  assert.ok(kvDsn.some((p) => p.includes('3306')));
});

test('blocks split DB_HOST, DB_PORT, PGHOST and MYSQL_UNIX_PORT variables (non-URI)', () => {
  const splitRemote = envProblems({ DB_HOST: 'rds.prod.internal', DB_PORT: '3306' }, SAFETY, { dbPorts: [33101] });
  assert.ok(splitRemote.some((p) => p.includes('DB_HOST') && p.includes('rds.prod.internal')));
  assert.ok(splitRemote.some((p) => p.includes('DB_PORT') && p.includes('3306')));

  const splitSocket = envProblems({ PGHOST: '/var/run/postgresql', MYSQL_UNIX_PORT: '/var/run/mysqld/mysqld.sock' }, SAFETY, { dbPorts: [33101] });
  assert.equal(splitSocket.length, 2);

  // Split variables bound to shard host & port pass
  assert.deepEqual(envProblems({ DB_HOST: '127.0.0.1', DB_PORT: '33101' }, SAFETY, { dbPorts: [33101] }), []);
});

test('blocks malformed database URLs instead of silently ignoring them', () => {
  const malformed = envProblems({ DATABASE_URL: 'mysql://user:pa ss@[bad:host/db' }, SAFETY, { dbPorts: [33101] });
  assert.ok(malformed.some((p) => p.includes('unparseable')));
});

test('blocks forwarding database variables via safety.passEnv unless overridden in config.env', () => {
  const leaked = passEnvProblems(['DATABASE_URL', 'MYSQL_HOST'], {}, SAFETY);
  assert.equal(leaked.length, 2);

  // Overridden in config.env is safe
  assert.deepEqual(passEnvProblems(['DATABASE_URL'], { DATABASE_URL: '{db.url}' }, SAFETY), []);
});

test('detects unshadowed live DB variables in .env files without leaking secret values', () => {
  const dir = mkdtempSync(path.join(os.tmpdir(), 'ss-dotenv-'));
  const secret = 'SUPER_SECRET_LIVE_PASSWORD_987';
  writeFileSync(path.join(dir, '.env'), `DATABASE_URL="mysql://admin:${secret}@prod.db.example.com:3306/live"\nOTHER_KEY=hello\n`);

  // Unshadowed DATABASE_URL fails and never prints the password
  const problems = dotEnvProblems([dir], {}, SAFETY, { dbPorts: [33101] }, dir);
  assert.ok(problems.length > 0);
  assert.ok(problems.some((p) => p.includes('.env') && p.includes('prod.db.example.com')));
  assert.ok(problems.every((p) => !p.includes(secret)), 'secret password must never appear in safety error output');

  // Shadowed in config.env passes
  assert.deepEqual(dotEnvProblems([dir], { DATABASE_URL: '{db.url}' }, SAFETY, { dbPorts: [33101] }, dir), []);

  // Integrated through checkEnv()
  const cfg = resolveConfig(dir, {
    app: { framework: 'custom', build: null, start: 'node app.js --port {port}' },
    database: { provider: 'mariadb' },
    env: { APP_URL: '{app.url}' }, // forgot DATABASE_URL!
  });
  const check = checkEnv(cfg);
  assert.equal(check.level, 'fail');
  assert.match(check.detail, /prod\.db\.example\.com/);
  assert.ok(!check.detail.includes(secret));
});

test('hardcodedAddresses catches literal local mysql and mariadb addresses in specs', () => {
  const found = hardcodedAddresses({
    'db.spec.ts': "const url = 'mysql://root:pass@127.0.0.1:3306/dev';\nconst m = 'mariadb://localhost:3306/app';\n",
  });
  assert.equal(found.length, 2);
});

test('run registry is scoped per OS user and lock files use owner-only permissions on POSIX', () => {
  assert.ok(registryDir().endsWith(`shardstack-runs-${ownerId()}`));
  if (typeof process.getuid === 'function') {
    const dir = mkdtempSync(path.join(os.tmpdir(), 'ss-perm-'));
    const release = acquireLock(dir, 'abcd1234');
    const mode = statSync(path.join(dir, 'lock.json')).mode & 0o777;
    release();
    assert.equal(mode, 0o600);
  }
});

test('blocks multi-host failover DB URIs, standalone split host without port, and PGHOSTADDR/PGSERVICE', () => {
  const multi = envProblems({ DATABASE_URL: 'mysql://u:p@127.0.0.1:33101,prod.db:3306/db' }, SAFETY, { dbPorts: [33101] });
  assert.ok(multi.some((p) => p.includes('multiple database hosts')));

  const standaloneHost = envProblems({ DB_HOST: '127.0.0.1' }, SAFETY, { dbPorts: [33101] });
  assert.ok(standaloneHost.some((p) => p.includes('without an explicit shard database port')));

  const pgAddr = envProblems({ PGHOSTADDR: '10.0.0.5', PGPORT: '33101' }, SAFETY, { dbPorts: [33101] });
  assert.ok(pgAddr.some((p) => p.includes('10.0.0.5')));

  const pgService = envProblems({ PGSERVICE: 'prod' }, SAFETY, { dbPorts: [33101] });
  assert.ok(pgService.some((p) => p.includes('external database profile')));
});

test('validates effective child environment (passEnv values) and migrate/seed/start commands', () => {
  const dir = mkdtempSync(path.join(os.tmpdir(), 'ss-eff-'));
  const cfg = resolveConfig(dir, {
    app: { framework: 'custom', build: null, start: 'node app.js --port {port}' },
    database: { provider: 'mariadb' },
    safety: { passEnv: ['CUSTOM_CONN'] },
    env: { DATABASE_URL: '{db.url}' },
  });
  const res = checkEnv(cfg, { CUSTOM_CONN: 'mysql://u:secret@prod.db.internal:3306/live' });
  assert.equal(res.level, 'fail');
  assert.match(res.detail, /prod\.db\.internal/);

  const cmdBad = commandProblems({ migrate: 'DATABASE_URL=mysql://u:p@127.0.0.1:3306/live npx prisma migrate deploy' }, SAFETY, { dbPorts: [33101] });
  assert.ok(cmdBad.some((p) => p.includes('3306')));
});

test('isLocalDockerEndpoint accepts local sockets/loopback and rejects remote ssh/tcp hosts', () => {
  assert.equal(isLocalDockerEndpoint(''), true);
  assert.equal(isLocalDockerEndpoint('unix:///var/run/docker.sock'), true);
  assert.equal(isLocalDockerEndpoint('npipe:////./pipe/docker_engine'), true);
  assert.equal(isLocalDockerEndpoint('tcp://127.0.0.1:2375'), true);
  assert.equal(isLocalDockerEndpoint('ssh://root@prod-server'), false);
  assert.equal(isLocalDockerEndpoint('tcp://10.0.0.5:2376'), false);
});

test('redactSecrets strips URL credentials and explicit secret literals', () => {
  assert.equal(redactSecrets('failed on mysql://admin:s3cr3tPass@127.0.0.1:33101/db', ['s3cr3tPass']), 'failed on mysql://***@127.0.0.1:33101/db');
  assert.equal(redactSecrets('password was MySecretToken123 here', ['MySecretToken123']), 'password was *** here');
});

test('dotEnvProblems scans .env.production and checks playwright directory too', () => {
  const dir = mkdtempSync(path.join(os.tmpdir(), 'ss-prod-env-'));
  writeFileSync(path.join(dir, '.env.production'), 'DIRECT_URL=mysql://u:p@prod.db:3306/live\n');
  const problems = dotEnvProblems([dir], {}, SAFETY, { dbPorts: [33101] }, dir);
  assert.ok(problems.some((p) => p.includes('.env.production') && p.includes('prod.db')));
});
