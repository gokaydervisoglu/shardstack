// Transport-agnostic framed NDJSON protocol, immutable DistributedPlan, strict P0 distributed
// result acceptance boundary, and clock-skew-safe phase metrics aggregation (#11).
import { createHash, randomBytes } from 'node:crypto';
import { redactSecrets } from '../env.mjs';
import { SHARD_PHASES } from '../metrics.mjs';
import { testsOf } from '../report.mjs';

export const PROTOCOL_VERSION = 1;
export const DEFAULT_MAX_LINE_BYTES = 32 * 1024 * 1024;

const isPlainObject = (v) => v !== null && typeof v === 'object' && !Array.isArray(v);

function canonicalJson(value) {
  if (value === null || value === undefined || typeof value !== 'object') return JSON.stringify(value ?? null);
  if (Array.isArray(value)) return `[${value.map(canonicalJson).join(',')}]`;
  const keys = Object.keys(value).sort();
  return `{${keys.map((k) => `${JSON.stringify(k)}:${canonicalJson(value[k])}`).join(',')}}`;
}

/**
 * Framed NDJSON channel over arbitrary Node readable/writable streams.
 * Buffers raw bytes until `\n` (0x0a) so split multibyte UTF-8 characters are never corrupted,
 * enforces `maxLineBytes` on raw bytes before decoding, and never crashes on malformed JSON frames.
 */
export function createNdjsonChannel(readable, writable, {
  maxLineBytes = DEFAULT_MAX_LINE_BYTES,
  onMessage = () => {},
  onError = () => {},
  onClose = () => {},
} = {}) {
  let buf = Buffer.alloc(0);
  let closed = false;

  const fail = (err) => {
    if (closed) return;
    closed = true;
    onError(err);
    onClose(err);
  };

  const onData = (chunk) => {
    if (closed) return;
    const bytes = Buffer.isBuffer(chunk) ? chunk : Buffer.from(String(chunk), 'utf8');
    buf = buf.length ? Buffer.concat([buf, bytes]) : bytes;
    let idx;
    while ((idx = buf.indexOf(0x0a)) !== -1) {
      if (idx > maxLineBytes) {
        fail(new Error(`NDJSON frame exceeded maxLineBytes (${maxLineBytes})`));
        return;
      }
      const end = idx > 0 && buf[idx - 1] === 0x0d ? idx - 1 : idx;
      const lineBuf = buf.subarray(0, end);
      buf = buf.subarray(idx + 1);
      if (!lineBuf.length) continue;
      const line = lineBuf.toString('utf8');
      if (!line.trim()) continue;
      let msg;
      try { msg = JSON.parse(line); }
      catch (err) {
        fail(new Error(`Invalid NDJSON frame: ${err.message}`));
        return;
      }
      if (!isPlainObject(msg) || typeof msg.type !== 'string') {
        fail(new Error('NDJSON frame must be an object with a string "type" field'));
        return;
      }
      onMessage(msg);
      if (closed) return;
    }
    if (buf.length > maxLineBytes) {
      fail(new Error(`NDJSON frame exceeded maxLineBytes (${maxLineBytes})`));
    }
  };

  const onEnd = () => {
    if (closed) return;
    closed = true;
    if (buf.length && buf.toString('utf8').trim()) {
      onError(new Error('NDJSON stream ended with truncated frame'));
    }
    onClose(null);
  };

  readable.on('data', onData);
  readable.on('end', onEnd);
  readable.on('error', (err) => fail(err));
  writable.on?.('error', () => { /* handled via close / send return */ });

  return {
    send(msg) {
      if (closed || writable.destroyed || writable.writableEnded) return false;
      try {
        writable.write(`${JSON.stringify({ v: PROTOCOL_VERSION, ...msg })}\n`);
        return true;
      } catch {
        return false;
      }
    },
    close() {
      if (closed) return;
      closed = true;
      readable.off('data', onData);
      readable.off('end', onEnd);
      try { writable.end?.(); } catch { /* ignore */ }
      onClose(null);
    },
    isClosed() { return closed; },
  };
}

export function hashInventory(testKeys, support = [], { supportTests = [], supportByProject = null } = {}) {
  const payload = {
    tests: [...new Set(testKeys)].sort(),
    support: [...new Set(support)].sort(),
    ...(Array.isArray(supportTests) && supportTests.length ? { supportTests: [...new Set(supportTests)].sort() } : {}),
    ...(supportByProject && typeof supportByProject === 'object' ? { supportByProject } : {}),
  };
  return createHash('sha256').update(canonicalJson(payload)).digest('hex');
}

/**
 * Projects a minimal, redacted runner report suitable for transport from worker to coordinator.
 * Strips arbitrary config, env, attachments, and stdout/stderr while keeping only acceptance fields.
 */
