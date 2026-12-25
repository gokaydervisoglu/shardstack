import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  buildCacheSpec,
  isTrustedCacheContext,
  restoreTimingCache,
  saveTimingCache,
  validateTimingBundle,
} from '../action/timing-cache.mjs';

const ACTION = fileURLToPath(new URL('../action/run.mjs', import.meta.url));

function makeMockCliProject(cwd, scriptBody) {
  const pkg = path.join(cwd, 'node_modules/shardstack');
  mkdirSync(pkg, { recursive: true });
  writeFileSync(path.join(pkg, 'package.json'), JSON.stringify({ bin: { shardstack: 'cli.mjs' } }));
  writeFileSync(path.join(pkg, 'cli.mjs'), scriptBody);
}

test('cold -> warm -> changed-suite cycle restores verified timings before planning and updates history (#36)', (t) => {
  const cwd = mkdtempSync(path.join(os.tmpdir(), 'ss-cache-cycle-'));
  const cacheDir = mkdtempSync(path.join(os.tmpdir(), 'ss-cache-store-'));
  t.after(() => {
    rmSync(cwd, { recursive: true, force: true });
    rmSync(cacheDir, { recursive: true, force: true });
  });
  const outName = 'custom out';
  const outDir = path.join(cwd, outName);

  // Mock CLI reads timings.json BEFORE writing new timings and records whether history was present.
  makeMockCliProject(cwd, `
    import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
    import path from 'node:path';
    const out = path.resolve(process.env.INPUT_OUT_DIR || '.shardstack');
    const seen = existsSync(path.join(out, 'timings.json')) ? JSON.parse(readFileSync(path.join(out, 'timings.json'), 'utf8')) : null;
    mkdirSync(out, { recursive: true });
    writeFileSync(path.join(out, 'seen-before-plan.json'), JSON.stringify(seen));
    const runId = process.env.MOCK_RUN_ID;
    const runDir = path.join(out, 'runs', runId);
    mkdirSync(runDir, { recursive: true });
    const nextTimings = JSON.parse(process.env.MOCK_TIMINGS);
    writeFileSync(path.join(out, 'timings.json'), JSON.stringify(nextTimings));
    writeFileSync(path.join(out, 'timings-meta.json'), JSON.stringify({
      schemaVersion: 1,
      entries: Object.fromEntries(Object.entries(nextTimings).map(([k, ms]) => [k, { ms, source: 'node-file-summary', updatedAt: '2026-12-25T10:00:00.000Z' }])),
    }));
    writeFileSync(path.join(runDir, 'summary.json'), JSON.stringify({
      runId,
      exitCode: Number(process.env.MOCK_EXIT || 0),
      durationMs: 100,
      counts: { passed: 1, failed: 0, skipped: 0, flaky: 0, missing: 0 },
      timingStats: { accepted: Number(process.env.MOCK_ACCEPTED ?? 1), rejected: 0, pruned: false, reason: null },
      secretNote: 'DO_NOT_CACHE_SECRET',
    }));
    writeFileSync(path.join(runDir, 'status.json'), JSON.stringify({ runId, started: 0, shards: [] }));
    console.log('shardstack run ' + runId + ': 1 file');
    process.exitCode = Number(process.env.MOCK_EXIT || 0);
  `);

  const runAction = (extraEnv) => {
    const outFile = path.join(cwd, `gh-out-${extraEnv.MOCK_RUN_ID}`);
    const sumFile = path.join(cwd, `gh-sum-${extraEnv.MOCK_RUN_ID}`);
    const baseEnv = Object.fromEntries(
      Object.entries(process.env).filter(([key]) => !/^(GITHUB_|INPUT_|SHARDSTACK_TIMING_CACHE_)/.test(key)),
    );
    const res = spawnSync(process.execPath, [ACTION], {
      cwd,
      encoding: 'utf8',
      env: {
        ...baseEnv,
        INPUT_OUT_DIR: outName,
        INPUT_TIMING_CACHE: 'true',
        INPUT_TIMING_CACHE_DIR: cacheDir,
        INPUT_TIMING_CACHE_PROFILE: 'linux-x64-c4',
        GITHUB_EVENT_NAME: 'push',
        GITHUB_REPOSITORY: 'org/repo',
        GITHUB_REF_NAME: 'main',
        GITHUB_OUTPUT: outFile,
        GITHUB_STEP_SUMMARY: sumFile,
        ...extraEnv,
      },
    });
    return { res, outputs: readFileSync(outFile, 'utf8') };
  };

  // 1. Cold checkout: cache miss, saves verified timings.
  const r1 = runAction({ MOCK_RUN_ID: 'aaaa1111', MOCK_TIMINGS: JSON.stringify({ 'a.test.mjs': 1200 }) });
  assert.equal(r1.res.status, 0, r1.res.stderr);
  assert.match(r1.outputs, /timing-cache-hit=false/);
  assert.match(r1.outputs, /timing-cache-saved=true/);
  assert.equal(JSON.parse(readFileSync(path.join(outDir, 'seen-before-plan.json'), 'utf8')), null);

  // 2. Warm checkout (wipe outDir first!): restores timings from Run 1 before planning, saves updated suite timings!
  rmSync(outDir, { recursive: true, force: true });
  const r2 = runAction({ MOCK_RUN_ID: 'bbbb2222', MOCK_TIMINGS: JSON.stringify({ 'a.test.mjs': 1500, 'b.test.mjs': 3000 }) });
  assert.equal(r2.res.status, 0, r2.res.stderr);
  assert.match(r2.outputs, /timing-cache-hit=true/);
  assert.match(r2.outputs, /timing-cache-saved=true/);
  assert.deepEqual(JSON.parse(readFileSync(path.join(outDir, 'seen-before-plan.json'), 'utf8')), { 'a.test.mjs': 1200 });

  // 3. Third checkout: sees updated suite timings from Run 2!
  rmSync(outDir, { recursive: true, force: true });
  const r3 = runAction({ MOCK_RUN_ID: 'cccc3333', MOCK_TIMINGS: JSON.stringify({ 'a.test.mjs': 1500, 'b.test.mjs': 3000 }) });
  assert.equal(r3.res.status, 0, r3.res.stderr);
  assert.match(r3.outputs, /timing-cache-hit=true/);
  assert.deepEqual(JSON.parse(readFileSync(path.join(outDir, 'seen-before-plan.json'), 'utf8')), { 'a.test.mjs': 1500, 'b.test.mjs': 3000 });

  // Ensure cache file never stores reports or secret notes.
  const spec = buildCacheSpec({ cwd, outDir: outName, profile: 'linux-x64-c4', mode: 'true', cacheDir, env: { GITHUB_REPOSITORY: 'org/repo', GITHUB_REF_NAME: 'main' } });
  const rawCached = readFileSync(spec.localWriteFile, 'utf8');
  assert.doesNotMatch(rawCached, /DO_NOT_CACHE_SECRET|secretNote|"summary"|"status"/);
});

