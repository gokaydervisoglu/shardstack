// Reading Playwright/Node/Command JSON reports, classifying diagnostic failure signals without
// hiding test failures, deciding whether a run is green, and extracting trustworthy timing samples
// (including partial retention across healthy sibling shards when another shard loses its report).
import { redactSecrets } from './env.mjs';

export const DIAGNOSTIC_CATEGORIES = Object.freeze([
  'assertion', 'timeout', 'browser', 'network', 'db', 'resource', 'setup', 'unknown',
]);

const DIAGNOSTIC_RULES = [
  // Assertion signals take precedence when explicit test assertion failures are reported.
  {
    category: 'assertion',
    confidence: 'likely',
    possibleInfra: false,
    patterns: [
      { re: /\bAssertionError\b/i, signal: 'AssertionError' },
      { re: /\bexpect\([^)]*\)\.[a-zA-Z]+/i, signal: 'expect()' },
      { re: /\b(?:Expected|Received)\s*:/i, signal: 'Expected/Received mismatch' },
      { re: /\bERR_ASSERTION\b/, signal: 'ERR_ASSERTION' },
    ],
  },
  // Resource exhaustion signals.
  {
    category: 'resource',
    confidence: 'possible',
    possibleInfra: true,
    patterns: [
      { re: /\bENOMEM\b/i, signal: 'ENOMEM' },
      { re: /\bENOSPC\b/i, signal: 'ENOSPC' },
      { re: /\b(?:EMFILE|ENFILE)\b/i, signal: 'EMFILE/ENFILE' },
      { re: /JavaScript heap out of memory/i, signal: 'heap out of memory' },
      { re: /\bEADDRINUSE\b/i, signal: 'EADDRINUSE' },
      { re: /all predefined address pools have been fully subnetted/i, signal: 'docker address pool exhausted' },
    ],
  },
  // Database-specific errors (check before generic network errors so DB port/protocol matches cleanly).
  {
    category: 'db',
    confidence: 'possible',
    possibleInfra: true,
    patterns: [
      { re: /\b(?:ER_ACCESS_DENIED_ERROR|ER_CON_COUNT_ERROR|ER_LOCK_DEADLOCK|ER_LOCK_WAIT_TIMEOUT)\b/, signal: 'MySQL/MariaDB error' },
      { re: /\bToo many connections\b/i, signal: 'Too many connections' },
      { re: /\bPrismaClientInitializationError\b/, signal: 'PrismaClientInitializationError' },
      { re: /\bSQLSTATE\[[0-9A-Z]+\]/i, signal: 'SQLSTATE' },
      { re: /database system is starting up|the database system is not yet accepting connections/i, signal: 'Postgres starting up' },
      { re: /\bPGRST\d{3,4}\b/, signal: 'PostgREST error' },
      { re: /\b(?:ECONNREFUSED|ETIMEDOUT|ECONNRESET)\b.*(?::3306|:5432|:24\d{3}|:33\d{3}|\bmysql\b|\bmariadb\b|\bpostgres\b|\bdatabase\b)/i, signal: 'DB connection error' },
    ],
  },
  // Browser / CDP crash / closed target signals.
  {
    category: 'browser',
    confidence: 'possible',
    possibleInfra: true,
    patterns: [
      { re: /Target page, context or browser has been closed/i, signal: 'browser/page closed' },
      { re: /Browser has been closed/i, signal: 'browser closed' },
      { re: /\b(?:Target crashed|Page crashed)\b/i, signal: 'browser/page crashed' },
      { re: /\bProtocol error\b/i, signal: 'CDP Protocol error' },
      { re: /\bnet::ERR_ABORTED\b/, signal: 'net::ERR_ABORTED' },
    ],
  },
  // Network signals — ALWAYS conservative ('possible', never definitive infrastructure blame).
  {
    category: 'network',
    confidence: 'possible',
    possibleInfra: true,
    patterns: [
      { re: /\bERR_NETWORK_CHANGED\b/, signal: 'ERR_NETWORK_CHANGED' },
      { re: /\bERR_CONNECTION_REFUSED\b/, signal: 'ERR_CONNECTION_REFUSED' },
      { re: /\bERR_CONNECTION_RESET\b/, signal: 'ERR_CONNECTION_RESET' },
      { re: /\bERR_NAME_NOT_RESOLVED\b/, signal: 'ERR_NAME_NOT_RESOLVED' },
      { re: /\bERR_INTERNET_DISCONNECTED\b/, signal: 'ERR_INTERNET_DISCONNECTED' },
      { re: /\bECONNREFUSED\b/, signal: 'ECONNREFUSED' },
      { re: /\bECONNRESET\b/, signal: 'ECONNRESET' },
      { re: /\bENOTFOUND\b/, signal: 'ENOTFOUND' },
      { re: /\bEAI_AGAIN\b/, signal: 'EAI_AGAIN' },
      { re: /\bsocket hang up\b/i, signal: 'socket hang up' },
      { re: /\bfetch failed\b/i, signal: 'fetch failed' },
    ],
  },
  // Timeout signals.
  {
    category: 'timeout',
    confidence: 'possible',
    possibleInfra: false,
    patterns: [
      { re: /\bTest timeout of \d+ms exceeded\b/i, signal: 'test timeout exceeded' },
      { re: /\bTimeoutError\b/i, signal: 'TimeoutError' },
      { re: /\bETIMEDOUT\b/, signal: 'ETIMEDOUT' },
      { re: /\b(?:Navigation|Locator|Action|Wait) timeout\b/i, signal: 'timeout' },
      { re: /\btimed out\b/i, signal: 'timed out' },
    ],
  },
];