export function projectMinimalReport(report, runnerType, secrets = []) {
  if (!isPlainObject(report)) return null;
  const redact = (val) => (val == null ? null : redactSecrets(String(val), secrets));
  const cleanAnnotations = (arr) => (Array.isArray(arr)
    ? arr
      .filter(isPlainObject)
      .map((a) => ({
        type: typeof a.type === 'string' ? a.type : '',
        ...(a.description != null ? { description: redact(a.description) } : {}),
      }))
    : []);
  const projectSuite = (suite) => {
    if (!isPlainObject(suite)) return suite;
    const out = {
      title: typeof suite.title === 'string' ? redact(suite.title) : '',
      file: typeof suite.file === 'string' ? suite.file : '',
    };
    if (Array.isArray(suite.specs)) {
      out.specs = suite.specs.map((spec) => {
        if (!isPlainObject(spec)) return spec;
        const specOut = {
          title: typeof spec.title === 'string' ? redact(spec.title) : '',
          file: typeof spec.file === 'string' ? spec.file : '',
        };
        if (Array.isArray(spec.tests)) {
          specOut.tests = spec.tests.map((test) => {
            if (!isPlainObject(test)) return test;
            const tOut = {
              projectName: typeof test.projectName === 'string' ? test.projectName : '',
              status: typeof test.status === 'string' ? test.status : '',
              ...(typeof test.expectedStatus === 'string' ? { expectedStatus: test.expectedStatus } : {}),
              annotations: cleanAnnotations(test.annotations),
              results: Array.isArray(test.results)
                ? test.results.map((r) => {
                  if (!isPlainObject(r)) return r;
                  const rOut = {
                    duration: Number.isFinite(r.duration) ? r.duration : 0,
                    status: typeof r.status === 'string' ? r.status : '',
                    annotations: cleanAnnotations(r.annotations),
                  };
                  if (isPlainObject(r.error) && r.error.message != null) {
                    rOut.error = { message: redact(r.error.message) };
                  }
                  if (Array.isArray(r.errors) && r.errors.length) {
                    rOut.errors = r.errors.map((e) => ({ message: redact(isPlainObject(e) ? e.message : e) }));
                  }
                  return rOut;
                })
                : test.results,
            };
            if (runnerType === 'node-test' && Object.hasOwn(test, 'nodeCases')) {
              tOut.nodeCases = Array.isArray(test.nodeCases)
                ? test.nodeCases.map((c) => {
                  if (!isPlainObject(c)) return c;
                  const caseIdx = typeof c.key === 'string' ? c.key.indexOf('|case:') : -1;
                  const safeKey = caseIdx !== -1
                    ? `${c.key.slice(0, caseIdx + 6)}${redact(c.key.slice(caseIdx + 6))}`
                    : (typeof c.key === 'string' ? redact(c.key) : c.key);
                  return {
                    key: safeKey,
                    status: c.status,
                    ...(c.reason != null ? { reason: redact(c.reason) } : {}),
                    ...(c.error != null ? { error: redact(c.error) } : {}),
                  };
                })
                : test.nodeCases;
              if (test.nodeTotal !== undefined) tOut.nodeTotal = test.nodeTotal;
              if (test.suiteError != null) tOut.suiteError = redact(test.suiteError);
              if (test.timingSource !== undefined) tOut.timingSource = test.timingSource;
              if (test.topLevelDurationMs !== undefined) tOut.topLevelDurationMs = test.topLevelDurationMs;
              if (test.summaryDurationMs !== undefined) tOut.summaryDurationMs = test.summaryDurationMs;
            }
            return tOut;
          });
        } else if (spec.tests !== undefined) {
          specOut.tests = spec.tests;
        }
        return specOut;
      });
    } else if (suite.specs !== undefined) {
      out.specs = suite.specs;
    }
    if (Array.isArray(suite.suites)) out.suites = suite.suites.map(projectSuite);
    else if (suite.suites !== undefined) out.suites = suite.suites;
    return out;
  };
  const metaRaw = report.config?.metadata?.shardstack;
  const meta = isPlainObject(metaRaw)
    ? {
      ...(metaRaw.mode !== undefined ? { mode: metaRaw.mode } : {}),
      ...(metaRaw.runId !== undefined ? { runId: metaRaw.runId } : {}),
      ...(metaRaw.shard !== undefined ? { shard: metaRaw.shard } : {}),
      ...(metaRaw.total !== undefined ? { total: metaRaw.total } : {}),
    }
    : undefined;
  return {
    config: { metadata: { shardstack: meta } },
    ...(Array.isArray(report.errors) ? { errors: report.errors.map((e) => ({ message: redact(isPlainObject(e) ? e.message : e) })) } : {}),
    suites: Array.isArray(report.suites) ? report.suites.map(projectSuite) : report.suites,
  };
}

/**
 * Validates complete nested runner report schema before `testsOf()` runs.
 * Returns `{ ok: true }` or `{ ok: false, code, detail }`.
 */
