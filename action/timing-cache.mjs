// Opt-in validated timing history cache for GitHub Actions (#36).
// Scopes entries by repository, suite, runner profile and schema version; restores before planning;
// saves only verified measurements (never reports, logs or secrets); blocks untrusted contexts
// (fork pull_request, pull_request_target); degrades gracefully without altering test verdicts.
import { createHash, randomBytes } from 'node:crypto';
import { appendFileSync, existsSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';

export const CACHE_SCHEMA_VERSION = 1;
const MAX_TIMING_KEYS = 10000;
const MAX_KEY_LENGTH = 512;
const SAFE_RUN_ID_RE = /^[a-z0-9]{8}$/;

function sanitizeSegment(value, fallback = 'default', max = 48) {
  const cleaned = String(value ?? '')
    .toLowerCase()
    .replace(/[^a-z0-9._-]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, max);
  return cleaned || fallback;
}

function shortHash(value) {
  return createHash('sha256').update(String(value ?? '')).digest('hex').slice(0, 12);
}

function isPlainObject(value) {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value);
}

function readJsonSafe(file) {
  try { return JSON.parse(readFileSync(file, 'utf8')); } catch { return null; }
}

function atomicWriteJson(target, payload) {
  mkdirSync(path.dirname(target), { recursive: true, mode: 0o700 });
  const tmp = `${target}.tmp.${process.pid}.${randomBytes(4).toString('hex')}`;
  try {
    writeFileSync(tmp, `${JSON.stringify(payload, null, 2)}\n`, { mode: 0o600 });
    renameSync(tmp, target);
  } catch (error) {
    try { rmSync(tmp, { force: true }); } catch { /* ignore */ }
    throw error;
  }
}

/**
 * Returns false for untrusted GitHub Actions contexts (fork pull_request and pull_request_target)
 * so untrusted code cannot overwrite trusted timing history.
 */
export function isTrustedCacheContext(env = process.env) {
  const eventName = String(env.GITHUB_EVENT_NAME ?? '').trim();
  if (eventName === 'pull_request_target') return false;
  if (eventName === 'pull_request') {
    const repo = String(env.GITHUB_REPOSITORY ?? '').trim().toLowerCase();
    const eventPath = env.GITHUB_EVENT_PATH;
    if (!repo || !eventPath || !existsSync(eventPath)) return false;
    const ev = readJsonSafe(eventPath);
    const headRepo = String(ev?.pull_request?.head?.repo?.full_name ?? '').trim().toLowerCase();
    if (!headRepo || headRepo !== repo) return false;
  }
  return true;
}

/** Builds a stable default runner hardware/OS profile identifier. */
export function defaultRunnerProfile() {
  const cpus = Math.max(1, os.cpus()?.length || 1);
  return `${process.platform}-${process.arch}-c${cpus}`;
}

/** Computes scoped, versioned cache keys and local directory paths. */
export function buildCacheSpec({
  cwd = process.cwd(),
  outDir = '.shardstack',
  workingDir = '.',
  prefix = 'shardstack-timings',
  profile = '',
  mode = 'false',
  saveMode = 'auto',
  cacheDir = '',
  env = process.env,
} = {}) {
  const normMode = String(mode ?? 'false').trim().toLowerCase();
  const enabled = normMode === 'true' || normMode === 'restore-only';
  const normSave = ['auto', 'always', 'never'].includes(String(saveMode ?? 'auto').trim().toLowerCase())
    ? String(saveMode).trim().toLowerCase()
    : 'auto';

  const repoRaw = String(env.GITHUB_REPOSITORY ?? '').trim() || 'local';
  const repoKey = `${sanitizeSegment(repoRaw, 'local', 32)}-${shortHash(env.GITHUB_REPOSITORY || cwd)}`;
  const normWork = path.posix.normalize(String(workingDir || '.').replace(/\\/g, '/'));
  const normOut = path.posix.normalize(String(outDir || '.shardstack').replace(/\\/g, '/'));
  const suiteKey = shortHash(`${normWork}|${normOut}`);
  const profileRaw = String(profile ?? '').trim() || defaultRunnerProfile();
  const profileKey = sanitizeSegment(profileRaw, 'runner', 40);
  const prefixKey = sanitizeSegment(prefix || 'shardstack-timings', 'shardstack-timings', 32);

  const restorePrefix = `${prefixKey}-v${CACHE_SCHEMA_VERSION}-${repoKey}-${suiteKey}-${profileKey}-`;
  const saveKey = `${restorePrefix}${Date.now()}-${randomBytes(4).toString('hex')}`;
  const trusted = isTrustedCacheContext(env);
  const allowSave = enabled && normMode !== 'restore-only' && normSave !== 'never' && trusted;

  const branchRef = String(env.GITHUB_REF_NAME || env.GITHUB_HEAD_REF || 'default').trim();
  const branchKey = sanitizeSegment(branchRef, 'default', 48);
  const defaultBranchKey = sanitizeSegment(env.GITHUB_BASE_REF || 'main', 'main', 48);
  const localBase = String(cacheDir ?? '').trim()
    ? path.resolve(String(cacheDir).trim(), `${prefixKey}-v${CACHE_SCHEMA_VERSION}`, repoKey, `${suiteKey}-${profileKey}`)
    : null;
  const branchFile = localBase ? path.join(localBase, `${branchKey}.json`) : null;
  const defaultBranchFile = localBase ? path.join(localBase, `${defaultBranchKey}.json`) : null;
  const localReadFiles = localBase ? [...new Set([branchFile, defaultBranchFile])] : [];
  const localWriteFile = localBase && allowSave
    ? (branchKey === defaultBranchKey ? defaultBranchFile : branchFile)
    : null;

  return {
    schemaVersion: CACHE_SCHEMA_VERSION,
    enabled,
    mode: normMode,
    saveMode: normSave,
    trusted,
    allowSave,
    prefixKey,
    repoKey,
    suiteKey,
    profileKey,
    restorePrefix,
    saveKey,
    localReadFiles,
    localWriteFile,
  };
}

