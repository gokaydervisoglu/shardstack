import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { classifyFailure, evaluate } from '../src/report.mjs';

const action = fileURLToPath(new URL('../action/run.mjs', import.meta.url));

test('classifyFailure covers all diagnostic categories conservatively without definitive infra attribution (#31)', () => {
  const net = classifyFailure('page.goto: net::ERR_NETWORK_CHANGED at http://127.0.0.1:3101/');
  assert.equal(net.category, 'network');
  assert.equal(net.confidence, 'possible');
  assert.equal(net.signal, 'ERR_NETWORK_CHANGED');
  assert.equal(net.possibleInfra, true);

  assert.equal(classifyFailure('AssertionError: expect(received).toBe(expected)\nExpected: 200\nReceived: 500').category, 'assertion');
  assert.equal(classifyFailure('Test timeout of 30000ms exceeded.').category, 'timeout');
  assert.equal(classifyFailure('Error: Target page, context or browser has been closed').category, 'browser');
  assert.equal(classifyFailure('PrismaClientInitializationError: ER_CON_COUNT_ERROR Too many connections').category, 'db');
  assert.equal(classifyFailure('FATAL ERROR: JavaScript heap out of memory (ENOMEM)').category, 'resource');
  assert.equal(classifyFailure('app build failed (exit 1)', { kind: 'setup' }).category, 'setup');

  // Ambiguous and missing errors safely classify as unknown.
  assert.deepEqual(classifyFailure('Something went wrong'), { category: 'unknown', confidence: 'unknown', signal: null, possibleInfra: false });
  assert.deepEqual(classifyFailure(null), { category: 'unknown', confidence: 'unknown', signal: null, possibleInfra: false });
  assert.deepEqual(classifyFailure(''), { category: 'unknown', confidence: 'unknown', signal: null, possibleInfra: false });

  // Explicit assertion remains 'assertion' even if assertion text mentions a network error string.
  assert.equal(classifyFailure('AssertionError: Expected response to not contain ERR_NETWORK_CHANGED').category, 'assertion');
});

test('network failure remains exit 1, preserves sanitized evidence & shard, and keeps prior retry failures visible (#31)', () => {
  const report = {
    config: { metadata: { shardstack: { runId: 'diag0001', shard: 2 } } },
    suites: [{
      title: 'checkout.spec.ts',
      file: 'checkout.spec.ts',
      specs: [
        {
          title: 'submits payment',
          file: 'checkout.spec.ts',
          tests: [{
            projectName: 'chromium',
            status: 'unexpected',
            annotations: [],
            results: [{
              status: 'failed',
              duration: 450,
              error: { message: 'page.goto: net::ERR_NETWORK_CHANGED https://user:TOPSECRET99@127.0.0.1:3102/pay' },
            }],
          }],
        },
        {
          title: 'recovers on retry',
          file: 'checkout.spec.ts',
          tests: [{
            projectName: 'chromium',
            status: 'flaky',
            annotations: [],
            results: [
              { status: 'failed', duration: 300, error: { message: 'net::ERR_NETWORK_CHANGED on attempt 1' } },
              { status: 'passed', duration: 250 },
            ],
          }],
        },
      ],
    }],
  };

  const verdict = evaluate({
    planned: ['chromium|checkout.spec.ts|submits payment', 'chromium|checkout.spec.ts|recovers on retry'],
    runId: 'diag0001',
    shards: [{ index: 2, report, exitCode: 1 }],
    skips: 'reason',
    sourceStart: { hash: 'h' },
    sourceEnd: { hash: 'h' },
  });

  // Network error MUST remain a failed test (exit code 1, never hidden or downgraded!).
  assert.equal(verdict.exitCode, 1);
  assert.equal(verdict.counts.failed, 1);
  assert.equal(verdict.counts.flaky, 1);
  assert.equal(verdict.failures[0].shard, 2);
  assert.equal(verdict.failures[0].diagnostic.category, 'network');
  assert.equal(verdict.failures[0].diagnostic.signal, 'ERR_NETWORK_CHANGED');
  assert.doesNotMatch(verdict.failures[0].error, /TOPSECRET99/, 'credentials redacted from failure evidence');

  // Earlier failure on attempt 1 stays visible on the flaky warning even after retry succeeded!
  const flakyWarn = verdict.warnings.find((w) => w.code === 'TEST_FLAKY');
  assert.equal(flakyWarn.priorFailures.length, 1);
  assert.equal(flakyWarn.priorFailures[0].attempt, 1);
  assert.equal(flakyWarn.priorFailures[0].diagnostic.category, 'network');
  assert.equal(verdict.diagnostics.categories.network, 1);
  assert.equal(verdict.diagnostics.possibleInfraFailures, 1);
});

test('GitHub Action exposes only allow-listed numeric diagnostic categories and never leaks private error text (#31)', t => {
  const cwd = mkdtempSync(path.join(os.tmpdir(), 'ss-action-diag-'));
  t.after(() => rmSync(cwd, { recursive: true, force: true }));
  const pkg = path.join(cwd, 'node_modules/shardstack');
  const dir = path.join(cwd, '.shardstack/runs/dia12345');
  mkdirSync(pkg, { recursive: true });
  mkdirSync(dir, { recursive: true });
  writeFileSync(path.join(pkg, 'package.json'), JSON.stringify({ bin: { shardstack: 'cli.mjs' } }));
  writeFileSync(path.join(pkg, 'cli.mjs'), "console.log('shardstack run dia12345: 2 tests'); process.exitCode = 1;");
  writeFileSync(path.join(dir, 'summary.json'), JSON.stringify({
    runId: 'dia12345', exitCode: 1, durationMs: 321, cleanupFailed: [],
    counts: { passed: 1, failed: 1, skipped: 0, flaky: 0, missing: 0 },
    failures: [{ key: 'p|a.spec.ts|t1', shard: 1, error: 'PRIVATE_STACK_TRACE_TOKEN', diagnostic: { category: 'network', signal: 'ERR_NETWORK_CHANGED' } }],
    diagnostics: { categories: { network: 1, injected_key: 99 }, possibleInfraFailures: 1 },
  }));
  writeFileSync(path.join(dir, 'status.json'), JSON.stringify({
    runId: 'dia12345', started: 10, shards: [{ index: 1, state: 'failed', cleanup: 'done', stepStarted: 20, ended: 50 }],
  }));

  const report = path.join(cwd, 'report');
  const res = spawnSync(process.execPath, [action], {
    cwd,
    env: { ...process.env, INPUT_OUT_DIR: '.shardstack', GITHUB_OUTPUT: path.join(cwd, 'output'), GITHUB_STEP_SUMMARY: report },
  });
  assert.equal(res.status, 1);
  const body = readFileSync(report, 'utf8');
  const metrics = readFileSync(path.join(dir, 'shard-metrics.json'), 'utf8');
  assert.match(body, /Diagnostic categories \(non-binding\): network: 1/);
  assert.doesNotMatch(body + metrics, /PRIVATE_STACK_TRACE_TOKEN/);
  assert.doesNotMatch(body + metrics, /injected_key/);
  const parsed = JSON.parse(metrics);
  assert.deepEqual(parsed.diagnostics, { categories: { network: 1 }, possibleInfraFailures: 1 });
});
