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
 *   skips: 'reason' | 'file', allowedSkips?: Record<string, string>, sourceStart: { hash: string } | null, sourceEnd: { hash: string } | null }} run
 * `support` are the projects (setup, teardown) that run in every shard; their tests are checked per
 * shard instead of against the plan.
 */
export function evaluate({ planned, support = [], runId, shards, skips, allowedSkips = {}, sourceStart, sourceEnd }) {
  const problems = [];
  const failures = [];
  const warnings = [];
  const counts = { passed: 0, failed: 0, flaky: 0, skipped: 0, missing: 0, unplanned: 0 };
  const seen = new Map();
  const supportSet = new Set(support);
  for (const shard of shards) {
    if (shard.setupError) problems.push({ code: 'SHARD_SETUP_FAILED', shard: shard.index, detail: shard.setupError });
    if (!shard.report) { if (!shard.setupError) problems.push({ code: 'SHARD_NO_REPORT', shard: shard.index }); continue; }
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
    for (const key of Object.keys(allowedSkips)) {
      const t = seen.get(key)?.[0]?.test;
      if (t && t.status !== 'skipped') warnings.push({ code: 'ALLOWED_SKIP_RAN', key, detail: 'listed in shardstack.skips.json but ran; remove it from the list' });
    }
  }
  for (const key of seen.keys()) if (!plannedSet.has(key)) { counts.unplanned++; problems.push({ code: 'TEST_NOT_PLANNED', key }); }
  // Never report green if a shard's test runner exited non-zero without accounting for it via failures/problems.
  for (const shard of shards) {
    if (shard.setupError) continue;
    if (shard.exitCode !== null && shard.exitCode !== undefined && shard.exitCode !== 0) {
      const explained = failures.some((f) => f.shard === shard.index) || problems.some((p) => p.shard === shard.index);
      if (!explained) {
        problems.push({ code: 'SHARD_NONZERO_EXIT', shard: shard.index, detail: `test runner exited with code ${shard.exitCode}` });
      }
    }
  }
  if (sourceStart && sourceEnd && sourceStart.hash !== sourceEnd.hash) problems.push({ code: 'SOURCE_CHANGED', detail: 'files changed while the run was going; the result does not describe one version of the code' });
  const exitCode = problems.length ? 2 : failures.length ? 1 : 0;
  return { ok: exitCode === 0, exitCode, counts, failures, problems, warnings };
}

/** Recorded durations of the passed tests of a run, by test key. */
export function timingsFrom(shards) {
  const out = {};
  for (const shard of shards) {
    if (!shard.report) continue;
    for (const t of testsOf(shard.report)) if (t.status === 'expected' && t.durationMs > 0) out[t.key] = Math.round(t.durationMs);
  }
  return out;
}
