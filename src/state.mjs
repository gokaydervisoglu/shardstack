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

const readJson = (file, fallback) => {
  try { return JSON.parse(readFileSync(file, 'utf8')); } catch { return fallback; }
};

/** Writes JSON through a temporary file, so a reader never sees half a file. */
export function writeJson(file, value) {
  mkdirSync(path.dirname(file), { recursive: true });
  const tmp = `${file}.${process.pid}.tmp`;
  writeFileSync(tmp, `${JSON.stringify(value, null, 2)}\n`);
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
      writeFileSync(file, JSON.stringify({ pid: process.pid, runId, startedAt: new Date().toISOString() }), { flag: 'wx' });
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

/** The machine-wide registry of runs, shared by every repository on this machine. */
export const registryDir = () => path.join(os.tmpdir(), 'shardstack-runs');

export function registerRun(runId, root) {
  const file = path.join(registryDir(), `${runId}.json`);
  writeJson(file, { runId, pid: process.pid, root, startedAt: new Date().toISOString() });
  return () => rmSync(file, { force: true });
}

/** Run ids whose process is still alive; entries of dead runs are dropped. */
export function liveRunIds() {
  const live = new Set();
  let names = [];
  try { names = readdirSync(registryDir()); } catch { return live; }
  for (const name of names.filter((n) => n.endsWith('.json'))) {
    const entry = readJson(path.join(registryDir(), name), null);
    if (entry && isAlive(entry.pid)) live.add(entry.runId);
    else rmSync(path.join(registryDir(), name), { force: true });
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
  return value;
}