/**
 * Validates and sanitizes a cached timing bundle. Drops unknown keys, non-positive durations,
 * malformed metadata and control characters so reports or secrets can never enter or exit the cache.
 */
export function validateTimingBundle(raw) {
  if (!isPlainObject(raw) || raw.schemaVersion !== CACHE_SCHEMA_VERSION || !isPlainObject(raw.timings)) {
    return null;
  }
  const timings = {};
  const entries = Object.entries(raw.timings).slice(0, MAX_TIMING_KEYS);
  for (const [key, value] of entries) {
    if (!key || key.length > MAX_KEY_LENGTH || /[\x00-\x1f\x7f]/.test(key)) continue;
    if (!Number.isFinite(value) || value <= 0) continue;
    timings[key] = Math.round(value);
  }
  const keys = Object.keys(timings).sort();
  if (!keys.length) return null;

  const sortedTimings = {};
  for (const k of keys) sortedTimings[k] = timings[k];

  let meta = null;
  if (isPlainObject(raw.meta) && raw.meta.schemaVersion === CACHE_SCHEMA_VERSION && isPlainObject(raw.meta.entries)) {
    const cleanEntries = {};
    for (const k of keys) {
      const m = raw.meta.entries[k];
      if (!isPlainObject(m)) continue;
      const source = typeof m.source === 'string' && m.source.length <= 64 && !/[\x00-\x1f\x7f]/.test(m.source)
        ? m.source
        : 'legacy';
      const updatedAt = typeof m.updatedAt === 'string' && /^\d{4}-\d{2}-\d{2}T/.test(m.updatedAt) && m.updatedAt.length <= 40
        ? m.updatedAt
        : null;
      cleanEntries[k] = { ms: sortedTimings[k], source, updatedAt };
    }
    if (Object.keys(cleanEntries).length) meta = { schemaVersion: CACHE_SCHEMA_VERSION, entries: cleanEntries };
  }

  return { schemaVersion: CACHE_SCHEMA_VERSION, timings: sortedTimings, ...(meta ? { meta } : {}) };
}

/**
 * Restores validated timing history into `outDir` before ShardStack plans shards.
 * Never throws and never alters test verdicts on missing, malformed or unwritable storage.
 */
export function restoreTimingCache({ outDir, stagingFile = '', spec }) {
  if (!spec?.enabled) return { hit: false, source: null, count: 0, warning: null };
  const candidates = [];
  if (stagingFile) candidates.push({ file: stagingFile, source: 'actions-cache' });
  for (const file of spec.localReadFiles ?? []) candidates.push({ file, source: 'local-cache' });

  for (const candidate of candidates) {
    if (!existsSync(candidate.file)) continue;
    const raw = readJsonSafe(candidate.file);
    const bundle = validateTimingBundle(raw);
    if (!bundle) {
      return { hit: false, source: candidate.source, count: 0, warning: `Ignoring invalid timing cache (${candidate.source})` };
    }
    try {
      atomicWriteJson(path.join(outDir, 'timings.json'), bundle.timings);
      if (bundle.meta) atomicWriteJson(path.join(outDir, 'timings-meta.json'), bundle.meta);
      return { hit: true, source: candidate.source, count: Object.keys(bundle.timings).length, warning: null };
    } catch (error) {
      return { hit: false, source: candidate.source, count: 0, warning: `Could not restore timing cache: ${error.message}` };
    }
  }
  return { hit: false, source: null, count: 0, warning: null };
}

