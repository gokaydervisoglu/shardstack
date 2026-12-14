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
  assert.deepEqual(timingsFrom([{ report: r }, { report: null }]), { 'chromium|a.spec.ts|group › one': 1000 });
});