/**
 * Classifies a failure message into a non-binding diagnostic category and supporting signal.
 * Never changes exit codes, never triggers retries, and avoids definitive infrastructure blame.
 * @param {string | null | undefined} errorText
 * @param {{ kind?: 'test' | 'setup' }} [context]
 */
export function classifyFailure(errorText, { kind = 'test' } = {}) {
  if (kind === 'setup') {
    const clean = redactSecrets(String(errorText ?? '')).trim();
    // Preserve specific signal when available (e.g. resource/db/network) under setup context.
    for (const rule of DIAGNOSTIC_RULES) {
      if (rule.category === 'assertion') continue;
      for (const { re, signal } of rule.patterns) {
        if (re.test(clean)) return { category: 'setup', confidence: 'likely', signal, possibleInfra: true };
      }
    }
    return { category: 'setup', confidence: 'likely', signal: clean ? 'setup failure' : null, possibleInfra: true };
  }

  const text = redactSecrets(String(errorText ?? '')).trim();
  if (!text) return { category: 'unknown', confidence: 'unknown', signal: null, possibleInfra: false };

  const matched = [];
  for (const rule of DIAGNOSTIC_RULES) {
    for (const { re, signal } of rule.patterns) {
      if (re.test(text)) {
        matched.push({ category: rule.category, confidence: rule.confidence, signal, possibleInfra: rule.possibleInfra });
        break;
      }
    }
  }
  if (!matched.length) return { category: 'unknown', confidence: 'unknown', signal: null, possibleInfra: false };
  // If an explicit assertion failed, keep it as 'assertion' even if message mentions network text.
  const assertion = matched.find((m) => m.category === 'assertion');
  if (assertion) return assertion;
  // If multiple non-assertion categories match ambiguously, pick the first specific match with 'possible' confidence.
  const first = matched[0];
  return matched.length > 1
    ? { category: first.category, confidence: 'possible', signal: matched.map((m) => m.signal).join(', '), possibleInfra: matched.some((m) => m.possibleInfra) }
    : first;
}

