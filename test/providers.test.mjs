import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, realpathSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { ConfigError, loadConfig, resolveConfig } from '../src/config.mjs';
import { checkEnv, checkFiles } from '../src/checks.mjs';
import { deduplicateStale, getProvider, PROVIDER_NAMES, removeAllStale } from '../src/providers/index.mjs';
import { ENV, resolvePlaywrightPackage, shardConfig } from '../src/playwright.mjs';
import { configSource, detect, guessEnv, placeholderFor } from '../src/commands/init.mjs';

test('registry exposes supabase, mariadb and mysql providers', () => {
  assert.deepEqual(PROVIDER_NAMES, ['supabase', 'mariadb', 'mysql']);
  assert.ok(getProvider('supabase'));
  assert.ok(getProvider('mariadb'));
  assert.ok(getProvider('mysql'));
  assert.equal(getProvider('unknown'), null);
});

test('unified database config resolves mariadb and mysql with sensible defaults', () => {
  const maria = resolveConfig('/repo', {
    app: { dir: 'server', framework: 'custom', build: null, start: 'node dist/server.js --port {port}' },
    database: { provider: 'mariadb' },
    migrate: 'npx prisma migrate deploy',
    seed: 'node seed.mjs',
    playwright: { config: 'tests/playwright.config.ts' },
    env: { DATABASE_URL: '{db.url}' },
  });
  assert.equal(maria.database.provider, 'mariadb');
  assert.equal(maria.database.image, 'mariadb:11.4');
  assert.equal(maria.database.tmpfs, true);
  assert.equal(maria.ports.database, 33100);
  assert.equal(maria.ports.step, 1);
  assert.equal(maria.app.build, null);
  assert.equal(maria.migrate, 'npx prisma migrate deploy');
  assert.equal(maria.shards.perShard.ramGiB, 0.75);

  const mysql = resolveConfig('/repo', {
    app: { framework: 'custom', build: null, start: 'node server.js --port {port}' },
    database: { provider: 'mysql', image: 'mysql:8.4', initDir: 'db/init' },
  });
  assert.equal(mysql.database.provider, 'mysql');
  assert.equal(mysql.database.image, 'mysql:8.4');
  assert.equal(mysql.paths.initDir, '/repo/db/init');
});

test('legacy supabase config and database: { provider: "supabase" } normalize identically', () => {
  const legacy = resolveConfig('/repo', { supabase: { dir: 'sb' }, ports: { supabase: 25000 } });
  const unified = resolveConfig('/repo', { database: { provider: 'supabase', dir: 'sb' }, ports: { database: 25000 } });
  assert.equal(legacy.database.provider, 'supabase');
  assert.equal(legacy.database.dir, 'sb');
  assert.equal(legacy.ports.database, 25000);
  assert.equal(legacy.ports.supabase, 25000);
  assert.equal(unified.paths.supabase, legacy.paths.supabase);
  assert.equal(unified.ports.database, legacy.ports.database);
});

test('conflicting database/supabase or ports configs are rejected', () => {
  assert.throws(
    () => resolveConfig('/repo', { database: { provider: 'mariadb' }, supabase: { dir: 'supabase' } }),
    /either database or supabase/,
  );
  assert.throws(
    () => resolveConfig('/repo', { ports: { database: 33100, supabase: 24000 } }),
    /either ports\.database or ports\.supabase/,
  );
  assert.throws(
    () => resolveConfig('/repo', { database: { provider: 'oracle' } }),
    /not supported/,
  );
});

test('app.build: null is allowed only for custom framework and forbids {buildDir} in start', () => {
  assert.throws(
    () => resolveConfig('/repo', { app: { framework: 'next', build: null } }),
    /only be null when app\.framework is "custom"/,
  );
  assert.throws(
    () => resolveConfig('/repo', { app: { framework: 'custom', build: null, start: 'node {buildDir}/app.js --port {port}' } }),
    /cannot use \{buildDir\}/,
  );
  const ok = resolveConfig('/repo', { app: { framework: 'custom', build: null, start: 'node app.js --port {port}' } });
  assert.equal(ok.app.build, null);
});

