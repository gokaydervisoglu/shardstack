import { test } from 'node:test';
import assert from 'node:assert/strict';
import { ENV, fileMatcher, shardConfig, supportProjects } from '../src/playwright.mjs';

const base = { testDir: './e2e', use: { trace: 'on' }, projects: [{ name: 'setup', testMatch: /setup/ }, { name: 'chromium', dependencies: ['setup'] }, { name: 'firefox' }], webServer: { command: 'npm run dev' } };

const withEnv = (values, fn) => {
  const old = { ...process.env };
  Object.assign(process.env, values);
  try { return fn(); } finally { for (const k of Object.keys(values)) if (!(k in old)) delete process.env[k]; }
};

test('fileMatcher matches the file on any separator and nothing else', () => {
  const re = fileMatcher('auth/login.spec.ts');
  assert.ok(re.test('/repo/e2e/auth/login.spec.ts'));
  assert.ok(re.test('C:\\repo\\e2e\\auth\\login.spec.ts'));
  assert.ok(!re.test('/repo/e2e/auth/xlogin.spec.ts'));
  assert.ok(!re.test('/repo/e2e/auth/login.spec.tsx'));
});

test('support projects are dependencies and teardowns', () => {
  assert.deepEqual([...supportProjects([{ name: 'a', dependencies: ['s'], teardown: 't' }])].sort(), ['s', 't']);
});

test('shardConfig narrows projects to the shard files and drops webServer', () => {
  const config = withEnv({
    [ENV.files]: JSON.stringify({ chromium: ['a.spec.ts'] }), [ENV.appUrl]: 'http://127.0.0.1:3101', [ENV.outputDir]: '/o', [ENV.reportJson]: '/o/r.json',
    [ENV.blobDir]: '/b', [ENV.runId]: 'abcd1234', [ENV.index]: '1', [ENV.total]: '2',
  }, () => shardConfig(base));
  assert.equal(config.use.baseURL, 'http://127.0.0.1:3101');
  assert.equal(config.use.trace, 'on');
  assert.equal(config.webServer, undefined);
  assert.equal(config.projects[0].testMatch.source, /setup/.source);
  assert.equal(config.projects[1].testMatch.length, 1);
  assert.deepEqual(config.projects[2].testMatch, []);
  assert.deepEqual(config.metadata.shardstack, { runId: 'abcd1234', shard: 1, total: 2 });
});

test('list mode reports the support projects', () => {
  const config = withEnv({ [ENV.mode]: 'list' }, () => shardConfig(base));
  assert.deepEqual(config.metadata.shardstack, { mode: 'list', support: ['setup'], supportByProject: { chromium: ['setup'] } });
  assert.equal(config.projects, base.projects);
});

test('outside a run the shard config refuses to load', () => {
  assert.throws(() => shardConfig(base), /only meant to be run by "shardstack run"/);
});