export function validateRunnerReportStructure(report, runnerType, supportSet = new Set()) {
  if (!isPlainObject(report)) {
    return { ok: false, code: 'RUNNER_INVALID_REPORT', detail: 'report must be a JSON object' };
  }
  if (!Array.isArray(report.suites)) {
    return { ok: false, code: 'RUNNER_INVALID_REPORT', detail: 'report.suites must be an array' };
  }
  if (report.errors !== undefined && !Array.isArray(report.errors)) {
    return { ok: false, code: 'RUNNER_INVALID_REPORT', detail: 'report.errors must be an array' };
  }

  const walkSuite = (suite) => {
    if (!isPlainObject(suite)) return 'suite entry must be an object';
    if (suite.specs !== undefined && !Array.isArray(suite.specs)) return 'suite.specs must be an array';
    if (suite.suites !== undefined && !Array.isArray(suite.suites)) return 'suite.suites must be an array';
    for (const spec of suite.specs ?? []) {
      if (!isPlainObject(spec)) return 'spec entry must be an object';
      if (spec.tests !== undefined && !Array.isArray(spec.tests)) return 'spec.tests must be an array';
      for (const test of spec.tests ?? []) {
        if (!isPlainObject(test)) return 'test entry must be an object';
        if (test.annotations !== undefined && !Array.isArray(test.annotations)) return 'test.annotations must be an array';
        if (!Array.isArray(test.results)) return 'test.results must be an array';
        for (const r of test.results) {
          if (!isPlainObject(r)) return 'result entry must be an object';
          if (typeof r.status !== 'string' || !r.status) return 'result.status must be a non-empty string';
          if (r.annotations !== undefined && !Array.isArray(r.annotations)) return 'result.annotations must be an array';
        }
        const project = typeof test.projectName === 'string' ? test.projectName : '';
        const isSupport = supportSet.has(project);
        if (!test.results.length) {
          if (isSupport && runnerType === 'playwright' && test.status === 'listed') continue;
          return `test entry in project "${project}" has empty results array`;
        }
        const lastStatus = test.results.at(-1)?.status ?? null;
        if (runnerType === 'node-test' && !isSupport) {
          if (test.status !== 'expected' && test.status !== 'unexpected') {
            return `node-test test entry has invalid status "${String(test.status)}"`;
          }
          if (!Array.isArray(test.nodeCases)) return 'node-test report is missing nodeCases array';
          if (test.nodeCases.some((c) => !isPlainObject(c))) return 'nodeCases entries must be objects';
          if (test.nodeCases.length > 0) {
            const hasCaseFailure = Boolean(test.suiteError) || test.nodeCases.some((c) => c?.status === 'failed');
            if (hasCaseFailure) {
              if (test.status !== 'unexpected' || lastStatus !== 'failed') {
                return `node-test failure contradicts file status "${test.status}" / lastStatus "${lastStatus}"`;
              }
            } else if (test.status !== 'expected' || lastStatus !== 'passed') {
              return `node-test non-failing cases contradict file status "${test.status}" / lastStatus "${lastStatus}"`;
            }
          }
        } else if (runnerType === 'playwright') {
          if (typeof lastStatus !== 'string' || !lastStatus) return 'playwright result is missing terminal lastStatus';
          if (!['expected', 'unexpected', 'flaky', 'skipped'].includes(test.status)) {
            return `playwright test entry has invalid status "${String(test.status)}"`;
          }
          const expectedStatus = typeof test.expectedStatus === 'string' ? test.expectedStatus : null;
          const hasFailAnn = [...(test.annotations ?? []), ...(test.results.at(-1)?.annotations ?? [])].some((a) => a?.type === 'fail');
          const expectsFailure = expectedStatus === 'failed' || hasFailAnn;
          if (test.status === 'listed') return 'playwright test entry remained in listed state';
          if (test.status === 'expected') {
            if (expectsFailure) {
              if (lastStatus !== 'failed' && lastStatus !== 'timedOut') {
                return `playwright expected-failure status "expected" contradicts lastStatus "${lastStatus}"`;
              }
            } else if (lastStatus !== 'passed') {
              return `playwright status "expected" contradicts lastStatus "${lastStatus}"`;
            }
          }
          if (test.status === 'flaky') {
            if (expectsFailure) {
              if (lastStatus !== 'failed' && lastStatus !== 'timedOut') {
                return `playwright expected-failure status "flaky" contradicts lastStatus "${lastStatus}"`;
              }
            } else if (lastStatus !== 'passed') {
              return `playwright status "flaky" contradicts lastStatus "${lastStatus}"`;
            }
          }
          if (test.status === 'skipped' && lastStatus !== 'skipped') {
            return `playwright status "skipped" contradicts lastStatus "${lastStatus}"`;
          }
          if (test.status === 'unexpected') {
            if (expectsFailure) {
              if (lastStatus === 'skipped' || lastStatus === 'failed') {
                return `playwright expected-failure status "unexpected" contradicts lastStatus "${lastStatus}"`;
              }
            } else if (lastStatus === 'passed' || lastStatus === 'skipped') {
              return `playwright status "unexpected" contradicts lastStatus "${lastStatus}"`;
            }
          }
        }
      }
    }
    for (const child of suite.suites ?? []) {
      const err = walkSuite(child);
      if (err) return err;
    }
    return null;
  };

  for (const suite of report.suites) {
    const err = walkSuite(suite);
    if (err) {
      const code = runnerType === 'node-test' && (err.includes('nodeCases') || err.startsWith('node-test ')) ? 'NODE_INVALID_REPORT' : 'RUNNER_INVALID_REPORT';
      return { ok: false, code, detail: err };
    }
  }
  return { ok: true };
}

