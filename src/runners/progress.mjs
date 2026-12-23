import { writeJson } from '../state.mjs';

export function progressWriter(total = null) {
  const file = process.env.SHARDSTACK_PROGRESS_FILE;
  const counts = { total, completed: 0, passed: 0, failed: 0, skipped: 0, flaky: 0 };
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
