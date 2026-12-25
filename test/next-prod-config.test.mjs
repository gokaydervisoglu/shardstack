import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { createRequire } from 'node:module';
import { createBuildDir, removeBuilds } from '../src/build.mjs';
import { checkFiles, inspectNextConfig } from '../src/checks.mjs';
import { wrapNextConfig } from '../src/commands/init.mjs';
import { resolveConfig } from '../src/config.mjs';
import { BUILD_DIR_ENV } from '../src/next.mjs';

const require = createRequire(import.meta.url);
const NEXT_ENTRY_URL = pathToFileURL(path.resolve('src/next.mjs')).href;
const NEXT_ENTRY_PATH = path.resolve('src/next.mjs');

test('isolated production load succeeds with ZERO shardstack installed (ESM & CJS, object & function exports) (#35)', async (t) => {
  const dir = mkdtempSync(path.join(os.tmpdir(), 'ss-next-prod-'));
  t.after(() => {
    delete process.env[BUILD_DIR_ENV];
    rmSync(dir, { recursive: true, force: true });
  });
  delete process.env[BUILD_DIR_ENV];

  // ESM object config wrapped with wrapNextConfig (no node_modules anywhere under /tmp).
  const esmObj = wrapNextConfig('const nextConfig = { reactStrictMode: true };\nexport default nextConfig;\n', 'next.config.mjs');
  writeFileSync(path.join(dir, 'next.config.mjs'), esmObj);
  const loadedEsmObj = (await import(pathToFileURL(path.join(dir, 'next.config.mjs')).href)).default;
  assert.deepEqual(loadedEsmObj, { reactStrictMode: true });

  // ESM function config.
  const esmFn = wrapNextConfig('export default (phase) => ({ reactStrictMode: true, env: { PHASE: phase } });\n', 'next.config.mjs');
  writeFileSync(path.join(dir, 'next.fn.mjs'), esmFn);
  const loadedEsmFn = (await import(pathToFileURL(path.join(dir, 'next.fn.mjs')).href)).default;
  assert.deepEqual(loadedEsmFn('phase-prod'), { reactStrictMode: true, env: { PHASE: 'phase-prod' } });

  // CJS config.
  const cjsObj = wrapNextConfig('const nextConfig = { poweredByHeader: false };\nmodule.exports = nextConfig;\n', 'next.config.cjs');
  writeFileSync(path.join(dir, 'next.config.cjs'), cjsObj);
  const loadedCjs = require(path.join(dir, 'next.config.cjs'));
  assert.deepEqual(loadedCjs, { poweredByHeader: false });

  // TypeScript object & function configs (loaded via Node native type stripping with zero shardstack installed).
  const tsObj = wrapNextConfig('const nextConfig: { reactStrictMode: boolean } = { reactStrictMode: true };\nexport default nextConfig;\n', 'next.config.ts');
  writeFileSync(path.join(dir, 'next.config.ts'), tsObj);
  const loadedTsObj = (await import(pathToFileURL(path.join(dir, 'next.config.ts')).href)).default;
  assert.deepEqual(loadedTsObj, { reactStrictMode: true });

  const tsFn = wrapNextConfig('export default (phase: string) => ({ reactStrictMode: true, env: { PHASE: phase } });\n', 'next.fn.ts');
  writeFileSync(path.join(dir, 'next.fn.ts'), tsFn);
  const loadedTsFn = (await import(pathToFileURL(path.join(dir, 'next.fn.ts')).href)).default;
  assert.deepEqual(loadedTsFn('phase-ts'), { reactStrictMode: true, env: { PHASE: 'phase-ts' } });

  // When SHARDSTACK_BUILD_DIR IS set but shardstack/next is missing, loading fails clearly!
  process.env[BUILD_DIR_ENV] = path.join(dir, '.shardstack-build', 'r1', 'shard-1');
  const failEsmPath = path.join(dir, 'next.fail.mjs');
  writeFileSync(failEsmPath, esmObj);
  const failFn = (await import(pathToFileURL(failEsmPath).href)).default;
  await assert.rejects(() => failFn('phase-build', {}), /shardstack\/next|Cannot find package/i);
  const failTsPath = path.join(dir, 'next.fail.ts');
  writeFileSync(failTsPath, tsObj);
  const failTsFn = (await import(pathToFileURL(failTsPath).href)).default;
  await assert.rejects(() => failTsFn('phase-build', {}), /shardstack\/next|Cannot find package/i);
  const failCjsPath = path.join(dir, 'next.fail.cjs');
  writeFileSync(failCjsPath, cjsObj);
  assert.throws(() => require(failCjsPath), /shardstack\/next|Cannot find module/i);
});

