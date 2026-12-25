import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { configSource, detect, guessEnv, placeholderFor, shardConfigSource, wrapNextConfig } from '../src/commands/init.mjs';

test('next.config exports are wrapped conditionally for ESM, TS and CommonJS (#35)', () => {
  const esm = wrapNextConfig("import x from 'y';\n\nconst nextConfig = { a: 1 };\n\nexport default nextConfig;\n", 'next.config.mjs');
  assert.match(esm, /import x from 'y';/);
  assert.match(esm, /const __shardstackConfig = nextConfig;/);
  assert.match(esm, /process\.env\.SHARDSTACK_BUILD_DIR/);
  assert.match(esm, /await import\('shardstack\/next'\)/);
  assert.doesNotMatch(esm, /^import .*shardstack\/next/m);
  const ts = wrapNextConfig('const nextConfig = { a: 1 };\nexport default nextConfig;\n', 'next.config.ts');
  assert.match(ts, /const pkg = 'shardstack\/next';\n      const \{ withShardBuild \} = await import\(pkg\);/);
  const cjs = wrapNextConfig('const c = {};\nmodule.exports = c;\n', 'next.config.js');
  assert.match(cjs, /process\.env\.SHARDSTACK_BUILD_DIR\n  \? require\('shardstack\/next'\)\.withShardBuild\(__shardstackConfig\)\n  : __shardstackConfig;/);
  assert.equal(wrapNextConfig(esm, 'next.config.mjs'), esm);
  assert.equal(wrapNextConfig('const c = 1;', 'next.config.mjs'), null);
});

test('env names map to the right placeholders', () => {
  assert.equal(placeholderFor('NEXT_PUBLIC_SUPABASE_URL'), '{supabase.url}');
  assert.equal(placeholderFor('NEXT_PUBLIC_SUPABASE_ANON_KEY'), '{supabase.anonKey}');
  assert.equal(placeholderFor('NEXT_PUBLIC_SUPABASE_PUBLISHABLE_KEY'), '{supabase.publishableKey}');
  assert.equal(placeholderFor('NEXT_PUBLIC_SUPABASE_PUB_KEY'), '{supabase.publishableKey}');
  assert.equal(placeholderFor('SUPABASE_SERVICE_ROLE_KEY'), '{supabase.serviceRoleKey}');
  assert.equal(placeholderFor('NEXT_PUBLIC_SITE_URL'), '{app.url}');
  assert.equal(placeholderFor('DATABASE_URL'), '{supabase.dbUrl}');
  assert.equal(placeholderFor('STRIPE_KEY'), null);
});

test('detect finds app, Supabase and Playwright in a monorepo layout', () => {
  const root = mkdtempSync(path.join(os.tmpdir(), 'ss-init-'));
  mkdirSync(path.join(root, 'supabase'));
  writeFileSync(path.join(root, 'supabase', 'config.toml'), '');
  mkdirSync(path.join(root, 'web'));
  writeFileSync(path.join(root, 'web', 'next.config.mjs'), 'export default {};');
  writeFileSync(path.join(root, 'web', 'playwright.config.ts'), 'export default {};');
  writeFileSync(path.join(root, 'web', '.env.example'), 'NEXT_PUBLIC_SUPABASE_URL=\nOTHER=1\n');
  const found = detect(root);
  assert.equal(found.appDir, path.join(root, 'web'));
  assert.equal(found.supabaseDir, path.join(root, 'supabase'));
  assert.deepEqual(guessEnv(found.appDir), { NEXT_PUBLIC_SUPABASE_URL: '{supabase.url}' });
  const source = configSource({ root, appDir: found.appDir, supabaseDir: found.supabaseDir, pwConfig: found.pwConfig, framework: 'next', env: guessEnv(found.appDir) });
  assert.match(source, /app: \{ dir: 'web' \}/);
  assert.match(source, /NEXT_PUBLIC_SUPABASE_URL: '\{supabase.url\}'/);
  assert.match(shardConfigSource(found.pwConfig), /import base from '.\/playwright.config';/);
  assert.match(shardConfigSource('/x/playwright.config.mjs'), /import base from '.\/playwright.config.mjs';/);
});
