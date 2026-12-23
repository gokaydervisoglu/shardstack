import { test } from 'node:test';
import assert from 'node:assert/strict';
import { evaluate, testsOf, timingsFrom } from '../src/report.mjs';

const spec = (title, project, status, extra = {}) => ({
  title, file: 'a.spec.ts',
  tests: [{ projectName: project, status, annotations: extra.annotations ?? [], results: status === 'listed' ? [] : [{ status: extra.resultStatus ?? 'passed', duration: 1000, annotations: [] }] }],
});
const report = (runId, shard, specs) => ({ config: { metadata: { shardstack: { runId, shard } } }, suites: [{ title: 'a.spec.ts', file: 'a.spec.ts', specs: [], suites: [{ title: 'group', specs }] }] });

test('testsOf builds keys from project, file and describe titles', () => {
  const [t] = testsOf(report('r', 1, [spec('one', 'chromium', 'expected')]));
  assert.equal(t.key, 'chromium|a.spec.ts|group › one');
  assert.equal(t.durationMs, 1000);
});

test('a clean run is green', () => {
  const v = evaluate({ planned: ['chromium|a.spec.ts|group › one'], runId: 'r', shards: [{ index: 1, report: report('r', 1, [spec('one', 'chromium', 'expected')]) }], skips: 'reason', sourceStart: { hash: 'x' }, sourceEnd: { hash: 'x' } });
  assert.equal(v.exitCode, 0);
  assert.equal(v.counts.passed, 1);
});

test('failures give exit 1, integrity problems exit 2', () => {
  const failing = evaluate({ planned: ['chromium|a.spec.ts|group › one'], runId: 'r', shards: [{ index: 1, report: report('r', 1, [spec('one', 'chromium', 'unexpected')]) }], skips: 'reason', sourceStart: null, sourceEnd: null });
  assert.equal(failing.exitCode, 1);
  const missing = evaluate({ planned: ['chromium|a.spec.ts|group › one', 'chromium|a.spec.ts|group › two'], runId: 'r', shards: [{ index: 1, report: report('r', 1, [spec('one', 'chromium', 'expected')]) }], skips: 'reason', sourceStart: null, sourceEnd: null });
  assert.equal(missing.exitCode, 2);
  assert.equal(missing.problems[0].code, 'TEST_NOT_RUN');
});

test('a skip needs a reason; with skips: "file" it must be listed', () => {
  const skipped = (desc) => report('r', 1, [spec('one', 'chromium', 'skipped', { annotations: [{ type: 'skip', description: desc }], resultStatus: 'skipped' })]);
  const base = { planned: ['chromium|a.spec.ts|group › one'], runId: 'r', sourceStart: null, sourceEnd: null };
  assert.equal(evaluate({ ...base, shards: [{ index: 1, report: skipped('flag off') }], skips: 'reason' }).exitCode, 0);
  assert.equal(evaluate({ ...base, shards: [{ index: 1, report: skipped(undefined) }], skips: 'reason' }).exitCode, 2);
  assert.equal(evaluate({ ...base, shards: [{ index: 1, report: skipped(undefined) }], skips: 'file', allowedSkips: { 'chromium|a.spec.ts|group › one': 'why' } }).exitCode, 0);
});

test('support projects run in every shard and are not unplanned', () => {
  const r1 = report('r', 1, [spec('one', 'chromium', 'expected'), spec('login', 'setup', 'expected')]);
  const r2 = report('r', 2, [spec('two', 'chromium', 'expected'), spec('login', 'setup', 'unexpected')]);
  const v = evaluate({ planned: ['chromium|a.spec.ts|group › one', 'chromium|a.spec.ts|group › two'], support: ['setup'], runId: 'r', shards: [{ index: 1, report: r1 }, { index: 2, report: r2 }], skips: 'reason', sourceStart: null, sourceEnd: null });
  assert.equal(v.exitCode, 1);
  assert.equal(v.failures[0].shard, 2);
  assert.equal(v.counts.unplanned, 0);
});

