// Zero-dependency Node.js `node --test` reporter that writes ShardStack's report JSON format
// (matching the structure consumed by `src/report.mjs`) so node:test suites receive the same
// per-file completeness, skip-reason, timing and shard-attribution guarantees as Playwright.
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
  const files = new Map();
  const progress = progressWriter();

  function entry(file) {
    if (!files.has(file)) files.set(file, { file, cases: [], path: [], keys: new Map(), used: new Set(), duration: 0 });
    return files.get(file);
  }
  for (const file of expectedFiles) entry(file);

  for await (const { type, data } of source) {
    if (!['test:start', 'test:summary', 'test:pass', 'test:fail'].includes(type)) continue;
    const file = relPosix(testDir, data.file);
    if (!file) continue; // Includes the cumulative summary.
    const row = entry(file);
    if (type === 'test:summary') {
      row.total = data.counts.tests;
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
    if (!level) row.duration += Number(data.details?.duration_ms) || 0;
    if (data.details?.type === 'suite') {
      if (type === 'test:fail' && !row.cases.some(c => c.status === 'failed')) {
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
  const suites = [...files.values()].map(({ file, cases, total, duration, suiteError }) => {
    const failed = suiteError || cases.some(c => c.status === 'failed');
    const result = { duration: Math.round(duration), status: failed ? 'failed' : 'passed' };
    return { file, title: file, specs: [{ file, title: file, tests: [{
      projectName: 'node-test', status: failed ? 'unexpected' : 'expected',
      nodeCases: cases, nodeTotal: total, suiteError, results: [result],
    }] }] };
  });
  yield JSON.stringify({ config: { metadata: { shardstack: { mode: 'run', runId, shard } } }, suites }, null, 2) + '\n';
}