/**
 * Builds an immutable `DistributedPlan` carrying `planHash`, per-shard `attemptId`, global shard
 * indices, worker-local `slotIndex`, and exact assigned test key sets.
 */
export function createDistributedPlan({
  runId,
  provider,
  runner,
  parity,
  inventory,
  planned,
  support = [],
  supportTests = [],
  supportByProject = null,
  skips = 'reason',
  allowedSkips = {},
  shardAssignments,
}) {
  const shards = shardAssignments.map((s) => ({
    index: s.index,
    slotIndex: s.slotIndex,
    workerId: s.workerId,
    attemptId: s.attemptId ?? randomBytes(8).toString('hex'),
    ms: s.ms ?? 0,
    groups: s.groups.map((g) => ({ project: g.project, file: g.file })),
    tests: [...s.tests].sort(),
  }));
  const sortedSupportTests = [...new Set(supportTests)].sort();
  const coreForHash = {
    schemaVersion: 1,
    runId,
    provider,
    runner,
    commit: parity?.git?.head ?? null,
    configHash: parity?.effectiveConfigHash ?? null,
    planned: [...planned].sort(),
    support: [...support].sort(),
    ...(sortedSupportTests.length ? { supportTests: sortedSupportTests } : {}),
    ...(supportByProject && typeof supportByProject === 'object' ? { supportByProject } : {}),
    skips,
    assignments: shards.map((s) => ({
      index: s.index,
      slotIndex: s.slotIndex,
      workerId: s.workerId,
      attemptId: s.attemptId,
      tests: s.tests,
    })),
  };
  const planHash = createHash('sha256').update(canonicalJson(coreForHash)).digest('hex');
  const byWorker = new Map();
  const byIndex = new Map();
  for (const s of shards) {
    byIndex.set(s.index, s);
    if (!byWorker.has(s.workerId)) byWorker.set(s.workerId, []);
    byWorker.get(s.workerId).push(s);
  }
  return {
    schemaVersion: 1,
    runId,
    planHash,
    provider,
    runner,
    parity,
    inventory: [...inventory],
    planned: [...planned],
    support: [...support],
    supportTests: sortedSupportTests,
    supportByProject: supportByProject && typeof supportByProject === 'object' ? { ...supportByProject } : null,
    skips,
    allowedSkips: { ...allowedSkips },
    shards,
    byWorker,
    byIndex,
  };
}

/**
 * Strict P0 distributed acceptance boundary executed BEFORE `evaluate()` (#11).
 * Rejects swapped assignments, duplicate/foreign/missing shard results, malformed runner reports,
 * skipped required Playwright support projects, omitted `nodeCases`, `exitCode: null`, top-level
 * Playwright errors, worker aborts/fatal errors/invalid terminal `RUN_DONE`, coordinator or worker
 * source drift, and unconfirmed/incomplete cleanup (ALWAYS exit code 2 regardless of `strictCleanup: false`).
 *
 * @param {ReturnType<typeof createDistributedPlan>} plan
 * @param {Array<Record<string, any>>} envelopes
 * @param {Map<string, Record<string, any>>} workerStates
 * @param {{ coordSourceAfter?: any }} [options]
 */