/**
 * The tests of a Playwright/Node/Command JSON report (from `--list` or a run), one entry per test × project.
 * Preserves sanitized errors from earlier failed retry attempts (`priorFailures`) so flaky runs keep
 * earlier failures visible even when a retry succeeds.
 * @param {any} report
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
        const rawLastErr = last?.error?.message ?? last?.errors?.[0]?.message ?? null;
        const sanitizedLastErr = rawLastErr ? redactSecrets(String(rawLastErr)) : null;

        // Capture earlier attempt failures (e.g. attempt 1 failed with ERR_NETWORK_CHANGED, attempt 2 passed).
        const priorFailures = [];
        for (let idx = 0; idx < results.length - 1; idx++) {
          const r = results[idx];
          if (!r || r.status === 'passed' || r.status === 'skipped') continue;
          const rawErr = r.error?.message ?? r.errors?.[0]?.message ?? null;
          const sanitized = rawErr ? redactSecrets(String(rawErr)) : null;
          priorFailures.push({
            attempt: idx + 1,
            status: r.status ?? 'failed',
            error: sanitized,
            diagnostic: classifyFailure(sanitized),
          });
        }

        out.push({
          key, project, file, title,
          ...(project === 'node-test' && Object.hasOwn(test, 'nodeCases') ? {
            cases: test.nodeCases,
            total: test.nodeTotal,
            suiteError: test.suiteError,
            timingSource: test.timingSource ?? 'node-top-level-sum',
            topLevelDurationMs: test.topLevelDurationMs ?? null,
            summaryDurationMs: test.summaryDurationMs ?? null,
          } : {}),
          status: results.length ? test.status ?? 'unknown' : 'listed',
          durationMs: results.reduce((ms, r) => ms + (r.duration ?? 0), 0),
          lastStatus: last?.status ?? null,
          skipReason: skip ? (skip.description ?? '').trim() || null : null,
          error: sanitizedLastErr,
          attempts: results.length,
          priorFailures,
        });
      }
    }
    for (const child of suite.suites ?? []) walk(child, here);
  };
  for (const suite of report?.suites ?? []) walk(suite, [], true);
  return out;
}

/**
 * Judges a finished run. Diagnostic failure categories are attached alongside failures and flaky
 * warnings without altering exit codes or hiding test failures.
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
  const diagnosticCounts = Object.fromEntries(DIAGNOSTIC_CATEGORIES.map((c) => [c, 0]));

  const pushFailure = ({ key, shard, error, attempts = 1, priorFailures = [] }) => {
    const cleanErr = error ? redactSecrets(String(error)) : null;
    const diagnostic = classifyFailure(cleanErr, { kind: 'test' });
    diagnosticCounts[diagnostic.category] = (diagnosticCounts[diagnostic.category] ?? 0) + 1;
    failures.push({
      key,
      shard,
      error: cleanErr,
      diagnostic,
      ...(attempts > 1 ? { attempts } : {}),
      ...(priorFailures.length ? { priorFailures } : {}),
    });
  };

  if (fatalError) {
    const diagnostic = classifyFailure(fatalError.detail, { kind: 'setup' });
    diagnosticCounts.setup++;
    problems.push({ code: fatalError.code || 'PREFLIGHT_FAILED', detail: fatalError.detail, diagnostic });
  }
  for (const shard of shards) {
    if (shard.setupError) {
      const diagnostic = classifyFailure(shard.setupError, { kind: 'setup' });
      diagnosticCounts.setup++;
      problems.push({ code: 'SHARD_SETUP_FAILED', shard: shard.index, detail: shard.setupError, diagnostic });
    } else if (shard.cancelled) {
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
        else if (t.status === 'unexpected') pushFailure({ key: t.key, shard: shard.index, error: t.error, attempts: t.attempts, priorFailures: t.priorFailures });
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
      if (test.suiteError) pushFailure({ key, shard, error: test.suiteError });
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
        if (c.status === 'failed') pushFailure({ key: c.key, shard, error: c.error });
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
    else if (test.status === 'flaky') {
      counts.flaky++;
      const priorFailures = test.priorFailures ?? [];
      warnings.push({
        code: 'TEST_FLAKY',
        key,
        shard,
        ...(priorFailures.length ? { priorFailures } : {}),
      });
    } else if (test.status === 'skipped') {
      counts.skipped++;
      const allowed = skips === 'file' ? Object.hasOwn(allowedSkips, key) : Boolean(test.skipReason);
      if (!allowed) problems.push({ code: 'TEST_SKIPPED_WITHOUT_REASON', key, shard, detail: skips === 'file' ? 'not in shardstack.skips.json' : 'test.skip() has no reason' });
    } else if (test.status === 'listed') { counts.missing++; problems.push({ code: 'TEST_NOT_RUN', key, shard }); }
    else {
      counts.failed++;
      pushFailure({ key, shard, error: test.error, attempts: test.attempts, priorFailures: test.priorFailures });
    }
  }
  if (skips === 'file') {
    const available = inventory && new Set(inventory);
    for (const key of Object.keys(allowedSkips)) {
      const t = seen.get(key)?.[0]?.test;
      // Node titles are dynamic. Only the file inventory is known before execution.
      const file = key.match(/^node-test\|([^|]+)\|case:/)?.[1];
      const known = file ? `node-test|${file}|${file}` : key;
      if (available && !available.has(known)) warnings.push({ code: 'STALE_SKIP_ENTRY', key, detail: 'not found in full test inventory' });
      const ran = Array.isArray(t?.cases) ? t.cases.length && !t.cases.some((c) => c?.status === 'skipped') : t && t.status !== 'skipped';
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
  const diagnostics = {
    categories: Object.fromEntries(Object.entries(diagnosticCounts).filter(([, n]) => n > 0)),
    possibleInfraFailures: failures.filter((f) => f.diagnostic?.possibleInfra).length,
  };
  return { ok: exitCode === 0, exitCode, counts, failures, problems, warnings, skippedTests, diagnostics };
}

const GLOBAL_TIMING_BLOCKERS = new Set([
  'RUN_ABORTED', 'SOURCE_CHANGED', 'PREFLIGHT_FAILED', 'PORT_CONFLICT', 'NETWORK_POOL_EXHAUSTED', 'SCHEDULER_TIMEOUT',
]);
const SHARD_TIMING_BLOCKERS = new Set([
  'REPORT_MISMATCH', 'NODE_INVALID_REPORT', 'NODE_COUNT_MISMATCH', 'NODE_NO_TESTS', 'SHARD_NONZERO_EXIT', 'SHARD_SETUP_FAILED', 'SHARD_SETUP_CANCELLED',
]);

/**
 * Extracts independently trustworthy timing measurements from a run (#17, #25, #26).
 * - Globally blocks timing updates on missing runId, abort, source drift, or pre-shard fatal errors.
 * - Rejects duplicate keys (`TEST_RAN_TWICE`) and shards with integrity/attribution problems
 *   (`REPORT_MISMATCH`, `NODE_INVALID_REPORT`, `TEST_NOT_PLANNED`, etc.).
 * - Retains verified passing sibling measurements even when another shard lost its report
 *   (`exitCode === 2` partial coverage), setting `prune: false` so prior history for absent,
 *   failed, interrupted or filtered keys is NEVER pruned against a partial inventory.
 */