test('conditional Next config produces distinct per-shard distDir and tsconfigPath for two shards when installed (#35)', async (t) => {
  const app = mkdtempSync(path.join(os.tmpdir(), 'ss-next-shards-'));
  const origCwd = process.cwd();
  t.after(() => {
    process.chdir(origCwd);
    delete process.env[BUILD_DIR_ENV];
    rmSync(app, { recursive: true, force: true });
  });
  writeFileSync(path.join(app, 'tsconfig.json'), '{}');
  mkdirSync(path.join(app, 'src'));

  const wrapped = wrapNextConfig('const cfg = { reactStrictMode: true };\nexport default cfg;\n', 'next.config.mjs')
    .replace("'shardstack/next'", JSON.stringify(NEXT_ENTRY_URL));
  writeFileSync(path.join(app, 'next.config.mjs'), wrapped);

  const b1 = createBuildDir(app, 'run12345', { index: 1 });
  const b2 = createBuildDir(app, 'run12345', { index: 2 });
  process.chdir(app);

  process.env[BUILD_DIR_ENV] = b1;
  const mod1 = (await import(`${pathToFileURL(path.join(app, 'next.config.mjs')).href}?v=1`)).default;
  const res1 = await mod1('phase-production-build', {});
  assert.equal(res1.distDir, '.shardstack-build/run12345/shard-1/next');
  assert.equal(res1.typescript.tsconfigPath, '.shardstack-build/run12345/shard-1/tsconfig.json');

  process.env[BUILD_DIR_ENV] = b2;
  const mod2 = (await import(`${pathToFileURL(path.join(app, 'next.config.mjs')).href}?v=2`)).default;
  const res2 = await mod2('phase-production-build', {});
  assert.equal(res2.distDir, '.shardstack-build/run12345/shard-2/next');
  assert.equal(res2.typescript.tsconfigPath, '.shardstack-build/run12345/shard-2/tsconfig.json');
  assert.notEqual(res1.distDir, res2.distDir);

  removeBuilds(app, 'run12345');
  assert.ok(NEXT_ENTRY_PATH);
});

test('doctor checkFiles distinguishes missing, unconditional (warn) and conditional (pass) Next configs (#35)', (t) => {
  const root = mkdtempSync(path.join(os.tmpdir(), 'ss-next-doc-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const cfg = resolveConfig(root, { app: { dir: '.', framework: 'next' }, database: { provider: 'mariadb' } });

  assert.equal(inspectNextConfig('export default {};').status, 'missing');
  assert.equal(inspectNextConfig("import { withShardBuild } from 'shardstack/next'; export default withShardBuild({});").status, 'unconditional');
  assert.equal(inspectNextConfig(wrapNextConfig('export default {};', 'next.config.ts')).status, 'conditional');

  writeFileSync(path.join(root, 'next.config.ts'), wrapNextConfig('export default {};', 'next.config.ts'));
  assert.equal(checkFiles(cfg).find((c) => c.name === 'Next config')?.level, 'pass');

  writeFileSync(path.join(root, 'next.config.ts'), "import { withShardBuild } from 'shardstack/next';\nexport default withShardBuild({});\n");
  assert.equal(checkFiles(cfg).find((c) => c.name === 'Next config')?.level, 'warn');

  writeFileSync(path.join(root, 'next.config.ts'), 'export default {};\n');
  assert.equal(checkFiles(cfg).find((c) => c.name === 'Next config')?.level, 'fail');

  // Unsupported multi-export returns null so init prints manual guidance.
  assert.equal(wrapNextConfig('export default a;\nexport default b;\n', 'next.config.mjs'), null);
  assert.equal(wrapNextConfig('export { cfg as default };\n', 'next.config.mjs'), null);
  assert.equal(wrapNextConfig('module.exports = a;\nmodule.exports = b;\n', 'next.config.cjs'), null);
});