export function acceptDistributedResults(plan, envelopes = [], workerStates = new Map(), { coordSourceAfter = null } = {}) {
  const supportSet = new Set(plan.support ?? []);
  const extraProblems = [];
  const cleanupFailedSet = new Set();
  const envelopesByShard = new Map();
  const trustworthyTimingShardIndices = new Set();

  const pushProblem = (prob) => {
    extraProblems.push(prob.detail != null ? { ...prob, detail: redactSecrets(String(prob.detail)) } : prob);
  };

  // 0. Verify coordinator source remained clean & unchanged (when provided).
  let coordSourceBad = false;
  if (coordSourceAfter !== null && coordSourceAfter !== undefined) {
    const sameHead = typeof coordSourceAfter.head === 'string' && coordSourceAfter.head === plan.parity?.git?.head;
    if (coordSourceAfter.isGit !== true || coordSourceAfter.clean !== true || !sameHead) {
      coordSourceBad = true;
      pushProblem({
        code: 'SOURCE_CHANGED',
        detail: 'coordinator source changed or became dirty during run',
      });
    }
  }

  // 1. Validate envelope identity and catch unexpected/duplicate shard results.
  for (const env of envelopes ?? []) {
    if (!isPlainObject(env)) {
      pushProblem({ code: 'DISTRIBUTED_ENVELOPE_INVALID', detail: 'malformed shard result envelope' });
      continue;
    }
    const idx = env.shardIndex;
    const expected = plan.byIndex.get(idx);
    if (!expected) {
      pushProblem({ code: 'DISTRIBUTED_ENVELOPE_INVALID', shard: idx, detail: `unexpected shard index ${idx}` });
      continue;
    }
    if (env.runId !== plan.runId || env.planHash !== plan.planHash || env.workerId !== expected.workerId || env.attemptId !== expected.attemptId) {
      pushProblem({
        code: 'DISTRIBUTED_ENVELOPE_INVALID',
        shard: idx,
        detail: `identity mismatch for shard ${idx} (worker/run/plan/attempt)`,
      });
      continue;
    }
    if (envelopesByShard.has(idx)) {
      pushProblem({ code: 'DUPLICATE_SHARD_RESULT', shard: idx, detail: `duplicate terminal result for shard ${idx}` });
      envelopesByShard.set(idx, { __duplicate: true });
      continue;
    }
    envelopesByShard.set(idx, env);
  }

  // 2. Verify worker-level terminal RUN_DONE, source cleanliness, aborts/fatal errors & cleanup.
  const workersWithBadSource = new Set();
  const trustworthyWorkers = new Set();
  for (const [workerId, workerShards] of plan.byWorker.entries()) {
    const ws = workerStates.get(workerId) ?? {};
    const hasExplicitDoneFlag = Object.hasOwn(ws, 'receivedDone');
    const receivedDone = hasExplicitDoneFlag ? Boolean(ws.receivedDone) : !ws.disconnected;
    let workerProblem = false;

    if (ws.duplicateDone) {
      workerProblem = true;
      pushProblem({ code: 'DUPLICATE_WORKER_DONE', detail: `worker "${workerId}" sent duplicate RUN_DONE frames` });
    }
    if (ws.invalidDone) {
      workerProblem = true;
      pushProblem({ code: 'DISTRIBUTED_ENVELOPE_INVALID', detail: `worker "${workerId}" sent invalid RUN_DONE: ${ws.invalidDone}` });
    }
    if (!receivedDone && !ws.disconnected) {
      workerProblem = true;
      pushProblem({ code: 'WORKER_NO_DONE', detail: `worker "${workerId}" ended without terminal RUN_DONE confirmation` });
    }
    if (ws.aborted) {
      workerProblem = true;
      pushProblem({ code: 'WORKER_ABORTED', detail: `worker "${workerId}" aborted: ${ws.aborted}` });
    }
    if (ws.fatalError) {
      workerProblem = true;
      const errMsg = typeof ws.fatalError === 'string' ? ws.fatalError : (ws.fatalError.detail || ws.fatalError.code || 'worker fatal error');
      pushProblem({ code: 'WORKER_FATAL_ERROR', detail: `worker "${workerId}" fatal error: ${errMsg}` });
    }
    const assignedIndices = new Set(workerShards.map((s) => s.index));
    if (ws.cleanupFailed !== undefined) {
      const validList = Array.isArray(ws.cleanupFailed) && ws.cleanupFailed.every((x) => Number.isInteger(x) && assignedIndices.has(x));
      if (!validList) {
        workerProblem = true;
        pushProblem({ code: 'DISTRIBUTED_ENVELOPE_INVALID', detail: `worker "${workerId}" sent malformed cleanupFailed indices` });
        for (const s of workerShards) cleanupFailedSet.add(s.index);
      } else {
        for (const badIdx of ws.cleanupFailed) {
          cleanupFailedSet.add(badIdx);
          workerProblem = true;
        }
        if (ws.cleanupStatus === 'confirmed' && ws.cleanupFailed.length > 0) {
          workerProblem = true;
          pushProblem({ code: 'DISTRIBUTED_ENVELOPE_INVALID', detail: `worker "${workerId}" reported cleanupStatus "confirmed" with non-empty cleanupFailed` });
        }
      }
    }
    const validCleanupEnum = ['confirmed', 'incomplete', 'unknown'].includes(ws.cleanupStatus);
    if (receivedDone && !validCleanupEnum) {
      workerProblem = true;
      pushProblem({ code: 'DISTRIBUTED_ENVELOPE_INVALID', detail: `worker "${workerId}" sent unrecognized cleanupStatus "${String(ws.cleanupStatus)}"` });
      for (const s of workerShards) cleanupFailedSet.add(s.index);
    }
    const validWorkerCleanup = ws.cleanupStatus === 'confirmed' && !(Array.isArray(ws.cleanupFailed) && ws.cleanupFailed.length > 0);
    if (receivedDone && !validWorkerCleanup) {
      workerProblem = true;
      for (const s of workerShards) {
        cleanupFailedSet.add(s.index);
      }
    }

    if (receivedDone) {
      const sa = ws.sourceAfter;
      const sameHead = sa && typeof sa.head === 'string' && sa.head === plan.parity?.git?.head;
      if (!sa || sa.isGit !== true || sa.clean !== true || !sameHead) {
        workersWithBadSource.add(workerId);
        workerProblem = true;
        pushProblem({
          code: 'WORKER_SOURCE_CHANGED',
          workerId,
          detail: sa
            ? `worker "${workerId}" source changed or became dirty during run`
            : `worker "${workerId}" omitted final sourceAfter verification`,
        });
      }
    } else if (ws.sourceAfter) {
      const sameHead = typeof ws.sourceAfter.head === 'string' && ws.sourceAfter.head === plan.parity?.git?.head;
      if (ws.sourceAfter.isGit !== true || ws.sourceAfter.clean !== true || !sameHead) {
        workersWithBadSource.add(workerId);
        workerProblem = true;
        pushProblem({
          code: 'WORKER_SOURCE_CHANGED',
          workerId,
          detail: `worker "${workerId}" source changed or became dirty during run`,
        });
      }
    }

    if (!coordSourceBad && receivedDone && !ws.disconnected && !workerProblem && validWorkerCleanup && !workersWithBadSource.has(workerId)) {
      trustworthyWorkers.add(workerId);
    }
  }

  // 3. Evaluate every EXPECTED global shard (never derive shard set from received envelopes!).
  const acceptedShards = [];
  for (const expected of plan.shards) {
    const ws = workerStates.get(expected.workerId) ?? {};
    const env = envelopesByShard.get(expected.index);

    if (!env) {
      const code = ws.disconnected ? 'WORKER_DISCONNECTED' : 'SHARD_MISSING_RESULT';
      const detail = ws.disconnected
        ? `worker "${expected.workerId}" disconnected${ws.disconnectReason ? `: ${ws.disconnectReason}` : ''}`
        : `no terminal result received from worker "${expected.workerId}"`;
      pushProblem({ code, shard: expected.index, detail });
      pushProblem({
        code: 'CLEANUP_UNCONFIRMED',
        shard: expected.index,
        detail: `worker "${expected.workerId}" did not confirm cleanup for shard ${expected.index}`,
      });
      cleanupFailedSet.add(expected.index);
      acceptedShards.push({
        index: expected.index,
        report: null,
        exitCode: null,
        setupError: null,
        cancelled: true,
        cancelReason: redactSecrets(detail),
      });
      continue;
    }

    if (env.__duplicate) {
      acceptedShards.push({
        index: expected.index,
        report: null,
        exitCode: null,
        setupError: `duplicate terminal result for shard ${expected.index}`,
        cancelled: false,
      });
      continue;
    }

    // Mandatory cleanup check (ALWAYS blocking, ignoring strictCleanup: false).
    const workerCleanupFailedList = Array.isArray(ws.cleanupFailed) && ws.cleanupFailed.includes(expected.index);
    const effectiveCleanup = (env.cleanupStatus === 'confirmed' && ws.cleanupStatus === 'confirmed' && !workerCleanupFailedList)
      ? 'confirmed'
      : (env.cleanupStatus === 'incomplete' || ws.cleanupStatus === 'incomplete' || workerCleanupFailedList)
        ? 'incomplete'
        : 'unknown';
    if (effectiveCleanup !== 'confirmed') {
      cleanupFailedSet.add(expected.index);
      pushProblem({
        code: effectiveCleanup === 'incomplete' ? 'CLEANUP_INCOMPLETE' : 'CLEANUP_UNCONFIRMED',
        shard: expected.index,
        detail: `worker "${expected.workerId}" cleanup is ${effectiveCleanup} for shard ${expected.index}`,
      });
    }

    const shardEntry = {
      index: expected.index,
      workerId: expected.workerId,
      report: env.report ?? null,
      exitCode: env.exitCode ?? null,
      setupError: env.setupError ? redactSecrets(String(env.setupError)) : null,
      cancelled: Boolean(env.cancelled),
      cancelledBy: env.cancelledBy ?? null,
    };

    if (env.setupError || env.cancelled) {
      acceptedShards.push({ ...shardEntry, report: null });
      continue;
    }

    // Require valid integer exitCode when the shard completed execution.
    if (!Number.isInteger(env.exitCode)) {
      pushProblem({
        code: 'SHARD_MISSING_EXIT_CODE',
        shard: expected.index,
        detail: `worker "${expected.workerId}" returned missing/invalid exit code (${String(env.exitCode)})`,
      });
      acceptedShards.push({ ...shardEntry, report: null });
      continue;
    }

    if (!isPlainObject(env.report)) {
      pushProblem({
        code: 'SHARD_NO_REPORT',
        shard: expected.index,
        detail: `worker "${expected.workerId}" did not supply a runner report`,
      });
      acceptedShards.push(shardEntry);
      continue;
    }

    const meta = env.report.config?.metadata?.shardstack;
    if (meta?.runId !== plan.runId || meta?.shard !== expected.index) {
      pushProblem({
        code: 'REPORT_MISMATCH',
        shard: expected.index,
        detail: `report metadata belongs to run ${meta?.runId ?? '?'} shard ${meta?.shard ?? '?'}`,
      });
      acceptedShards.push({ ...shardEntry, report: null });
      continue;
    }

    // Playwright top-level errors are always untrustworthy run problems.
    if (plan.runner === 'playwright' && Array.isArray(env.report.errors) && env.report.errors.length > 0) {
      const firstMsg = String(env.report.errors[0]?.message ?? env.report.errors[0] ?? 'runner error').split('\n')[0];
      pushProblem({
        code: 'RUNNER_TOP_LEVEL_ERROR',
        shard: expected.index,
        detail: firstMsg,
      });
      acceptedShards.push({ ...shardEntry, report: null });
      continue;
    }

    // Validate full nested runner report structure BEFORE calling testsOf().
    const schemaCheck = validateRunnerReportStructure(env.report, plan.runner, supportSet);
    if (!schemaCheck.ok) {
      pushProblem({ code: schemaCheck.code, shard: expected.index, detail: schemaCheck.detail });
      acceptedShards.push({ ...shardEntry, report: null });
      continue;
    }

    let parsedTests;
    try {
      parsedTests = testsOf(env.report);
    } catch (err) {
      pushProblem({
        code: 'RUNNER_INVALID_REPORT',
        shard: expected.index,
        detail: `failed to parse runner report: ${err.message}`,
      });
      acceptedShards.push({ ...shardEntry, report: null });
      continue;
    }

    // Strict per-shard assignment equality (catches swapped shard assignments!).
    const nonSupport = parsedTests.filter((t) => !supportSet.has(t.project));
    const gotKeys = [...new Set(nonSupport.map((t) => t.key))].sort();
    const expectedKeys = [...new Set(expected.tests)].sort();
    const exactMatch = gotKeys.length === expectedKeys.length && gotKeys.every((k, i) => k === expectedKeys[i]);
    if (!exactMatch) {
      const missing = expectedKeys.filter((k) => !gotKeys.includes(k));
      const extra = gotKeys.filter((k) => !expectedKeys.includes(k));
      pushProblem({
        code: 'ASSIGNMENT_MISMATCH',
        shard: expected.index,
        detail: `shard ${expected.index} executed mismatched tests (missing ${missing.length}, unexpected ${extra.length})`,
      });
      acceptedShards.push({ ...shardEntry, report: null });
      continue;
    }

    // Node runner MUST carry `nodeCases` array on every non-support file entry.
    if (plan.runner === 'node-test' && nonSupport.some((t) => !Array.isArray(t.cases))) {
      pushProblem({
        code: 'NODE_INVALID_REPORT',
        shard: expected.index,
        detail: `shard ${expected.index} node-test report is missing nodeCases metadata`,
      });
      acceptedShards.push({ ...shardEntry, report: null });
      continue;
    }

    // Verify expected support projects for this shard's groups actually ran and were not skipped.
    const requiredSupport = (plan.supportByProject && typeof plan.supportByProject === 'object')
      ? [...new Set(expected.groups.flatMap((g) => (Array.isArray(plan.supportByProject[g.project ?? '']) ? plan.supportByProject[g.project ?? ''] : [])))]
      : [...supportSet];
    if (requiredSupport.length > 0) {
      const supportRuns = parsedTests.filter((t) => supportSet.has(t.project));
      let supportInvalid = false;
      for (const name of requiredSupport) {
        const projRuns = supportRuns.filter((t) => t.project === name);
        const expectedProjKeys = (plan.supportTests ?? []).filter((k) => k.startsWith(`${name}|`));
        const ranKeys = new Set(projRuns.map((t) => t.key));
        const missingKeys = expectedProjKeys.filter((k) => !ranKeys.has(k));
        if (!projRuns.length || missingKeys.length || projRuns.some((t) => t.status === 'listed' || t.lastStatus === 'interrupted')) {
          pushProblem({
            code: 'SUPPORT_PROJECT_MISSING',
            shard: expected.index,
            detail: `shard ${expected.index} did not complete required support project "${name}"`,
          });
          supportInvalid = true;
          break;
        }
        if (projRuns.every((t) => t.status === 'skipped' || t.lastStatus === 'skipped')) {
          pushProblem({
            code: 'SUPPORT_PROJECT_SKIPPED',
            shard: expected.index,
            detail: `shard ${expected.index} skipped all tests in required support project "${name}"`,
          });
          supportInvalid = true;
          break;
        }
      }
      if (supportInvalid) {
        acceptedShards.push({ ...shardEntry, report: null });
        continue;
      }
    }

    // Node runner exitCode 0 must never contradict recorded suite/file/case failures.
    if (plan.runner === 'node-test' && env.exitCode === 0) {
      const hasNodeFailure = nonSupport.some((t) => (
        t.suiteError ||
        t.status === 'unexpected' ||
        t.lastStatus === 'failed' ||
        t.cases.some((c) => c?.status === 'failed')
      ));
      if (hasNodeFailure) {
        pushProblem({
          code: 'NODE_INVALID_REPORT',
          shard: expected.index,
          detail: `shard ${expected.index} node-test exited 0 despite failed status or cases`,
        });
        acceptedShards.push({ ...shardEntry, report: null });
        continue;
      }
    }

    // Non-zero exit code validation: only exitCode 1 with recorded test failures is normal.
    if (env.exitCode !== 0) {
      const hasTestFailure = plan.runner === 'node-test'
        ? nonSupport.some((t) => t.suiteError || t.cases.some((c) => c?.status === 'failed'))
        : parsedTests.some((t) => t.status === 'unexpected');
      if (env.exitCode !== 1 || !hasTestFailure) {
        pushProblem({
          code: 'SHARD_NONZERO_EXIT',
          shard: expected.index,
          detail: `worker "${expected.workerId}" runner exited with code ${env.exitCode}`,
        });
        acceptedShards.push(shardEntry);
        continue;
      }
    }

    acceptedShards.push(shardEntry);
    if (trustworthyWorkers.has(expected.workerId) && effectiveCleanup === 'confirmed' && !cleanupFailedSet.has(expected.index) && !env.report.errors?.length) {
      trustworthyTimingShardIndices.add(expected.index);
    }
  }

  return {
    acceptedShards,
    extraProblems,
    cleanupFailed: [...cleanupFailedSet].sort((a, b) => a - b),
    trustworthyTimingShardIndices,
  };
}

