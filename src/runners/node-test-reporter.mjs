// Zero-dependency Node.js `node --test` reporter that writes ShardStack's report JSON format
// (matching the structure consumed by `src/report.mjs`) so node:test suites receive the same
// per-file completeness, skip-reason, timing and shard-attribution guarantees as Playwright.
import { realpathSync } from 'node:fs';
import path from 'node:path';

function canonical(p) {
  try { return realpathSync(p); } catch { return path.resolve(p); }
}

function relPosix(testDir, file) {
  if (!file) return null;
  const rel = path.relative(canonical(testDir), canonical(file)).replace(/\\/g, '/');
  return rel.startsWith('..') ? null : rel;
}

function errorMessage(err) {
  if (!err) return 'test failed';
  const cause = err.cause ?? err;
  return String(cause.message ?? err.message ?? cause);
}

export default async function* shardstackNodeTestReporter(source) {
  const runId = process.env.SHARDSTACK_RUN_ID ?? '';
  const shard = Number(process.env.SHARDSTACK_SHARD_INDEX ?? '1');
  const testDir = process.env.SHARDSTACK_TEST_DIR ?? process.cwd();
  const expectedFiles = JSON.parse(process.env.SHARDSTACK_TEST_FILES ?? '[]');
  const files = new Map();

  const ensure = (rel) => {
    if (!files.has(rel)) {
      files.set(rel, { file: rel, passed: 0, failed: 0, skipped: 0, durationMs: 0, skipReason: null, error: null, sawEvent: false });
    }
    return files.get(rel);
  };

  for (const rel of expectedFiles) ensure(rel);

  for await (const event of source) {
    if (event.type !== 'test:pass' && event.type !== 'test:fail') continue;
    const data = event.data ?? {};
    // Only aggregate top-level test outcomes per file so subtests do not double-count durations or failures.
    if ((data.nesting ?? 0) !== 0) continue;
    const rel = relPosix(testDir, data.file);
    if (!rel) continue;
    const entry = ensure(rel);
    entry.sawEvent = true;
    const ms = Number(data.details?.duration_ms ?? 0);
    if (Number.isFinite(ms) && ms > 0) entry.durationMs += ms;

    if (event.type === 'test:fail') {
      entry.failed++;
      if (!entry.error) entry.error = `${data.name}: ${errorMessage(data.details?.error)}`;
    } else if (data.skip !== undefined && data.skip !== false) {
      entry.skipped++;
      const reason = typeof data.skip === 'string' ? data.skip.trim() : '';
      if (reason && !entry.skipReason) entry.skipReason = reason;
    } else if (data.todo !== undefined && data.todo !== false) {
      entry.skipped++;
      const reason = typeof data.todo === 'string' ? data.todo.trim() : 'todo';
      if (reason && !entry.skipReason) entry.skipReason = reason;
    } else {
      entry.passed++;
    }
  }

  const suites = [...files.values()].map((entry) => {
    let status = 'expected';
    const annotations = [];
    const result = { duration: Math.round(entry.durationMs), status: 'passed', annotations: [] };

    if (entry.failed > 0) {
      status = 'unexpected';
      result.status = 'failed';
      result.error = { message: entry.error ?? 'test failed' };
    } else if (!entry.sawEvent) {
      status = 'listed';
    } else if (entry.passed === 0 && entry.skipped > 0) {
      status = 'skipped';
      result.status = 'skipped';
      annotations.push({ type: 'skip', description: entry.skipReason ?? '' });
    }

    return {
      title: entry.file,
      file: entry.file,
      specs: [{
        title: entry.file,
        file: entry.file,
        tests: [{
          projectName: 'node-test',
          status,
          annotations,
          results: status === 'listed' ? [] : [result],
        }],
      }],
    };
  });

  yield `${JSON.stringify({
    config: { metadata: { shardstack: { mode: 'run', runId, shard } } },
    suites,
  }, null, 2)}\n`;
}
