// What a run keeps on disk: the repository lock (one run per repository at a time), the machine-wide
// list of live runs (so cleaning up never touches a run that is still going, in this repository or
// another), recorded test durations, and the allowed-skips file.
import { randomBytes } from 'node:crypto';
import { existsSync, mkdirSync, readdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { isAlive } from './platform.mjs';

export const newRunId = () => {
  const alphabet = 'abcdefghijklmnopqrstuvwxyz0123456789';
  return [...randomBytes(8)].map((b) => alphabet[b % alphabet.length]).join('');
};

export const readJson = (file, fallback) => {
  try { return JSON.parse(readFileSync(file, 'utf8')); } catch { return fallback; }
};

/** Writes JSON through a temporary file with owner-only permissions, so a reader never sees half a file. */
export function writeJson(file, value, { dirMode } = {}) {
  mkdirSync(path.dirname(file), dirMode ? { recursive: true, mode: dirMode } : { recursive: true });
  const tmp = `${file}.${process.pid}.tmp`;
  writeFileSync(tmp, `${JSON.stringify(value, null, 2)}\n`, { mode: 0o600 });
  renameSync(tmp, file);
}

export class LockedError extends Error {}

/**
 * Takes the repository lock. A lock whose process is gone is taken over.
 * @returns {() => void} release
 */
export function acquireLock(outDir, runId) {
  mkdirSync(outDir, { recursive: true });
  const file = path.join(outDir, 'lock.json');
  for (let attempt = 0; attempt < 2; attempt++) {
    try {
      writeFileSync(file, JSON.stringify({ pid: process.pid, runId, startedAt: new Date().toISOString() }), { flag: 'wx', mode: 0o600 });
      return () => { if (readJson(file, {}).runId === runId) rmSync(file, { force: true }); };
    } catch (error) {
      if (error.code !== 'EEXIST') throw error;
      const held = readJson(file, null);
      if (held && isAlive(held.pid)) throw new LockedError(`another shardstack run (${held.runId}, pid ${held.pid}) is using this repository since ${held.startedAt}`);
      rmSync(file, { force: true });
    }
  }
  throw new LockedError('could not take the repository lock');
}

/** Stable owner identity for the current OS account (used to scope run registry and Docker labels). */
export function ownerId() {
  if (typeof process.getuid === 'function') return `uid-${process.getuid()}`;
  const raw = process.env.USERNAME || process.env.USER || 'user';
  return `user-${raw.toLowerCase().replace(/[^a-z0-9_.-]/g, '_')}`;
}

/** Per-user registry of live runs on this machine, isolated by OS owner to avoid /tmp collisions. */
export const registryDir = () => path.join(os.tmpdir(), `shardstack-runs-${ownerId()}`);

export function registerRun(runId, root, runDir) {
  const file = path.join(registryDir(), `${runId}.json`);
  writeJson(file, { runId, pid: process.pid, owner: ownerId(), root, runDir, startedAt: new Date().toISOString() }, { dirMode: 0o700 });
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
      entries.push({ ...entry, alive: isAlive(entry.pid) });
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
    if (entry && isAlive(entry.pid)) live.add(entry.runId);
    else if (entry) rmSync(path.join(dir, name), { force: true });
  }
  return live;
}

export const timingsFile = (outDir) => path.join(outDir, 'timings.json');
export const readTimings = (outDir) => readJson(timingsFile(outDir), {});

/** Keeps the durations of tests that still exist; new measurements replace old ones. */
export function saveTimings(outDir, measured, existingKeys) {
  const keep = new Set(existingKeys);
  const merged = Object.fromEntries(Object.entries({ ...readTimings(outDir), ...measured }).filter(([key]) => keep.has(key)).sort(([a], [b]) => (a < b ? -1 : 1)));
  writeJson(timingsFile(outDir), merged);
  return merged;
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