test('checkEnv validates placeholders in migrate, seed, build and start commands', () => {
  const badMigrate = resolveConfig('/repo', {
    app: { framework: 'custom', build: null, start: 'node app.js --port {port}' },
    database: { provider: 'mariadb' },
    migrate: 'prisma --url {db.bogus}',
    env: { DATABASE_URL: '{db.url}' },
  });
  const res = checkEnv(badMigrate);
  assert.equal(res.level, 'fail');
  assert.match(res.detail, /unknown placeholder \{db\.bogus\}/);

  const good = resolveConfig('/repo', {
    app: { framework: 'custom', build: null, start: 'node app.js --port {port}' },
    database: { provider: 'mariadb' },
    migrate: 'echo {db.url}',
    seed: 'echo {db.name}',
    env: { DATABASE_URL: '{db.url}?connection_limit=4', APP_URL: '{app.url}' },
  });
  assert.equal(checkEnv(good).level, 'pass');
});

test('monorepo Playwright resolution finds @playwright/test next to playwright.config', () => {
  const root = mkdtempSync(path.join(os.tmpdir(), 'ss-mono-'));
  mkdirSync(path.join(root, 'server'), { recursive: true });
  writeFileSync(path.join(root, 'server', 'package.json'), '{"name":"server"}\n');
  mkdirSync(path.join(root, 'tests', 'node_modules', '@playwright', 'test'), { recursive: true });
  writeFileSync(path.join(root, 'tests', 'package.json'), '{"name":"tests"}\n');
  writeFileSync(path.join(root, 'tests', 'node_modules', '@playwright', 'test', 'package.json'), '{"name":"@playwright/test","version":"1.58.0"}\n');
  writeFileSync(path.join(root, 'tests', 'playwright.config.ts'), 'export default {};\n');
  writeFileSync(path.join(root, 'tests', 'playwright.shard.config.ts'), 'import { shardConfig } from "shardstack/playwright"; export default shardConfig({});\n');

  const resolved = resolvePlaywrightPackage([path.join(root, 'tests'), path.join(root, 'server'), root]);
  assert.equal(realpathSync(resolved), realpathSync(path.join(root, 'tests', 'node_modules', '@playwright', 'test', 'package.json')));

  const cfg = resolveConfig(root, {
    app: { dir: 'server', framework: 'custom', build: null, start: 'node index.js --port {port}' },
    database: { provider: 'mariadb' },
    playwright: { config: 'tests/playwright.config.ts' },
  });
  const checks = checkFiles(cfg);
  const pwCheck = checks.find((c) => c.name === 'Playwright');
  assert.equal(pwCheck.level, 'pass');
  assert.equal(pwCheck.detail, '1.58.0');
});

test('init detects Prisma mysql / compose mariadb and maps MySQL env variables', () => {
  const root = mkdtempSync(path.join(os.tmpdir(), 'ss-init-maria-'));
  mkdirSync(path.join(root, 'prisma'), { recursive: true });
  writeFileSync(path.join(root, 'prisma', 'schema.prisma'), 'datasource db {\n  provider = "mysql"\n}\n');
  writeFileSync(path.join(root, 'playwright.config.ts'), 'export default {};\n');
  writeFileSync(path.join(root, '.env.example'), 'DATABASE_URL=\nDB_HOST=\nDB_PORT=\nAPP_URL=\n');

  const found = detect(root);
  assert.equal(found.provider, 'mariadb');
  assert.equal(placeholderFor('DATABASE_URL', 'mariadb'), '{db.url}');
  assert.equal(placeholderFor('MYSQL_HOST', 'mysql'), '{db.host}');
  assert.equal(placeholderFor('MARIADB_PORT', 'mariadb'), '{db.port}');
  assert.deepEqual(guessEnv(root, 'mariadb'), {
    APP_URL: '{app.url}',
    DATABASE_URL: '{db.url}',
    DB_HOST: '{db.host}',
    DB_PORT: '{db.port}',
  });

  const src = configSource({
    root, appDir: root, supabaseDir: null, pwConfig: found.pwConfig,
    framework: 'custom', env: guessEnv(root, 'mariadb'), provider: 'mariadb', prismaSchema: found.prismaSchema,
  });
  assert.match(src, /database: \{ provider: 'mariadb' \}/);
  assert.match(src, /prisma migrate deploy/);
  assert.match(src, /DATABASE_URL: '\{db\.url\}'/);
});

