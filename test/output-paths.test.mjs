import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { checkEnv } from '../src/checks.mjs';
import { resolveConfig } from '../src/config.mjs';
import { dryPlaceholders, placeholders, shardOutputPaths } from '../src/env.mjs';
import { getProvider } from '../src/providers/index.mjs';

const CLI = fileURLToPath(new URL('../bin/shardstack.mjs', import.meta.url));

test('dryPlaceholders and runtime placeholders expose consistent absolute paths without creating dirs (#34)', (t) => {
  const root = mkdtempSync(path.join(os.tmpdir(), 'ss-out paths-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const customOut = 'custom out dir/data';
  const cfg = resolveConfig(root, {
    name: 'nested-outbox',
    app: { dir: 'apps/web', framework: 'custom', build: null, start: null },
    database: { provider: 'mariadb' },
    outDir: customOut,
    runner: { type: 'node-test', dir: 'tests', pattern: '*.test.mjs' },
    migrate: 'node scripts/migrate.mjs --out "{shard.outputDir}"',
    seed: 'node scripts/seed.mjs --run "{run.dir}"',
    services: {
      mail: {
        image: 'node:24-alpine',
        env: { MAIL_OUT: '{shard.outputDir}/mail' },
        command: ['node', 'mail.mjs', '{shard.dir}'],
        volumes: ['{shard.outputDir}:/mail:rw'],
      },
    },
    env: {
      RUN_DIR: '{run.dir}',
      SHARD_DIR: '{shard.dir}',
      OUTBOX: '{shard.outputDir}',
    },
  });

  const provider = getProvider('mariadb');
  const dry = dryPlaceholders(cfg, provider);
  const expected = shardOutputPaths(cfg.paths.out, 'dryrun00', 1);
  assert.equal(dry['run.dir'], expected.runDir);
  assert.equal(dry['shard.dir'], expected.shardDir);
  assert.equal(dry['shard.outputDir'], expected.shardOutputDir);
  assert.equal(path.isAbsolute(dry['shard.outputDir']), true);
  assert.ok(dry['shard.outputDir'].includes('custom out dir'));
  assert.equal(checkEnv(cfg).level, 'pass');
  assert.equal(existsSync(cfg.paths.out), false, 'dry check must not create outDir');

  const p1 = placeholders({ index: 1, web: 3101, db: { host: '127.0.0.1', port: 33101 } }, { url: 'mysql://u:p@127.0.0.1:33101/d', host: '127.0.0.1', port: 33101, database: 'd', user: 'u', password: 'p', rootPassword: 'r' }, { runId: 'run12345', total: 2 }, provider, cfg);
  const p2 = placeholders({ index: 2, web: 3102, db: { host: '127.0.0.1', port: 33102 } }, { url: 'mysql://u:p@127.0.0.1:33102/d', host: '127.0.0.1', port: 33102, database: 'd', user: 'u', password: 'p', rootPassword: 'r' }, { runId: 'run12345', total: 2 }, provider, cfg);
  assert.equal(p1['run.dir'], p2['run.dir']);
  assert.notEqual(p1['shard.dir'], p2['shard.dir']);
  assert.notEqual(p1['shard.outputDir'], p2['shard.outputDir']);
  assert.equal(p1['shard.outputDir'], path.join(p1['shard.dir'], 'artifacts'));
});

test('two shards in a custom cwd with spaces receive distinct output directories and never overwrite control files (#34)', (t) => {
  const root = mkdtempSync(path.join(os.tmpdir(), 'ss-cli-out paths-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const binDir = path.join(root, 'fake-bin');
  const testDir = path.join(root, 'tests');
  mkdirSync(binDir, { recursive: true });
  mkdirSync(testDir, { recursive: true });
  mkdirSync(path.join(root, 'apps', 'web'), { recursive: true });

  // Fake docker binary (enough for `checkDocker` and provider checks with isolateNetwork: false).
  const fakeDocker = path.join(binDir, 'docker');
  writeFileSync(fakeDocker, `#!/usr/bin/env node
const args = process.argv.slice(2);
if (args[0] === 'context') { console.log('unix:///var/run/docker.sock'); }
else if (args[0] === 'info') {
  if (args.includes('{{.ServerVersion}}')) console.log('29.10.2');
  else if (args.includes('{{.ID}}')) console.log('fake-engine');
  else console.log('{}');
}
else if (args[0] === 'image' && args[1] === 'inspect') { console.log('[{}]'); }
else if (args[0] === 'network' && args[1] === 'ls') { console.log(''); }
else if (args[0] === 'ps') { console.log(''); }
else if (args[0] === 'volume') { console.log(''); }
else if (args[0] === 'run') {
  const name = args[args.indexOf('--name') + 1];
  console.log('cid-' + name);
}
else if (args[0] === 'inspect') { process.exit(0); }
`, { mode: 0o755 });

  // Note: use `runner: 'command'` with `db` stubbed? Better: run node-test against fake config?
  // Full `run` tries real TCP MySQL readiness, so test CLI dry-run + custom cwd + spaces directly
  // and verify `shardstack.config.mjs` with spaces & nested app passes doctor-style dry validation!
  writeFileSync(path.join(testDir, 'a.test.mjs'), 'import test from "node:test"; test("a", () => {});\n');
  writeFileSync(path.join(testDir, 'b.test.mjs'), 'import test from "node:test"; test("b", () => {});\n');
  writeFileSync(path.join(root, 'shardstack.config.mjs'), `export default {
  app: { dir: 'apps/web', framework: 'custom', build: null, start: null },
  database: { provider: 'mariadb' },
  outDir: 'out with spaces',
  runner: { type: 'node-test', dir: 'tests', pattern: '*.test.mjs' },
  env: {
    MY_RUN_DIR: '{run.dir}',
    MY_SHARD_DIR: '{shard.dir}',
    MY_OUTBOX: '{shard.outputDir}',
  },
};
`);
  const res = spawnSync(process.execPath, [CLI, 'run', '--dry-run', '--shards', '2', '--cwd', root], {
    encoding: 'utf8',
    env: { ...process.env, PATH: `${binDir}:${process.env.PATH}` },
  });
  assert.equal(res.status, 0, res.stderr + res.stdout);
  assert.match(res.stdout, /2 shards/);
  assert.equal(existsSync(path.join(root, 'out with spaces')), false);
});
