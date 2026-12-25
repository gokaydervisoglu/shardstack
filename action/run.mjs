import { spawn } from 'node:child_process';
import { appendFileSync, existsSync, readFileSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import path from 'node:path';
import { createInterface } from 'node:readline';
import { buildCacheSpec, restoreTimingCache, saveTimingCache } from './timing-cache.mjs';

const env = process.env;
const read = (file) => JSON.parse(readFileSync(file, 'utf8'));

const ALLOWED_STATES = new Set(['passed', 'failed', 'setup_failed', 'aborted', 'cancelled']);
const ALLOWED_CLEANUP = new Set(['done', 'incomplete', 'not_started']);
const ALLOWED_PHASES = new Set(['queue_wait', 'db', 'services', 'migrate', 'seed', 'build', 'app_start', 'test', 'cleanup']);
const ALLOWED_DIAG_CATEGORIES = new Set(['assertion', 'timeout', 'browser', 'network', 'db', 'resource', 'setup', 'unknown']);

function output(name, value) {
  if (/[\r\n]/.test(String(value))) throw new Error('Invalid output path');
  appendFileSync(env.GITHUB_OUTPUT, `${name}=${value}\n`);
}

function sanitizePhases(raw) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  const out = {};
  for (const [name, p] of Object.entries(raw)) {
    if (!ALLOWED_PHASES.has(name) || !p || typeof p !== 'object') continue;
    const dur = Number.isFinite(p.durationMs) && p.durationMs >= 0 ? Math.round(p.durationMs) : null;
    const status = typeof p.status === 'string' && ['running', 'ok', 'failed', 'skipped', 'aborted', 'cancelled', 'incomplete'].includes(p.status)
      ? p.status : 'unknown';
    out[name] = { durationMs: dur, status, ...(p.combined === true ? { combined: true } : {}) };
  }
  return Object.keys(out).length ? out : null;
}

function sanitizeDiagnostics(raw) {
  if (!raw || typeof raw !== 'object') return null;
  const cats = {};
  if (raw.categories && typeof raw.categories === 'object') {
    for (const [k, v] of Object.entries(raw.categories)) {
      if (ALLOWED_DIAG_CATEGORIES.has(k) && Number.isSafeInteger(v) && v > 0) cats[k] = v;
    }
  }
  const possibleInfraFailures = Number.isSafeInteger(raw.possibleInfraFailures) && raw.possibleInfraFailures >= 0
    ? raw.possibleInfraFailures : 0;
  return Object.keys(cats).length || possibleInfraFailures ? { categories: cats, possibleInfraFailures } : null;
}

function sanitizePhaseSummary(raw) {
  if (!raw || typeof raw !== 'object') return null;
  const phases = {};
  if (raw.phases && typeof raw.phases === 'object') {
    for (const [name, p] of Object.entries(raw.phases)) {
      if (!ALLOWED_PHASES.has(name) || !p || typeof p !== 'object') continue;
      phases[name] = {
        wallMs: Number.isFinite(p.wallMs) ? Math.round(p.wallMs) : null,
        sumMs: Number.isFinite(p.sumMs) ? Math.round(p.sumMs) : null,
        maxMs: Number.isFinite(p.maxMs) ? Math.round(p.maxMs) : null,
        count: Number.isSafeInteger(p.count) ? p.count : 0,
        skipped: Number.isSafeInteger(p.skipped) ? p.skipped : 0,
        ...(p.combined === true ? { combined: true } : {}),
      };
    }
  }
  return {
    cliWallMs: Number.isFinite(raw.cliWallMs) ? Math.round(raw.cliWallMs) : null,
    shardsWallMs: Number.isFinite(raw.shardsWallMs) ? Math.round(raw.shardsWallMs) : null,
    runnerWallMs: Number.isFinite(raw.runnerWallMs) ? Math.round(raw.runnerWallMs) : null,
    phases,
  };
}

