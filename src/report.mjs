// Reading Playwright's JSON report and deciding whether a run is green. A run is green only when every
// shard reported, every planned test ran exactly once and passed (or was skipped in an allowed way),
// nothing unplanned ran, and the source did not change while the run was going.

/**
 * The tests of a Playwright JSON report (from `--list` or a run), one entry per test × project.
 * @param {any} report
 * @returns {Array<{ key: string, project: string, file: string, title: string, status: string, durationMs: number, skipReason: string | null, error: string | null }>}
 */
export function testsOf(report) {
  const out = [];
  const seen = new Map();
  // Top-level suites are files (their title is the file path); nested ones are describe() blocks.
  const walk = (suite, titles, isFile = false) => {
    const here = !isFile && suite.title ? [...titles, suite.title] : titles;
    for (const spec of suite.specs ?? []) {
      for (const test of spec.tests ?? []) {
        const project = test.projectName ?? '';
        const file = (spec.file ?? suite.file ?? '').replace(/\\/g, '/');
        const title = [...here, spec.title].join(' › ');
        let key = `${project}|${file}|${title}`;
        const n = (seen.get(key) ?? 0) + 1;
        seen.set(key, n);
        if (n > 1) key = `${key}#${n}`;
        const results = test.results ?? [];
        const last = results.at(-1);
        const annotations = [...(test.annotations ?? []), ...(last?.annotations ?? [])];
        const skip = annotations.find((a) => a.type === 'skip' || a.type === 'fixme');
        out.push({
          key, project, file, title,
          ...(project === 'node-test' && Object.hasOwn(test, 'nodeCases') ? { cases: test.nodeCases, total: test.nodeTotal, suiteError: test.suiteError } : {}),
          status: results.length ? test.status ?? 'unknown' : 'listed',
          durationMs: results.reduce((ms, r) => ms + (r.duration ?? 0), 0),
          lastStatus: last?.status ?? null,
          skipReason: skip ? (skip.description ?? '').trim() || null : null,
          error: last?.error?.message ?? last?.errors?.[0]?.message ?? null,
        });
      }
    }
    for (const child of suite.suites ?? []) walk(child, here);
  };
  for (const suite of report?.suites ?? []) walk(suite, [], true);
  return out;
}

/**
 * Judges a finished run.
 * @param {{ planned: string[], support?: string[], runId?: string, shards: Array<{ index: number, report: any | null, exitCode?: number | null, setupError?: string | null }>,
 *   inventory?: string[], aborted?: string | null, cleanupFailed?: number[], strictCleanup?: boolean,
 *   skips: 'reason' | 'file', allowedSkips?: Record<string, string>, sourceStart: { hash: string } | null, sourceEnd: { hash: string } | null }} run
 * `support` are the projects (setup, teardown) that run in every shard; their tests are checked per
 * shard instead of against the plan.
 */