test('loadConfig parses shardstack.config.json explicitly', async () => {
  const root = mkdtempSync(path.join(os.tmpdir(), 'ss-json-cfg-'));
  writeFileSync(path.join(root, 'shardstack.config.json'), JSON.stringify({
    app: { framework: 'custom', build: null, start: 'node app.js --port {port}' },
    database: { provider: 'mariadb' },
    env: { DATABASE_URL: '{db.url}' },
  }));
  const cfg = await loadConfig(root);
  assert.equal(cfg.database.provider, 'mariadb');
  assert.equal(cfg.app.build, null);
});

test('shardConfig overrides project-level use.baseURL including support projects', () => {
  const prev = { ...process.env };
  try {
    process.env[ENV.files] = JSON.stringify({ api: ['a.spec.ts'] });
    process.env[ENV.appUrl] = 'http://127.0.0.1:3102';
    process.env[ENV.outputDir] = '/tmp/out';
    process.env[ENV.reportJson] = '/tmp/r.json';
    process.env[ENV.blobDir] = '/tmp/blob';
    process.env[ENV.runId] = 'abcd1234';
    process.env[ENV.index] = '2';
    process.env[ENV.total] = '2';
    delete process.env[ENV.mode];
    const cfg = shardConfig({
      projects: [
        { name: 'setup', use: { baseURL: 'http://localhost:3000', storageState: 'a.json' } },
        { name: 'api', dependencies: ['setup'], use: { baseURL: 'http://localhost:3000' } },
      ],
    });
    assert.equal(cfg.projects[0].use.baseURL, 'http://127.0.0.1:3102');
    assert.equal(cfg.projects[0].use.storageState, 'a.json');
    assert.equal(cfg.projects[1].use.baseURL, 'http://127.0.0.1:3102');
  } finally {
    for (const k of Object.values(ENV)) {
      if (prev[k] === undefined) delete process.env[k];
      else process.env[k] = prev[k];
    }
  }
});

test('deduplicateStale and removeAllStale never remove overlapping resources twice (#2)', () => {
  const calls = [];
  const p1 = {
    name: 'supabase',
    removeStale(s) {
      calls.push({ provider: 'supabase', ...s });
      return { containers: s.containers.length, volumes: s.volumes.length, networks: s.networks.length, errors: [] };
    },
  };
  const p2 = {
    name: 'mariadb',
    removeStale(s) {
      calls.push({ provider: 'mariadb', ...s });
      return { containers: s.containers.length, volumes: s.volumes.length, networks: s.networks.length, errors: [] };
    },
  };
  const found = deduplicateStale([
    { provider: p1, stale: { containers: ['c1'], volumes: ['v1'], networks: ['ss_abcd1234_1_net'], errors: [] } },
    { provider: p2, stale: { containers: ['c1', 'c2'], volumes: ['v1'], networks: ['ss_abcd1234_1_net', 'ss_abcd1234_1_int'], errors: ['warn-1'] } },
  ]);
  assert.deepEqual(found.containers, ['c1', 'c2']);
  assert.deepEqual(found.volumes, ['v1']);
  assert.deepEqual(found.networks, ['ss_abcd1234_1_net', 'ss_abcd1234_1_int']);
  assert.deepEqual(found.errors, ['warn-1']);

  const removed = removeAllStale(found);
  assert.equal(removed.containers, 2);
  assert.equal(removed.volumes, 1);
  assert.equal(removed.networks, 2);
  assert.deepEqual(removed.errors, ['warn-1']);
  // 3-phase ordering across all providers: all containers -> all volumes -> all networks
  const kinds = calls.map((c) => `${c.provider}:${c.containers.length ? 'c' : c.volumes.length ? 'v' : 'n'}`);
  assert.deepEqual(kinds, ['supabase:c', 'mariadb:c', 'supabase:v', 'supabase:n', 'mariadb:n']);
});