/**
 * Clock-skew-safe phase metrics aggregation across workers (#11).
 * Uses coordinator wall clock for `cliWallMs`, preserves each worker's own monotonic per-phase
 * durations, sums work across workers, and explicitly marks cross-host `wallMs` unions as `null`
 * whenever multiple hosts were planned (avoiding NTP drift distortion even if one worker disconnects).
 */
export function aggregateDistributedMetrics(workerMetricsMap, shardEntries, { cliStartedAt, cliEndedAt = Date.now(), runPhases = {}, provider = null, plannedWorkerCount = null } = {}) {
  const cliWallMs = Number.isFinite(cliStartedAt) && Number.isFinite(cliEndedAt) && cliEndedAt >= cliStartedAt
    ? Math.max(0, Math.round(cliEndedAt - cliStartedAt))
    : null;
  const workerCount = workerMetricsMap ? workerMetricsMap.size : 0;
  const multiHost = (Number.isInteger(plannedWorkerCount) && plannedWorkerCount > 0 ? plannedWorkerCount : workerCount) > 1;

  const phases = {};
  for (const name of SHARD_PHASES) {
    const durations = [];
    let skipped = 0;
    let failed = 0;
    let combined = false;
    for (const s of shardEntries ?? []) {
      const p = s?.phases?.[name];
      if (!p) continue;
      if (p.combined === true) combined = true;
      if (p.status === 'skipped') { skipped++; continue; }
      if (p.status === 'failed' || p.status === 'incomplete') failed++;
      if (Number.isFinite(p.durationMs) && p.durationMs >= 0) durations.push(p.durationMs);
    }
    let singleHostWall = null;
    if (!multiHost && workerCount === 1) {
      const [onlyWorker] = workerMetricsMap.values();
      singleHostWall = onlyWorker?.phases?.[name]?.wallMs ?? null;
    }
    phases[name] = {
      wallMs: multiHost ? null : singleHostWall,
      sumMs: durations.length ? Math.round(durations.reduce((a, b) => a + b, 0)) : null,
      maxMs: durations.length ? Math.max(...durations) : null,
      minMs: durations.length ? Math.min(...durations) : null,
      count: durations.length,
      skipped,
      failed,
      ...(combined ? { combined: true } : {}),
    };
  }

  let singleShardsWall = null;
  if (!multiHost && workerCount === 1) {
    const [onlyWorker] = workerMetricsMap.values();
    singleShardsWall = onlyWorker?.shardsWallMs ?? null;
  }

  return {
    schemaVersion: 1,
    distributed: true,
    clockModel: multiHost ? 'coordinator-wall+worker-monotonic' : 'single-host-monotonic',
    provider,
    cliWallMs,
    shardsWallMs: multiHost ? null : singleShardsWall,
    runnerWallMs: phases.test.wallMs,
    phases,
    runPhases,
    workers: workerMetricsMap
      ? Object.fromEntries([...workerMetricsMap.entries()].map(([id, m]) => [id, m]))
      : {},
    shards: (shardEntries ?? []).map((s) => ({
      index: s.index,
      workerId: s.workerId ?? null,
      slotIndex: s.slotIndex ?? s.index,
      dbMs: s.phases?.db?.durationMs ?? null,
      servicesMs: s.phases?.services?.durationMs ?? null,
      migrateMs: s.phases?.migrate?.durationMs ?? null,
      seedMs: s.phases?.seed?.durationMs ?? null,
      buildMs: s.phases?.build?.durationMs ?? null,
      appStartMs: s.phases?.app_start?.durationMs ?? null,
      testMs: s.phases?.test?.durationMs ?? null,
      cleanupMs: s.phases?.cleanup?.durationMs ?? null,
      phases: s.phases ?? {},
    })),
  };
}