function isSummaryVerifiedForCache(summary, code) {
  if (summary?.timingStats && typeof summary.timingStats === 'object') {
    return Number.isSafeInteger(summary.timingStats.accepted) && summary.timingStats.accepted > 0;
  }
  // Legacy CLI (<0.6.0) without timingStats: only trust clean green runs or ordinary test failures.
  if (code === 0) return !summary?.aborted && !summary?.fatalError && !(summary?.cleanupFailed?.length);
  if (code === 1) return !summary?.aborted && !summary?.fatalError && !(summary?.cleanupFailed?.length);
  return false;
}

/**
 * Persists only verified timing history (never reports, logs or secrets) to the staging file
 * (for `actions/cache/save`) and/or a self-hosted `timing-cache-dir`. Never throws.
 */
export function saveTimingCache({ outDir, runId = null, summary = null, code = 2, stagingFile = '', spec }) {
  if (!spec?.enabled) return { saved: false, reason: 'disabled', count: 0, warning: null };
  if (!spec.allowSave) return { saved: false, reason: spec.trusted ? 'save-disabled' : 'untrusted-context', count: 0, warning: null };
  if (!isSummaryVerifiedForCache(summary, code)) {
    return { saved: false, reason: 'unverified-run', count: 0, warning: null };
  }

  const timings = readJsonSafe(path.join(outDir, 'timings.json'));
  const meta = readJsonSafe(path.join(outDir, 'timings-meta.json'));
  const bundle = validateTimingBundle({
    schemaVersion: CACHE_SCHEMA_VERSION,
    timings,
    ...(isPlainObject(meta) ? { meta } : {}),
  });
  if (!bundle) return { saved: false, reason: 'empty-timings', count: 0, warning: null };

  const outPayload = {
    ...bundle,
    savedAt: new Date().toISOString(),
    profile: spec.profileKey,
    ...(typeof runId === 'string' && SAFE_RUN_ID_RE.test(runId) ? { runId } : {}),
  };

  let wroteAny = false;
  const warnings = [];
  for (const target of [stagingFile, spec.localWriteFile].filter(Boolean)) {
    try {
      atomicWriteJson(target, outPayload);
      wroteAny = true;
    } catch (error) {
      warnings.push(`Could not write timing cache (${path.basename(target)}): ${error.message}`);
    }
  }
  return {
    saved: wroteAny,
    reason: wroteAny ? 'saved' : 'storage-unavailable',
    count: Object.keys(bundle.timings).length,
    warning: warnings.length ? warnings.join('; ') : null,
  };
}

function appendOutput(name, value) {
  if (!process.env.GITHUB_OUTPUT) return;
  if (/[\r\n]/.test(String(value))) throw new Error(`Invalid output value for ${name}`);
  appendFileSync(process.env.GITHUB_OUTPUT, `${name}=${value}\n`);
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href && process.argv[2] === 'prepare') {
  const spec = buildCacheSpec({
    cwd: process.cwd(),
    outDir: process.env.INPUT_OUT_DIR || '.shardstack',
    workingDir: process.env.INPUT_WORKING_DIR || '.',
    prefix: process.env.INPUT_TIMING_CACHE_KEY_PREFIX || 'shardstack-timings',
    profile: process.env.INPUT_TIMING_CACHE_PROFILE || '',
    mode: process.env.INPUT_TIMING_CACHE || 'false',
    saveMode: process.env.INPUT_TIMING_CACHE_SAVE || 'auto',
    cacheDir: process.env.INPUT_TIMING_CACHE_DIR || '',
    env: process.env,
  });
  const baseTemp = process.env.RUNNER_TEMP || os.tmpdir();
  const stagingFile = path.join(baseTemp, `shardstack-timing-cache-${spec.suiteKey}-${process.pid}.json`);
  appendOutput('enabled', String(spec.enabled));
  appendOutput('allow-save', String(spec.allowSave));
  appendOutput('staging-file', stagingFile);
  appendOutput('restore-prefix', spec.restorePrefix);
  appendOutput('save-key', spec.saveKey);
}
