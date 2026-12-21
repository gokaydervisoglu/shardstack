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

  const ensure = (rel) => {
    if (!files.has(rel)) {
      files.set(rel, {
        file: rel,
        passed: 0,
        failed: 0,
        skipped: 0,
        unreasonedSkips: 0,
        durationMs: 0,
        skipReason: null,
        error: null,
        sawEvent: false,
      });
    }
    return files.get(rel);
  };

  for (const rel of expectedFiles) ensure(rel);

  for await (const event of source) {
    if (event.type !== 'test:pass' && event.type !== 'test:fail') continue;
    const data = event.data ?? {};
    const rel = relPosix(testDir, data.file);
    if (!rel) continue;
    const entry = ensure(rel);
    const nesting = data.nesting ?? 0;

    // Track unreasoned skips at ANY nesting depth so a passing sibling or subtest never hides one.
    const isSkip = data.skip !== undefined && data.skip !== false;
    const isTodo = data.todo !== undefined && data.todo !== false;
    if (isSkip) {
      const reason = typeof data.skip === 'string' ? data.skip.trim() : '';
      if (!reason) entry.unreasonedSkips++;
      else if (!entry.skipReason) entry.skipReason = reason;
    }

    if (nesting !== 0) continue;
    progress.record(isTodo || isSkip ? 'skipped' : event.type === 'test:fail' ? 'failed' : 'passed');
    entry.sawEvent = true;
    const ms = Number(data.details?.duration_ms ?? 0);
    if (Number.isFinite(ms) && ms > 0) entry.durationMs += ms;

    if (isTodo) {
      entry.skipped++;
      const reason = typeof data.todo === 'string' ? data.todo.trim() : 'todo';
      if (reason && !entry.skipReason) entry.skipReason = reason;
    } else if (event.type === 'test:fail') {
      entry.failed++;
      if (!entry.error) entry.error = `${data.name}: ${errorMessage(data.details?.error)}`;
    } else if (isSkip) {
      entry.skipped++;
    } else {
      entry.passed++;
    }
  }

  progress.flush();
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
    } else if (entry.unreasonedSkips > 0) {
      // Any unreasoned skip anywhere in the file surfaces as skipped-without-reason to evaluate().
      status = 'skipped';
      result.status = 'skipped';
      annotations.push({ type: 'skip', description: '' });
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
