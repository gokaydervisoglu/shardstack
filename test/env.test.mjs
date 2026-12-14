import { test } from 'node:test';
import assert from 'node:assert/strict';
import { baseEnv, dryPlaceholders, envProblems, fill, fillEnv, hardcodedAddresses, passThrough } from '../src/env.mjs';

test('only allow-listed parent variables pass', () => {
  const env = passThrough({ PATH: '/bin', HOME: '/h', AWS_SECRET_ACCESS_KEY: 'x', MY_VAR: 'y' }, ['MY_VAR']);
  assert.deepEqual(env, { PATH: '/bin', HOME: '/h', MY_VAR: 'y' });
});

test('baseEnv puts local node_modules/.bin first on PATH', () => {
  const env = baseEnv({ PATH: '/usr/bin' }, { root: '/r', appDir: '/r/web', passEnv: [] });
  assert.ok(env.PATH.startsWith('/r/web/node_modules/.bin'));
  assert.ok(env.PATH.endsWith('/usr/bin'));
});

test('placeholders are filled and unknown ones are an error', () => {
  const values = dryPlaceholders({ app: 3100, supabase: 24000, step: 10 });
  assert.deepEqual(fillEnv({ A: '{supabase.url}/rest', B: '{app.url}' }, values), { A: 'http://127.0.0.1:24011/rest', B: 'http://127.0.0.1:3101' });
  assert.throws(() => fill('{supabase.uri}', values), /unknown placeholder/);
});

test('env safety rejects remote hosts and forbidden variables', () => {
  const safety = { allowHosts: ['127.0.0.1', 'localhost', '::1'], forbidEnv: ['STRIPE_SECRET_KEY'] };
  assert.deepEqual(envProblems({ A: 'http://127.0.0.1:1', B: 'postgresql://u:p@[::1]:5432/db' }, safety), []);
  const problems = envProblems({ A: 'https://abc.supabase.co', STRIPE_SECRET_KEY: 'sk' }, safety);
  assert.equal(problems.length, 2);
});

test('fixed local addresses in specs are found, comments are not', () => {
  const found = hardcodedAddresses({ 'a.spec.ts': "// http://localhost:3000\nawait page.goto('http://localhost:3000/login');\n" });
  assert.deepEqual(found, [{ file: 'a.spec.ts', line: 2, literal: 'http://localhost:3000/login' }]);
});