test('timing cache blocks untrusted contexts, rejects unverified runs, allows partial exit 2, and degrades gracefully (#36)', (t) => {
  const dir = mkdtempSync(path.join(os.tmpdir(), 'ss-cache-sec-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));

  const forkEvent = path.join(dir, 'fork-event.json');
  writeFileSync(forkEvent, JSON.stringify({ pull_request: { head: { repo: { full_name: 'evil/fork' } } } }));
  assert.equal(isTrustedCacheContext({ GITHUB_EVENT_NAME: 'pull_request_target', GITHUB_REPOSITORY: 'org/repo' }), false);
  assert.equal(isTrustedCacheContext({ GITHUB_EVENT_NAME: 'pull_request', GITHUB_REPOSITORY: 'org/repo', GITHUB_EVENT_PATH: forkEvent }), false);

  const sameRepoEvent = path.join(dir, 'same-event.json');
  writeFileSync(sameRepoEvent, JSON.stringify({ pull_request: { head: { repo: { full_name: 'org/repo' } } } }));
  assert.equal(isTrustedCacheContext({ GITHUB_EVENT_NAME: 'pull_request', GITHUB_REPOSITORY: 'org/repo', GITHUB_EVENT_PATH: sameRepoEvent }), true);

  // Untrusted context cannot save even with saveMode: 'always'.
  const untrustedSpec = buildCacheSpec({
    cwd: dir, mode: 'true', saveMode: 'always', cacheDir: path.join(dir, 'store'),
    env: { GITHUB_EVENT_NAME: 'pull_request_target', GITHUB_REPOSITORY: 'org/repo' },
  });
  assert.equal(untrustedSpec.allowSave, false);

  // Rotating save keys differ between calls so fixed keys never freeze stale history.
  const k1 = buildCacheSpec({ cwd: dir, mode: 'true', profile: 'p1', env: { GITHUB_REPOSITORY: 'org/repo' } });
  const k2 = buildCacheSpec({ cwd: dir, mode: 'true', profile: 'p1', env: { GITHUB_REPOSITORY: 'org/repo' } });
  assert.equal(k1.restorePrefix, k2.restorePrefix);
  assert.notEqual(k1.saveKey, k2.saveKey);

  // Validation strips invalid/negative/control-char entries and rejects bad schema.
  assert.equal(validateTimingBundle({ schemaVersion: 99, timings: { a: 1 } }), null);
  const clean = validateTimingBundle({
    schemaVersion: 1,
    timings: { 'ok.test.mjs': 123.4, 'neg.test.mjs': -5, 'bad\nkey': 10 },
    extraReport: 'secret',
  });
  assert.deepEqual(clean, { schemaVersion: 1, timings: { 'ok.test.mjs': 123 } });

  // Corrupt cache degrades without throwing.
  const staging = path.join(dir, 'bad-cache.json');
  writeFileSync(staging, '{not valid json');
  const outDir = path.join(dir, 'out');
  const restored = restoreTimingCache({ outDir, stagingFile: staging, spec: k1 });
  assert.equal(restored.hit, false);
  assert.match(restored.warning, /Ignoring invalid timing cache/);

  // Rejected exit 2 (accepted: 0) does NOT save; partial exit 2 (accepted: 2) DOES save.
  mkdirSync(outDir, { recursive: true });
  writeFileSync(path.join(outDir, 'timings.json'), JSON.stringify({ 'a.test.mjs': 400 }));
  const trustedSpec = buildCacheSpec({ cwd: dir, mode: 'true', cacheDir: path.join(dir, 'store'), env: { GITHUB_REPOSITORY: 'org/repo', GITHUB_REF_NAME: 'main' } });
  const rej = saveTimingCache({ outDir, runId: 'dddd4444', summary: { timingStats: { accepted: 0 } }, code: 2, spec: trustedSpec });
  assert.equal(rej.saved, false);
  assert.equal(rej.reason, 'unverified-run');
  const partial = saveTimingCache({ outDir, runId: 'eeee5555', summary: { timingStats: { accepted: 2 } }, code: 2, spec: trustedSpec });
  assert.equal(partial.saved, true);
  assert.equal(existsSync(trustedSpec.localWriteFile), true);
});