function report(id, code, receivedSignal = null) {
  const dir = path.resolve(env.INPUT_OUT_DIR || '.shardstack', 'runs', id);
  const file = path.join(dir, 'summary.json');
  if (!existsSync(file)) {
    output('run-id', id);
    const reason = receivedSignal ? `terminated after ${receivedSignal}` : 'no summary written';
    appendFileSync(env.GITHUB_STEP_SUMMARY, `### ShardStack · ${id} · exit ${code}\n\nRun aborted (${reason}).\n`);
    return null;
  }
  const summary = read(file);
  if (summary.runId !== id || summary.exitCode !== code) throw new Error('Run summary mismatch');
  output('run-id', id);
  output('summary-path', file);
  if (summary.htmlReport) output('report-path', path.join(dir, 'html-report'));

  const { passed, failed, skipped, flaky, missing } = summary.counts;
  const lines = [
    `### ShardStack · ${id} · exit ${code}`, '',
    `${passed} passed · ${failed} failed · ${skipped} skipped · ${Number(summary.counts.todo ?? 0)} todo · ${flaky} flaky · ${missing} missing · ${summary.durationMs} ms`, '',
  ];
  const diagnostics = sanitizeDiagnostics(summary.diagnostics);
  if (diagnostics && Object.keys(diagnostics.categories).length) {
    const diagParts = Object.entries(diagnostics.categories).map(([k, n]) => `${k}: ${n}`).join(', ');
    lines.push(`Diagnostic categories (non-binding): ${diagParts}`, '');
  }
  const incomplete = Array.isArray(summary.cleanupFailed) ? summary.cleanupFailed.filter(Number.isSafeInteger) : [];
  if (incomplete.length) lines.push(`Cleanup incomplete on shards ${incomplete.join(', ')}. Inspect resources and run "npx shardstack clean" before reuse.`, '');
  const phaseSummary = sanitizePhaseSummary(summary.metrics);
  // status.json is best-effort. Only numeric counters and allow-listed states/categories enter the public report.
  try {
    const status = read(path.join(dir, 'status.json'));
    if (status.runId !== id) throw new Error('Run status mismatch');
    const shards = status.shards.map((s) => {
      const state = ALLOWED_STATES.has(s.state) ? s.state : 'unknown';
      const cleanup = ALLOWED_CLEANUP.has(s.cleanup) ? s.cleanup : 'unknown';
      const phases = sanitizePhases(s.phases);
      const testMs = phases?.test?.durationMs ?? (['passed', 'failed'].includes(state) && Number.isFinite(s.ended) && Number.isFinite(s.stepStarted) ? s.ended - s.stepStarted : null);
      return {
        index: Number(s.index),
        state,
        cleanup,
        conflict: s.conflict === true,
        elapsedMs: Number.isFinite(s.ended) && Number.isFinite(status.started) ? s.ended - status.started : null,
        testStartedAt: ['passed', 'failed'].includes(state) ? (phases?.test?.startedAt ?? s.stepStarted ?? null) : null,
        dbMs: phases?.db?.durationMs ?? null,
        buildMs: phases?.build?.durationMs ?? null,
        testMs,
        cleanupMs: phases?.cleanup?.durationMs ?? null,
        ...(phases ? { phases } : {}),
      };
    });
    const artifact = path.join(dir, 'shard-metrics.json');
    const payload = {
      runId: id,
      durationMs: summary.durationMs,
      ...(phaseSummary ? { phaseSummary } : {}),
      ...(diagnostics ? { diagnostics } : {}),
      shards,
    };
    writeFileSync(artifact, JSON.stringify(payload, null, 2), { flag: 'wx', mode: 0o600 });
    output('shard-report', artifact);
    const hasPhaseCols = shards.some((s) => s.dbMs !== null || s.buildMs !== null || s.cleanupMs !== null);
    if (hasPhaseCols) {
      lines.push('| Shard | State | Elapsed ms | DB ms | Build ms | Test ms | Cleanup ms | Port conflict | Cleanup |', '|---:|---|---:|---:|---:|---:|---:|---|---|');
      for (const s of shards) {
        lines.push(`| ${s.index} | ${s.state} | ${s.elapsedMs ?? '—'} | ${s.dbMs ?? '—'} | ${s.buildMs ?? '—'} | ${s.testMs ?? '—'} | ${s.cleanupMs ?? '—'} | ${s.conflict} | ${s.cleanup} |`);
      }
    } else {
      lines.push('| Shard | State | Elapsed ms | Test ms | Port conflict | Cleanup |', '|---:|---|---:|---:|---|---|');
      for (const s of shards) lines.push(`| ${s.index} | ${s.state} | ${s.elapsedMs ?? '—'} | ${s.testMs ?? '—'} | ${s.conflict} | ${s.cleanup} |`);
    }
  } catch {
    lines.push('Shard metrics unavailable.');
  }
  appendFileSync(env.GITHUB_STEP_SUMMARY, lines.join('\n') + '\n');
  return summary;
}

