import { writeJson } from '../state.mjs';

/**
 * Writes throttled progress telemetry to `SHARDSTACK_PROGRESS_FILE`.
 * For Playwright, `total` is the known test count and retries replace the prior outcome.
 * For `node-test`, `total` remains `null` (dynamic test count per file) while `filesPlanned` and
 * `filesCompleted` track file completion separately without mixing units or double-counting files.
 */
export function progressWriter(total = null, { filesPlanned = null } = {}) {
  const file = process.env.SHARDSTACK_PROGRESS_FILE;
  const completedFiles = new Set();
  const counts = {
    total,
    completed: 0,
    passed: 0,
    failed: 0,
    skipped: 0,
    flaky: 0,
    ...(Number.isInteger(filesPlanned) ? { filesPlanned, filesCompleted: 0 } : {}),
  };
  let next = 0;
  function flush() {
    if (!file) return;
    next = Date.now() + 500;
    try { writeJson(file, counts); } catch { /* Never fail the reporter for telemetry. */ }
  }
  return {
    record(outcome, previous) {
      if (previous) counts[previous]--;
      else counts.completed++;
      counts[outcome] = (counts[outcome] ?? 0) + 1;
      if (Date.now() >= next) flush();
    },
    completeFile(relFile) {
      if (!Number.isInteger(filesPlanned) || !relFile || completedFiles.has(relFile)) return;
      completedFiles.add(relFile);
      counts.filesCompleted = completedFiles.size;
      if (Date.now() >= next) flush();
    },
    flush,
  };
}

// Retries replace the prior outcome for the same test.
export default class ProgressReporter {
  outcomes = new Map();
  onBegin(_config, suite) {
    this.writer = progressWriter(suite.allTests().length);
    this.writer.flush();
  }
  onTestEnd(test) {
    const outcome = { expected: 'passed', unexpected: 'failed', skipped: 'skipped', flaky: 'flaky' }[test.outcome()];
    this.writer.record(outcome, this.outcomes.get(test.id));
    this.outcomes.set(test.id, outcome);
  }
  onEnd() { this.writer?.flush(); }
}