export function extractTimings(run, verdict = evaluate(run)) {
  if (!run.runId) {
    return { timings: null, sources: {}, accepted: 0, rejected: 0, prune: false, reason: 'missing runId' };
  }
  const globalBlocker = verdict.problems.find((p) => GLOBAL_TIMING_BLOCKERS.has(p.code));
  if (run.aborted || globalBlocker) {
    return {
      timings: null,
      sources: {},
      accepted: 0,
      rejected: (run.planned ?? []).length,
      prune: false,
      reason: globalBlocker ? globalBlocker.code : 'RUN_ABORTED',
    };
  }

  const planned = new Set(run.planned ?? []);
  const supportSet = new Set(run.support ?? []);
  const duplicateKeys = new Set(verdict.problems.filter((p) => p.code === 'TEST_RAN_TWICE').map((p) => p.key));
  const blockedShards = new Set(verdict.problems.filter((p) => SHARD_TIMING_BLOCKERS.has(p.code) && p.shard != null).map((p) => p.shard));

  // Count duplicate shard indices as ambiguous/misattributed.
  const shardIndexCounts = new Map();
  for (const shard of run.shards ?? []) {
    shardIndexCounts.set(shard.index, (shardIndexCounts.get(shard.index) ?? 0) + 1);
  }
  for (const [idx, n] of shardIndexCounts) if (n > 1) blockedShards.add(idx);

  const out = {};
  const sources = {};
  let accepted = 0;
  let rejected = 0;

  for (const shard of run.shards ?? []) {
    if (!shard.report || shard.setupError || shard.cancelled || blockedShards.has(shard.index)) {
      rejected++;
      continue;
    }
    const meta = shard.report.config?.metadata?.shardstack;
    if (meta?.runId !== run.runId || meta?.shard !== shard.index) {
      rejected++;
      continue;
    }
    const tests = testsOf(shard.report).filter((t) => !supportSet.has(t.project));
    // Reject the entire shard if it ran any unplanned test (misattribution risk).
    if (tests.some((t) => !planned.has(t.key))) {
      rejected += tests.length || 1;
      continue;
    }
    for (const t of tests) {
      if (duplicateKeys.has(t.key)) { rejected++; continue; }
      const nodeValid = !('cases' in t) || (
        Array.isArray(t.cases) &&
        t.cases.length > 0 &&
        !t.suiteError &&
        (t.total === undefined || t.total === t.cases.length) &&
        t.cases.some((c) => c?.status === 'passed')
      );
      if (t.status === 'expected' && t.lastStatus === 'passed' && nodeValid && Number.isFinite(t.durationMs) && t.durationMs > 0) {
        out[t.key] = Math.round(t.durationMs);
        sources[t.key] = t.timingSource ?? (t.project === 'command' ? 'command' : 'playwright');
        accepted++;
      } else {
        rejected++;
      }
    }
  }

  // Only prune removed keys on a complete, non-partial run (exitCode !== 2).
  const prune = verdict.exitCode !== 2;
  if (!accepted && verdict.exitCode === 2) {
    return { timings: null, sources: {}, accepted: 0, rejected, prune: false, reason: 'no trustworthy samples' };
  }
  return {
    timings: out,
    sources,
    accepted,
    rejected,
    prune,
    reason: prune ? null : 'partial_retention',
  };
}

/** Backwards-compatible wrapper returning the map of accepted timings or `null` when rejected. */
export function timingsFrom(run, verdict = evaluate(run)) {
  return extractTimings(run, verdict).timings;
}