test('duplicates, foreign reports, unplanned tests and source changes are problems', () => {
  const r = report('r', 1, [spec('one', 'chromium', 'expected')]);
  const twice = evaluate({ planned: ['chromium|a.spec.ts|group › one'], runId: 'r', shards: [{ index: 1, report: r }, { index: 2, report: report('r', 2, [spec('one', 'chromium', 'expected')]) }], skips: 'reason', sourceStart: null, sourceEnd: null });
  assert.ok(twice.problems.some((p) => p.code === 'TEST_RAN_TWICE'));
  const foreign = evaluate({ planned: [], runId: 'other', shards: [{ index: 1, report: r }], skips: 'reason', sourceStart: null, sourceEnd: null });
  assert.equal(foreign.problems[0].code, 'REPORT_MISMATCH');
  const unplanned = evaluate({ planned: [], runId: 'r', shards: [{ index: 1, report: r }], skips: 'reason', sourceStart: { hash: 'a' }, sourceEnd: { hash: 'b' } });
  assert.deepEqual(unplanned.problems.map((p) => p.code), ['TEST_NOT_PLANNED', 'SOURCE_CHANGED']);
});

test('timings come from passed tests only', () => {
  const r = report('r', 1, [spec('one', 'chromium', 'expected'), spec('two', 'chromium', 'unexpected')]);
  assert.deepEqual(timingsFrom({ runId: 'r', planned: testsOf(r).map(t => t.key), shards: [{ index: 1, report: r }] }), { 'chromium|a.spec.ts|group › one': 1000 });
});

test('reject malformed Node cases instead of counting them as successful (#12, #17)', () => {
  const s = spec('one', 'node-test', 'expected');
  const r = report('r', 1, [s]);
  const key = 'node-test|a.spec.ts|case:example';
  const entry = { key, status: 'passed' };
  for (const cases of [[{ key, status: 'unknown' }], [entry, entry], [null], {}]) {
    s.tests[0].nodeCases = cases;
    const run = { planned: [testsOf(r)[0].key], runId: 'r', shards: [{ index: 1, report: r }] };
    assert.equal(evaluate(run).exitCode, 2);
    assert.equal(timingsFrom(run), null);
  }
});

test('only warn of stale skips against complete inventory (#15)', () => {
  const key = 'p|a.spec.ts|group › one';
  const input = { planned: [key], shards: [{ index: 1, report: report('r', 1, [spec('one', 'p', 'expected')]) }],
    skips: 'file', allowedSkips: { [key]: 'ran', old: 'gone', filtered: 'exists', setup: 'support' } };
  assert.deepEqual(evaluate(input).warnings.map(w => w.code), ['ALLOWED_SKIP_RAN']);
  const verdict = evaluate({ ...input, inventory: [key, 'filtered', 'setup'] });
  assert.deepEqual(verdict.warnings.map(w => w.key), [key, 'old']);
});

test('reject timing history on invalid verdicts and abort, keep ordinary passed siblings (#17)', () => {
  const key = 'p|a.spec.ts|group › one';
  const shard = { index: 1, report: report('r', 1, [spec('one', 'p', 'expected'), spec('two', 'p', 'unexpected')]) };
  const run = { planned: [key, key.replace('one','two')], runId: 'r', shards: [shard] };
  assert.deepEqual(timingsFrom(run), { [key]: 1000 });
  for (const patch of [{ runId: 'foreign' }, { aborted: true }, { planned: [] },
    { shards: [{...shard, index: 2}] }, { shards: [shard, shard] },
    { sourceStart: { hash: 'a' }, sourceEnd: {hash:'b'} }]) {
    assert.equal(timingsFrom({ ...run, ...patch }), null);
  }
});

test('timing persistence leaves trusted values intact on rejection (#17)', async t => {
  const { mkdtempSync, rmSync } = await import('node:fs');
  const { tmpdir } = await import('node:os');
  const { join } = await import('node:path');
  const { readTimings, saveTimings } = await import('../src/state.mjs');
  const { evaluateAndSaveTimings } = await import('../src/commands/run.mjs');
  const dir = mkdtempSync(join(tmpdir(), 'ss-timing-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const key = 'p|a.spec.ts|group › one';
  const input = { runId: 'r', planned: [key], shards: [{ index: 1, report: report('r', 1, [spec('one', 'p', 'expected')]) }] };
  saveTimings(dir, { [key]: 42, previous: 33 }, [key, 'previous']);
  for (const patch of [{ runId: 'foreign' }, { aborted: 'interrupted' }, { sourceStart: { hash: 'a' }, sourceEnd: null },
    { shards: [{ index: 1, report: report('r', 1, [spec('one', 'p', 'expected', { resultStatus: 'interrupted' })]) }] }]) {
    assert.equal(evaluateAndSaveTimings({ ...input, ...patch }, dir, [key]).exitCode, 2);
    assert.deepEqual(readTimings(dir), { [key]: 42, previous: 33 });
  }
  assert.equal(evaluateAndSaveTimings(input, dir, [key]).exitCode, 0);
  assert.deepEqual(readTimings(dir), { [key]: 1000 });
});