test('providers expose {db.container} and {db.network} placeholders in dry-run and live contexts (#4)', () => {
  const mariaConfig = resolveConfig('/repo', {
    app: { dir: '.', framework: 'custom', build: null, start: 'docker run --network {db.network} -p 127.0.0.1:{port}:3000 app' },
    database: { provider: 'mariadb' },
    env: {
      DB_CONTAINER: '{db.container}',
      DB_NETWORK: '{db.network}',
      DATABASE_URL: 'mysql://{db.user}:{db.password}@{db.container}:3306/{db.name}',
    },
  });
  assert.equal(checkEnv(mariaConfig).level, 'pass');

  const noNetConfig = resolveConfig('/repo', {
    app: { dir: '.', framework: 'custom', build: null, start: 'node server.mjs --port {port}' },
    database: { provider: 'mysql', isolateNetwork: false },
    env: { DB_CONTAINER: '{db.container}', DB_NETWORK: '{db.network}' },
  });
  const mysqlProvider = getProvider('mysql');
  const dryMysql = mysqlProvider.placeholders(
    { index: 1, projectId: 'ss_abcd1234_1', db: { host: '127.0.0.1', port: 33101 } },
    mysqlProvider.dryCredentials({ index: 1, projectId: 'ss_abcd1234_1', db: { host: '127.0.0.1', port: 33101 } }, noNetConfig),
    noNetConfig,
  );
  assert.equal(dryMysql['db.container'], 'ss_abcd1234_1_db');
  assert.equal(dryMysql['db.network'], '');

  const sbConfig = resolveConfig('/repo', {
    database: { provider: 'supabase' },
    env: {
      DB_CONTAINER: '{db.container}',
      DB_NETWORK: '{db.network}',
      DATABASE_URL: 'postgresql://postgres:postgres@{db.container}:5432/postgres',
    },
  });
  assert.equal(checkEnv(sbConfig).level, 'pass');

  // Foreign shard container or loopback default port 3306 must still be rejected.
  const foreignContainer = resolveConfig('/repo', {
    app: { dir: '.', framework: 'custom', build: null, start: 'node server.mjs --port {port}' },
    database: { provider: 'mariadb' },
    env: { DATABASE_URL: 'mysql://u:p@ss_other999_1_db:3306/app' },
  });
  assert.equal(checkEnv(foreignContainer).level, 'fail');

  const hostDefaultPort = resolveConfig('/repo', {
    app: { dir: '.', framework: 'custom', build: null, start: 'node server.mjs --port {port}' },
    database: { provider: 'mariadb' },
    env: { DB_HOST: '127.0.0.1', DB_PORT: '3306' },
  });
  assert.equal(checkEnv(hostDefaultPort).level, 'fail');

  const splitContainerValid = resolveConfig('/repo', {
    app: { dir: '.', framework: 'custom', build: null, start: 'node server.mjs --port {port}' },
    database: { provider: 'mariadb' },
    env: { DB_HOST: '{db.container}', DB_PORT: '3306' },
  });
  assert.equal(checkEnv(splitContainerValid).level, 'pass');

  // H1: query hostaddr=127.0.0.1 override on container URL must be rejected
  const queryOverrideBypass = resolveConfig('/repo', {
    database: { provider: 'supabase' },
    env: { DATABASE_URL: 'postgresql://postgres:postgres@{db.container}:5432/postgres?hostaddr=127.0.0.1' },
  });
  assert.equal(checkEnv(queryOverrideBypass).level, 'fail');

  // H2: DB_HOST={db.container} must NOT authorize unrelated family MYSQL_TCP_PORT=3306
  const crossFamilyBypass = resolveConfig('/repo', {
    app: { dir: '.', framework: 'custom', build: null, start: 'node server.mjs --port {port}' },
    database: { provider: 'mariadb' },
    env: { DB_HOST: '{db.container}', DB_PORT: '3306', MYSQL_TCP_PORT: '3306' },
  });
  assert.equal(checkEnv(crossFamilyBypass).level, 'fail');

  // L1: key=value DSN targeting shard container + container port is accepted
  const kvContainer = resolveConfig('/repo', {
    app: { dir: '.', framework: 'custom', build: null, start: 'node server.mjs --port {port}' },
    database: { provider: 'mariadb' },
    env: { DSN: 'host={db.container};port=3306;database={db.name}' },
  });
  assert.equal(checkEnv(kvContainer).level, 'pass');
});