export function evaluate({ planned, inventory, aborted, fatalError = null, cleanupFailed = [], strictCleanup = true, support = [], runId, shards, skips, allowedSkips = {}, sourceStart, sourceEnd }) {
  const problems = [];
  const failures = [];
  const warnings = [];
  const counts = { passed: 0, failed: 0, flaky: 0, skipped: 0, missing: 0, unplanned: 0 };
  const skippedTests = [];
  const caseStatuses = new Map();
  const seen = new Map();
  const supportSet = new Set(support);
  if (fatalError) {
    problems.push({ code: fatalError.code || 'PREFLIGHT_FAILED', detail: fatalError.detail });
  }
  for (const shard of shards) {
    if (shard.setupError) problems.push({ code: 'SHARD_SETUP_FAILED', shard: shard.index, detail: shard.setupError });
    else if (shard.cancelled) {
      problems.push({
        code: 'SHARD_SETUP_CANCELLED',
        shard: shard.index,
        detail: shard.cancelledBy ? `cancelled after shard ${shard.cancelledBy} setup failed` : (shard.cancelReason || 'cancelled before setup completed'),
      });
    }
    if (!shard.report) { if (!shard.setupError && !shard.cancelled && !fatalError) problems.push({ code: 'SHARD_NO_REPORT', shard: shard.index }); continue; }
    const meta = shard.report.config?.metadata?.shardstack;
    if (runId && (meta?.runId !== runId || meta?.shard !== shard.index)) {
      problems.push({ code: 'REPORT_MISMATCH', shard: shard.index, detail: `report belongs to run ${meta?.runId ?? '?'} shard ${meta?.shard ?? '?'}` });
      continue;
    }
    for (const t of testsOf(shard.report)) {
      if (supportSet.has(t.project)) {
        if (t.lastStatus === 'interrupted') problems.push({ code: 'TEST_INTERRUPTED', key: t.key, shard: shard.index });
        else if (t.status === 'unexpected') failures.push({ key: t.key, shard: shard.index, error: t.error });
        continue;
      }
      seen.set(t.key, [...(seen.get(t.key) ?? []), { shard: shard.index, test: t }]);
    }
  }
  const plannedSet = new Set(planned);
  for (const key of planned) {
    const runs = seen.get(key) ?? [];
    if (!runs.length) { counts.missing++; problems.push({ code: 'TEST_NOT_RUN', key }); continue; }
    if (runs.length > 1) problems.push({ code: 'TEST_RAN_TWICE', key, detail: `shards ${runs.map((r) => r.shard).join(', ')}` });
    const { shard, test } = runs[0];
    if (test.lastStatus === 'interrupted') { problems.push({ code: 'TEST_INTERRUPTED', key, shard }); continue; }
    if ('cases' in test) {
      if (!Array.isArray(test.cases)) {
        problems.push({ code: 'NODE_INVALID_REPORT', key, shard });
        continue;
      }
      if (test.suiteError) failures.push({ key, shard, error: test.suiteError });
      if (!test.cases.length || (test.total !== undefined && test.total !== test.cases.length)) {
        problems.push({ code: test.cases.length ? 'NODE_COUNT_MISMATCH' : 'NODE_NO_TESTS', key, shard,
          detail: 'check node:test declarations, filters and file attribution' });
      }
      for (const c of test.cases) {
        if (typeof c?.key !== 'string' || !c.key.startsWith(`node-test|${test.file}|case:`) ||
            caseStatuses.has(c.key) || !['passed', 'skipped', 'failed', 'todo'].includes(c.status)) {
          problems.push({ code: 'NODE_INVALID_REPORT', key, shard });
          continue;
        }
        caseStatuses.set(c.key, c.status);
        counts[c.status] = (counts[c.status] ?? 0) + 1;
        if (c.status === 'failed') failures.push({ key: c.key, shard, error: c.error });
        if (c.status !== 'skipped' && c.status !== 'todo') continue;
        const reason = allowedSkips[c.key] || allowedSkips[key] || c.reason;
        skippedTests.push({ key: c.key, status: c.status, shard, reason });
        if (c.status === 'todo') continue;
        const allowed = skips === 'file' ? Object.hasOwn(allowedSkips, c.key) || Object.hasOwn(allowedSkips, key) : Boolean(c.reason);
        if (!allowed) problems.push({ code: 'TEST_SKIPPED_WITHOUT_REASON', key: c.key, shard,
          detail: skips === 'file' ? 'not in shardstack.skips.json' : 'test.skip() has no reason' });
      }
      continue;
    }
    if (test.status === 'expected') counts.passed++;
    else if (test.status === 'flaky') { counts.flaky++; warnings.push({ code: 'TEST_FLAKY', key, shard }); }
    else if (test.status === 'skipped') {
      counts.skipped++;
      const allowed = skips === 'file' ? Object.hasOwn(allowedSkips, key) : Boolean(test.skipReason);
      if (!allowed) problems.push({ code: 'TEST_SKIPPED_WITHOUT_REASON', key, shard, detail: skips === 'file' ? 'not in shardstack.skips.json' : 'test.skip() has no reason' });
    } else if (test.status === 'listed') { counts.missing++; problems.push({ code: 'TEST_NOT_RUN', key, shard }); }
    else { counts.failed++; failures.push({ key, shard, error: test.error }); }
  }
  if (skips === 'file') {
    const available = inventory && new Set(inventory);
    for (const key of Object.keys(allowedSkips)) {
      const t = seen.get(key)?.[0]?.test;
      // Node titles are dynamic. Only the file inventory is known before execution.
      const file = key.match(/^node-test\|([^|]+)\|case:/)?.[1];
      const known = file ? `node-test|${file}|${file}` : key;
      if (available && !available.has(known)) warnings.push({ code: 'STALE_SKIP_ENTRY', key, detail: 'not found in full test inventory' });
      const ran = Array.isArray(t?.cases) ? t.cases.length && !t.cases.some(c => c?.status === 'skipped') : t && t.status !== 'skipped';
      if (ran || (caseStatuses.has(key) && caseStatuses.get(key) !== 'skipped')) warnings.push({ code: 'ALLOWED_SKIP_RAN', key, detail: 'listed in shardstack.skips.json but ran; remove it from the list' });
    }
  }
  for (const key of seen.keys()) if (!plannedSet.has(key)) { counts.unplanned++; problems.push({ code: 'TEST_NOT_PLANNED', key }); }
  // Never report green if a shard's test runner exited non-zero without accounting for it via failures/problems.
  for (const shard of shards) {
    if (shard.setupError || shard.cancelled) continue;
    if (shard.exitCode !== null && shard.exitCode !== undefined && shard.exitCode !== 0) {
      const explained = failures.some((f) => f.shard === shard.index) || problems.some((p) => p.shard === shard.index);
      if (!explained) {
        problems.push({ code: 'SHARD_NONZERO_EXIT', shard: shard.index, detail: `test runner exited with code ${shard.exitCode}` });
      }
    }
  }
  if (sourceStart && sourceEnd && sourceStart.hash !== sourceEnd.hash) {
    problems.push({ code: 'SOURCE_CHANGED', detail: 'files changed while the run was going; the result does not describe one version of the code' });
  } else if ((sourceStart && !sourceEnd) || (!sourceStart && sourceEnd)) {
    problems.push({ code: 'SOURCE_CHANGED', detail: 'files changed while the run was going; the result does not describe one version of the code' });
  }
  for (const shard of cleanupFailed) {
    (strictCleanup ? problems : warnings).push({ code: 'CLEANUP_INCOMPLETE', shard,
      detail: `shard ${shard}: inspect remaining resources and run "npx shardstack clean" before reuse` });
  }
  if (aborted) problems.unshift({ code: 'RUN_ABORTED', detail: aborted });
  const exitCode = problems.length ? 2 : failures.length ? 1 : 0;
  return { ok: exitCode === 0, exitCode, counts, failures, problems, warnings, skippedTests };
}

// Never prune on a rejected run. Ordinary failed tests do not invalidate passed siblings.
export function timingsFrom(run, verdict = evaluate(run)) {
  if (!run.runId || verdict.exitCode === 2) return null;
  const planned = new Set(run.planned);
  const out = {};
  for (const shard of run.shards) {
    for (const t of testsOf(shard.report)) {
      if (planned.has(t.key) && t.status === 'expected' && t.lastStatus === 'passed' &&
          (!t.cases || t.cases.some(c => c.status === 'passed')) &&
          Number.isFinite(t.durationMs) && t.durationMs > 0) out[t.key] = Math.round(t.durationMs);
    }
  }
  return out;
}