async function main() {
  const outDir = path.resolve(env.INPUT_OUT_DIR || '.shardstack');
  const cacheSpec = buildCacheSpec({
    cwd: process.cwd(),
    outDir: env.INPUT_OUT_DIR || '.shardstack',
    workingDir: env.INPUT_WORKING_DIR || '.',
    prefix: env.INPUT_TIMING_CACHE_KEY_PREFIX || 'shardstack-timings',
    profile: env.INPUT_TIMING_CACHE_PROFILE || '',
    mode: env.INPUT_TIMING_CACHE || 'false',
    saveMode: env.INPUT_TIMING_CACHE_SAVE || 'auto',
    cacheDir: env.INPUT_TIMING_CACHE_DIR || '',
    env,
  });
  const stagingFile = env.TIMING_CACHE_STAGING_FILE || '';
  if (cacheSpec.enabled) {
    try {
      const restored = restoreTimingCache({ outDir, stagingFile, spec: cacheSpec });
      output('timing-cache-hit', String(restored.hit));
      if (restored.warning) console.warn(`ShardStack Action: ${restored.warning}`);
    } catch (error) {
      output('timing-cache-hit', 'false');
      console.warn(`ShardStack Action: timing cache restore skipped (${error.message})`);
    }
  } else {
    output('timing-cache-hit', 'false');
  }

  const require = createRequire(path.resolve('package.json'));
  const manifest = require.resolve('shardstack/package.json');
  const cli = path.resolve(path.dirname(manifest), read(manifest).bin.shardstack);
  const args = [cli, 'run'];
  if (env.INPUT_SHARDS) args.push('--shards', env.INPUT_SHARDS);
  if (env.INPUT_FILES) args.push('--files', env.INPUT_FILES);
  const child = spawn(process.execPath, args, { stdio: ['ignore', 'pipe', 'inherit'], env: { ...env, NO_COLOR: '1' } });
  const exit = new Promise((resolve, reject) => {
    child.once('error', reject);
    child.once('close', (code) => resolve(code ?? 2));
  });
  let receivedSignal = null;
  const forward = (signal) => {
    if (!receivedSignal) receivedSignal = signal;
    if (child.exitCode === null && child.signalCode === null) {
      try { child.kill(signal); } catch { /* already gone */ }
    }
  };
  process.on('SIGINT', forward);
  process.on('SIGTERM', forward);
  let id;
  let code;
  try {
    for await (const line of createInterface({ input: child.stdout })) {
      console.log(line);
      // Never fall back to a previous last-run.json after a preflight failure.
      id ??= /^shardstack run ([a-z0-9]{8}): /.exec(line)?.[1];
    }
    code = await exit;
  } finally {
    process.off('SIGINT', forward);
    process.off('SIGTERM', forward);
  }
  output('exit-code', code);
  let summary = null;
  if (id) summary = report(id, code, receivedSignal);
  else appendFileSync(env.GITHUB_STEP_SUMMARY, `### ShardStack · no run started · exit ${code}${receivedSignal ? ` (${receivedSignal})` : ''}\n`);
  if (cacheSpec.enabled) {
    try {
      const saved = saveTimingCache({ outDir, runId: id ?? null, summary, code, stagingFile, spec: cacheSpec });
      output('timing-cache-saved', String(saved.saved));
      if (saved.saved && stagingFile) output('timing-cache-key', cacheSpec.saveKey);
      if (saved.warning) console.warn(`ShardStack Action: ${saved.warning}`);
    } catch (error) {
      output('timing-cache-saved', 'false');
      console.warn(`ShardStack Action: timing cache save skipped (${error.message})`);
    }
  } else {
    output('timing-cache-saved', 'false');
  }
  return code;
}

try {
  process.exitCode = await main();
} catch (error) {
  console.error('ShardStack Action:', error.message);
  process.exitCode = 2;
}
