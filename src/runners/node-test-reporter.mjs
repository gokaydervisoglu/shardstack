// Zero-dependency Node.js `node --test` reporter that writes ShardStack's report JSON format
// (matching the structure consumed by `src/report.mjs`) so node:test suites receive the same
// per-file completeness, skip-reason, hook-inclusive timing, file progress and shard-attribution
// guarantees as Playwright.
import { realpathSync } from 'node:fs';
import path from 'node:path';
import { progressWriter } from './progress.mjs';
import { redactSecrets } from '../env.mjs';

function canonical(p) {
  try { return realpathSync(p); } catch { return path.resolve(p); }
}

function relPosix(testDir, file) {
  if (!file) return null;
  const rel = path.relative(canonical(testDir), canonical(file));
  if (!rel || rel === '..' || rel.startsWith(`..${path.sep}`) || path.isAbsolute(rel)) return null;
  return rel.split(path.sep).join('/');
}

function errorMessage(err) {
  if (!err) return 'test failed';
  const cause = err.cause ?? err;
  return redactSecrets(String(cause.message ?? err.message ?? cause));
}

export default async function* shardstackNodeTestReporter(source) {
  const runId = process.env.SHARDSTACK_RUN_ID ?? '';
  const shard = Number(process.env.SHARDSTACK_SHARD_INDEX ?? '1');
  const testDir = process.env.SHARDSTACK_TEST_DIR ?? process.cwd();
  const expectedFiles = JSON.parse(process.env.SHARDSTACK_TEST_FILES ?? '[]');
  const expectedSet = new Set(expectedFiles);
  const files = new Map();
  const progress = progressWriter(null, { filesPlanned: expectedFiles.length });
  progress.flush();

  let runnerDurationMs = null;

  function entry(file) {
    if (!files.has(file)) {
      files.set(file, {
        file,
        cases: [],
        path: [],
        keys: new Map(),
        used: new Set(),
        topLevelDuration: 0,
        summaryDuration: null,
        summarySeen: false,
      });
    }
    return files.get(file);
  }
  for (const file of expectedFiles) entry(file);

  for await (const { type, data } of source) {
    if (!['test:start', 'test:summary', 'test:pass', 'test:fail'].includes(type)) continue;
    const file = relPosix(testDir, data.file);
    if (!file) {
      // Aggregate run-level summary (no `data.file`): record runner wall duration separately,
      // never double-counting it into any individual file duration.
      if (type === 'test:summary') {
        const dur = Number(data.duration_ms);
        if (Number.isFinite(dur) && dur >= 0) runnerDurationMs = Math.round(dur);
      }
      continue;
    }
    const row = entry(file);
    if (type === 'test:summary') {
      row.total = data.counts?.tests;
      const dur = Number(data.duration_ms);
      if (!row.summarySeen && Number.isFinite(dur) && dur > 0) {
        row.summaryDuration = dur;
      }
      row.summarySeen = true;
      if (expectedSet.has(file)) progress.completeFile(file);
      continue;
    }
    const level = data.nesting ?? 0;
    if (type === 'test:start') {
      row.path[level] = data.name;
      continue;
    }
    // Node emits a successful file wrapper for empty modules and unmatched filters.
    if (type === 'test:pass' && !level && data.line === 1 && data.column === 1 &&
        canonical(data.name) === canonical(data.file)) continue;
    if (!level) row.topLevelDuration += Number(data.details?.duration_ms) || 0;
    if (data.details?.type === 'suite') {
      if (type === 'test:fail' && !row.cases.some((c) => c.status === 'failed')) {
        row.suiteError = errorMessage(data.details?.error);
      }
      continue;
    }
    const title = [...row.path.slice(0, level), data.name].join(' › ');
    let n = row.keys.get(title) ?? 0;
    let key;
    do {
      n++;
      key = `node-test|${file}|case:${title}${n > 1 ? '#' + n : ''}`;
    } while (row.used.has(key));
    row.keys.set(title, n);
    row.used.add(key);
    const todo = data.todo !== undefined && data.todo !== false;
    const skip = data.skip !== undefined && data.skip !== false;
    const status = todo ? 'todo' : skip ? 'skipped' : type === 'test:fail' ? 'failed' : 'passed';
    const reason = todo ? data.todo : data.skip;
    row.cases.push({
      key, status,
      reason: typeof reason === 'string' ? redactSecrets(reason.trim()) : '',
      error: status === 'failed' ? errorMessage(data.details?.error) : null,
    });
    progress.record(status);
  }
  progress.flush();

  // One plan key per file, individual cases for the verdict and skip policy.
  // Prefer verified per-file test:summary duration (which includes top-level before/after and
  // nested hooks without double counting), falling back to top-level pass/fail sum when no
  // per-file summary was emitted (e.g. --test-isolation=none).
  const suites = [...files.values()].map(({ file, cases, total, topLevelDuration, summaryDuration, summarySeen, suiteError }) => {
    const failed = suiteError || cases.some((c) => c.status === 'failed');
    const summaryVerified = summarySeen && Number.isFinite(summaryDuration) && summaryDuration > 0 &&
      cases.length > 0 && (total === undefined || total === cases.length);
    const effectiveDuration = summaryVerified ? summaryDuration : topLevelDuration;
    const timingSource = summaryVerified ? 'node-file-summary' : 'node-top-level-sum';
    const result = {
      duration: Math.round(effectiveDuration),
      status: failed ? 'failed' : 'passed',
    };
    return {
      file,
      title: file,
      specs: [{
        file,
        title: file,
        tests: [{
          projectName: 'node-test',
          status: failed ? 'unexpected' : 'expected',
          nodeCases: cases,
          nodeTotal: total,
          suiteError,
          timingSource,
          topLevelDurationMs: Math.round(topLevelDuration),
          summaryDurationMs: summaryVerified ? Math.round(summaryDuration) : null,
          results: [result],
        }],
      }],
    };
  });
  const metadata = { mode: 'run', runId, shard, ...(runnerDurationMs !== null ? { runnerDurationMs } : {}) };
  yield JSON.stringify({ config: { metadata: { shardstack: metadata } } , suites }, null, 2) + '\n';
}
