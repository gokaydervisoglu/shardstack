// What a run keeps on disk: race-safe scoped locks (output publication and app-directory mutation),
// the machine-wide list of live runs (so cleaning up never touches a run that is still going, in
// this repository or another), recorded test durations, last-run publication, and allowed skips.
import { createHash, randomBytes } from 'node:crypto';
import { existsSync, mkdirSync, readdirSync, readFileSync, realpathSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { isAlive, isProcessAlive, processStartTime } from './platform.mjs';

const SYNC_WAIT_BUF = new Int32Array(new SharedArrayBuffer(4));
const sleepSync = (ms) => {
  if (ms > 0) Atomics.wait(SYNC_WAIT_BUF, 0, 0, ms);
};

export const newRunId = () => {
  const alphabet = 'abcdefghijklmnopqrstuvwxyz0123456789';
  return [...randomBytes(8)].map((b) => alphabet[b % alphabet.length]).join('');
};

export const readJson = (file, fallback) => {
  try { return JSON.parse(readFileSync(file, 'utf8')); } catch { return fallback; }
};

/** Writes JSON through a unique temporary file with owner-only permissions, so a reader never sees half a file. */
export function writeJson(file, value, { dirMode } = {}) {
  mkdirSync(path.dirname(file), dirMode ? { recursive: true, mode: dirMode } : { recursive: true });
  const tmp = `${file}.${process.pid}.${randomBytes(4).toString('hex')}.tmp`;
  writeFileSync(tmp, `${JSON.stringify(value, null, 2)}\n`, { mode: 0o600 });
  renameSync(tmp, file);
}

export class LockedError extends Error {}

const isLockExistsError = (error) =>
  error && (error.code === 'EEXIST' || error.code === 'ENOTEMPTY' || error.code === 'EPERM' || error.code === 'EACCES');

function readOwnerWithGrace(file, graceMs, existsCheck) {
  let held = readJson(file, null);
  if (held) return held;
  const step = Math.min(25, Math.max(5, Math.floor(graceMs / 4)));
  const deadline = Date.now() + graceMs;
  while (!held && Date.now() < deadline) {
    if (existsCheck && !existsCheck()) return null;
    sleepSync(step);
    held = readJson(file, null);
  }
  return held;
}

function isRecordAlive(record, probe) {
  if (!record || !Number.isInteger(record.pid) || record.pid <= 0) return false;
  return isProcessAlive(record.pid, record.processStart ?? null, probe);
}

/**
 * Atomically removes `lockDir` only if its owner token still matches `expectedToken` (or remains
 * corrupt when `expectedToken === 'corrupt'`). Uses an exclusive reap marker inside `lockDir`
 * plus a post-creation token re-check so two contenders racing on a stale lock (or a concurrent
 * late release) can never delete a successor's newly acquired lock.
 */
function reapDirIfMatching(lockDir, expectedToken, myToken) {
  const ownerFile = path.join(lockDir, 'owner.json');
  const reapPath = path.join(lockDir, `reap-${expectedToken}`);
  try {
    writeFileSync(reapPath, myToken, { flag: 'wx', mode: 0o600 });
  } catch (error) {
    if (error.code === 'EEXIST' || error.code === 'ENOENT' || error.code === 'ENOTDIR') return false;
    throw error;
  }
  const current = readJson(ownerFile, null);
  const stillMatches = expectedToken === 'corrupt' ? !current : current?.token === expectedToken;
  if (!stillMatches) {
    // A successor already installed a new lockDir before our reap marker was created.
    try {
      if (readFileSync(reapPath, 'utf8') === myToken) rmSync(reapPath, { force: true });
    } catch { /* already gone */ }
    return false;
  }
  const graveyard = `${lockDir}.reaped.${process.pid}.${myToken}`;
  try {
    renameSync(lockDir, graveyard);
  } catch (error) {
    if (error.code === 'ENOENT') return false;
    throw error;
  }
  rmSync(graveyard, { recursive: true, force: true });
  return true;
}

/**
 * Acquires a race-safe atomic directory lock at `lockDir`.
 * Populates `owner.json` inside a private staging directory BEFORE renaming into `lockDir`, so no
 * observer ever sees an empty or half-written lock. Stale takeover and release both verify token
 * ownership atomically via `reap-<token>`.
 *
 * Returns a callable release function with `.token`, `.record`, `.isOwned()`, `.lockDir`, `.legacyFile`.
 */
export function acquireDirLock(lockDir, meta = {}, {
  label = 'lock',
  dirMode,
  legacyFile = null,
  partialGraceMs = 150,
  maxAttempts = 32,
  probe = {},
} = {}) {
  const parent = path.dirname(lockDir);
  mkdirSync(parent, dirMode ? { recursive: true, mode: dirMode } : { recursive: true });
  const token = randomBytes(16).toString('hex');
  const startId = probe.processStartTime ? probe.processStartTime(process.pid) : processStartTime(process.pid);
  const record = {
    version: 2,
    token,
    pid: process.pid,
    processStart: startId,
    startedAt: new Date().toISOString(),
    ...meta,
  };

  for (let attempt = 0; attempt < maxAttempts; attempt++) {
    const tmpDir = `${lockDir}.tmp.${process.pid}.${token}.${attempt}`;
    mkdirSync(tmpDir, { mode: 0o700 });
    writeFileSync(path.join(tmpDir, 'owner.json'), `${JSON.stringify(record, null, 2)}\n`, { mode: 0o600 });

    let acquired = false;
    try {
      renameSync(tmpDir, lockDir);
      acquired = true;
    } catch (error) {
      rmSync(tmpDir, { recursive: true, force: true });
      if (!isLockExistsError(error)) throw error;
    }

    if (acquired) {
      const releaseSelf = () => {
        if (legacyFile) {
          const curLegacy = readJson(legacyFile, null);
          if (curLegacy?.token === token || (!curLegacy?.token && meta.runId && curLegacy?.runId === meta.runId)) {
            rmSync(legacyFile, { force: true });
          }
        }
        reapDirIfMatching(lockDir, token, token);
      };

      // Honour any live legacy lock.json left by an older ShardStack process or external writer.
      if (legacyFile && existsSync(legacyFile)) {
        const legacyHeld = readOwnerWithGrace(legacyFile, partialGraceMs, () => existsSync(legacyFile));
        if (legacyHeld && isRecordAlive(legacyHeld, probe)) {
          reapDirIfMatching(lockDir, token, token);
          throw new LockedError(
            `another shardstack run (${legacyHeld.runId ?? 'unknown'}, pid ${legacyHeld.pid}) is using this ${label} since ${legacyHeld.startedAt ?? 'unknown'}`,
          );
        }
      }
      if (legacyFile) {
        try {
          writeJson(legacyFile, record);
        } catch (error) {
          reapDirIfMatching(lockDir, token, token);
          throw error;
        }
      }

      let released = false;
      const isOwned = () => {
        if (released) return false;
        const cur = readJson(path.join(lockDir, 'owner.json'), null);
        if (cur?.token !== token) return false;
        if (legacyFile && existsSync(legacyFile)) {
          const leg = readJson(legacyFile, null);
          if (leg?.token && leg.token !== token) return false;
        }
        return true;
      };
      const release = () => {
        if (released) return;
        released = true;
        releaseSelf();
      };
      release.token = token;
      release.record = record;
      release.lockDir = lockDir;
      release.legacyFile = legacyFile;
      release.isOwned = isOwned;
      return release;
    }

    // Existing lockDir prevented rename; inspect owner (waiting briefly for any partial record).
    const ownerFile = path.join(lockDir, 'owner.json');
    const held = readOwnerWithGrace(ownerFile, partialGraceMs, () => existsSync(lockDir));
    if (!existsSync(lockDir)) continue;
    if (held && isRecordAlive(held, probe)) {
      throw new LockedError(
        `another shardstack run (${held.runId ?? 'unknown'}, pid ${held.pid}) is using this ${label} since ${held.startedAt ?? 'unknown'}`,
      );
    }
    const staleToken = typeof held?.token === 'string' && /^[a-f0-9]{8,64}$/i.test(held.token) ? held.token : 'corrupt';
    const reaped = reapDirIfMatching(lockDir, staleToken, token);
    if (!reaped) sleepSync(5);
  }

  throw new LockedError(`could not take the ${label} lock`);
}

/**
 * Takes the output-publication lock for `outDir`. Stale locks (dead process, reused PID, or
 * persistently corrupt records) are taken over atomically without risking a successor's lock.
 * @returns {(() => void) & { token: string, record: any, lockDir: string, legacyFile: string, isOwned: () => boolean }}
 */
export function acquireLock(outDir, runId, options = {}) {
  return acquireDirLock(path.join(outDir, 'lock.d'), { runId, scope: 'output' }, {
    label: 'repository',
    legacyFile: path.join(outDir, 'lock.json'),
    ...options,
  });
}

/** Canonical path used to key shared app-directory locks across distinct outDirs while isolating worktrees. */
export function canonicalPath(dir) {
  try { return realpathSync(dir); } catch { return path.resolve(dir); }
}

/**
 * Takes the app-directory mutation lock (protects `.shardstack-build` and `next-env.d.ts` when
 * different outDirs point at the same app directory, while distinct worktrees never block each other).
 */
export function acquireAppLock(appDir, runId, options = {}) {
  const canonical = canonicalPath(appDir);
  const hash = createHash('sha256').update(canonical).digest('hex').slice(0, 16);
  const locksDir = options.locksDir ?? path.join(registryDir(), 'locks');
  return acquireDirLock(path.join(locksDir, `app-${hash}.lock.d`), { runId, scope: 'app', appDir: canonical }, {
    label: `app directory (${canonical})`,
    dirMode: 0o700,
    ...options,
  });
}

/**
 * Race-safe stale lock cleanup for `shardstack clean`. Never deletes a live or newly acquired lock.
 * @returns {{ removed: boolean, live: boolean }}
 */
export function cleanStaleLock(outDir, options = {}) {
  const probe = options.probe ?? {};
  const partialGraceMs = options.partialGraceMs ?? 150;
  const lockDir = path.join(outDir, 'lock.d');
  const legacyFile = path.join(outDir, 'lock.json');
  const myToken = randomBytes(16).toString('hex');

  if (existsSync(lockDir)) {
    const held = readOwnerWithGrace(path.join(lockDir, 'owner.json'), partialGraceMs, () => existsSync(lockDir));
    if (!existsSync(lockDir)) return { removed: false, live: false };
    if (held && isRecordAlive(held, probe)) return { removed: false, live: true };
    const staleToken = typeof held?.token === 'string' && /^[a-f0-9]{8,64}$/i.test(held.token) ? held.token : 'corrupt';
    const reaped = reapDirIfMatching(lockDir, staleToken, myToken);
    if (reaped && existsSync(legacyFile)) {
      const leg = readJson(legacyFile, null);
      if (!leg || (held?.token && leg.token === held.token) || (!held?.token && !isRecordAlive(leg, probe))) {
        rmSync(legacyFile, { force: true });
      }
    }
    return { removed: reaped, live: false };
  }

  if (existsSync(legacyFile)) {
    // Acquire lock.d momentarily so checking & removing legacy lock.json cannot race with acquireLock().
    let release;
    try {
      release = acquireDirLock(lockDir, { runId: 'clean000', scope: 'clean' }, {
        label: 'repository',
        partialGraceMs,
        probe,
      });
    } catch (error) {
      if (error instanceof LockedError) return { removed: false, live: true };
      throw error;
    }
    try {
      const held = readOwnerWithGrace(legacyFile, partialGraceMs, () => existsSync(legacyFile));
      if (held && isRecordAlive(held, probe)) return { removed: false, live: true };
      rmSync(legacyFile, { force: true });
      return { removed: true, live: false };
    } finally {
      release();
    }
  }

  return { removed: false, live: false };
}

/** Stable owner identity for the current OS account (used to scope run registry and Docker labels). */
export function ownerId() {
  if (typeof process.getuid === 'function') return `uid-${process.getuid()}`;
  const raw = process.env.USERNAME || process.env.USER || 'user';
  return `user-${raw.toLowerCase().replace(/[^a-z0-9_.-]/g, '_')}`;
}

/** Per-user registry of live runs on this machine, isolated by OS owner to avoid /tmp collisions. */
export const registryDir = () => path.join(os.tmpdir(), `shardstack-runs-${ownerId()}`);

export function registerRun(runId, root, runDir, { projectName = null } = {}) {
  const file = path.join(registryDir(), `${runId}.json`);
  const startId = processStartTime(process.pid);
  writeJson(file, {
    runId,
    pid: process.pid,
    processStart: startId,
    owner: ownerId(),
    root,
    runDir,
    ...(typeof projectName === 'string' && projectName.trim() ? { projectName: projectName.trim() } : {}),
    startedAt: new Date().toISOString(),
  }, { dirMode: 0o700 });
  return () => rmSync(file, { force: true });
}

/** Observation must never prune entries or acquire repository locks. */
export function listRegisteredRuns() {
  const dir = registryDir();
  let names;
  try { names = readdirSync(dir); } catch (error) { return error.code === 'ENOENT' ? [] : null; }
  const entries = [];
  for (const name of names) {
    if (!name.endsWith('.json')) continue;
    const entry = readJson(path.join(dir, name), null);
    if (entry && name === `${entry.runId}.json` && typeof entry.root === 'string' && Number.isInteger(entry.pid)) {
      entries.push({ ...entry, alive: isProcessAlive(entry.pid, entry.processStart ?? null) });
    }
  }
  return entries;
}

/**
 * Run ids whose process is still alive; entries of dead runs are dropped.
 * Returns `null` when an existing registry directory cannot be read, so cleanup fails safe
 * instead of treating active runs as stale.
 */
export function liveRunIds() {
  const dir = registryDir();
  if (!existsSync(dir)) return new Set();
  let names;
  try { names = readdirSync(dir); } catch { return null; }
  const live = new Set();
  for (const name of names.filter((n) => n.endsWith('.json'))) {
    const entry = readJson(path.join(dir, name), null);
    if (entry && isProcessAlive(entry.pid, entry.processStart ?? null)) live.add(entry.runId);
    else if (entry) rmSync(path.join(dir, name), { force: true });
  }
  return live;
}

export const timingsFile = (outDir) => path.join(outDir, 'timings.json');
export const timingsMetaFile = (outDir) => path.join(outDir, 'timings-meta.json');

/** Reads valid positive timing entries from `timings.json`, safely ignoring corrupt or invalid samples. */
export function readTimings(outDir) {
  const raw = readJson(timingsFile(outDir), null);
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return {};
  const out = {};
  for (const [key, value] of Object.entries(raw)) {
    if (Number.isFinite(value) && value > 0) out[key] = Math.round(value);
  }
  return out;
}

/**
 * Reads `timings.json` together with measurement semantics from `timings-meta.json`.
 * Existing history entries without metadata are preserved cleanly as `{ source: 'legacy' }`.
 */
export function readTimingsWithMeta(outDir) {
  const timings = readTimings(outDir);
  const metaRaw = readJson(timingsMetaFile(outDir), null);
  const rawEntries = (metaRaw && typeof metaRaw === 'object' && !Array.isArray(metaRaw) && metaRaw.entries && typeof metaRaw.entries === 'object')
    ? metaRaw.entries
    : {};
  const meta = {};
  for (const [key, ms] of Object.entries(timings)) {
    const entry = rawEntries[key];
    meta[key] = {
      ms,
      source: typeof entry?.source === 'string' ? entry.source : 'legacy',
      updatedAt: typeof entry?.updatedAt === 'string' ? entry.updatedAt : null,
    };
  }
  return { timings, meta };
}

/**
 * Merges valid positive measurements into `timings.json` and records measurement semantics in
 * `timings-meta.json`.
 * - When `prune` is `true` (default, only for complete runs), forgets keys not in `existingKeys`.
 * - When `prune` is `false` (partial retention across healthy shards, #26), preserves all prior
 *   entries for absent, failed, interrupted or filtered keys.
 * - When `lock` is provided, refuses to write if lock ownership was lost (#22).
 */
export function saveTimings(outDir, measured, existingKeys, { lock, prune = true, sources = {} } = {}) {
  if (lock && typeof lock.isOwned === 'function' && !lock.isOwned()) return null;
  const { timings: existing, meta: existingMeta } = readTimingsWithMeta(outDir);
  const validMeasured = {};
  for (const [key, value] of Object.entries(measured ?? {})) {
    if (Number.isFinite(value) && value > 0) validMeasured[key] = Math.round(value);
  }
  const combined = { ...existing, ...validMeasured };
  const keep = prune && Array.isArray(existingKeys) ? new Set(existingKeys) : null;
  const merged = Object.fromEntries(
    Object.entries(combined)
      .filter(([key]) => (!keep || keep.has(key)))
      .sort(([a], [b]) => (a < b ? -1 : 1)),
  );
  const nowIso = new Date().toISOString();
  const nextMetaEntries = {};
  for (const [key, ms] of Object.entries(merged)) {
    if (Object.hasOwn(validMeasured, key)) {
      nextMetaEntries[key] = {
        ms,
        source: typeof sources[key] === 'string' ? sources[key] : (existingMeta[key]?.source ?? 'measured'),
        updatedAt: nowIso,
      };
    } else if (existingMeta[key]) {
      nextMetaEntries[key] = existingMeta[key];
    } else {
      nextMetaEntries[key] = { ms, source: 'legacy', updatedAt: null };
    }
  }
  if (lock && typeof lock.isOwned === 'function' && !lock.isOwned()) return null;
  writeJson(timingsFile(outDir), merged);
  writeJson(timingsMetaFile(outDir), { schemaVersion: 1, entries: nextMetaEntries });
  return merged;
}

/**
 * Publishes `last-run.json` safely: verifies lock ownership (when provided) and refuses to overwrite
 * a newer publication from a successor run.
 * @returns {boolean} true when published, false when skipped due to lost ownership or newer result
 */
export function publishLastRun(outDir, summary, { lock, now = Date.now() } = {}) {
  if (lock && typeof lock.isOwned === 'function' && !lock.isOwned()) return false;
  const file = path.join(outDir, 'last-run.json');
  const existing = readJson(file, null);
  const publishedAtMs = Number.isFinite(summary.publishedAtMs) ? summary.publishedAtMs : now;
  const existingMs = Number.isFinite(existing?.publishedAtMs)
    ? existing.publishedAtMs
    : (existing?.startedAt && Number.isFinite(Date.parse(existing.startedAt)) ? Date.parse(existing.startedAt) + (existing.durationMs ?? 0) : -Infinity);
  if (existing && existing.runId !== summary.runId && existingMs > publishedAtMs) return false;
  const payload = { ...summary, publishedAtMs };
  if (lock && typeof lock.isOwned === 'function' && !lock.isOwned()) return false;
  writeJson(file, payload);
  return true;
}

export const SKIPS_FILE = 'shardstack.skips.json';

/** Allowed skips (`skips: 'file'`): test key → reason. */
export function readSkips(root) {
  const file = path.join(root, SKIPS_FILE);
  if (!existsSync(file)) return {};
  const value = readJson(file, null);
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Error(`${SKIPS_FILE} must map test keys to reasons`);
  for (const [key, reason] of Object.entries(value)) {
    if (typeof reason !== 'string' || !reason.trim()) throw new Error(`${SKIPS_FILE}: ${JSON.stringify(key)} needs a non-empty reason`);
  }
  return value;
}

export { isAlive };
