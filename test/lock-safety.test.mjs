import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  acquireAppLock,
  acquireLock,
  cleanStaleLock,
  LockedError,
  publishLastRun,
  readJson,
  readTimings,
  saveTimings,
} from '../src/state.mjs';

const stateModUrl = new URL('../src/state.mjs', import.meta.url).href;

test('two processes racing against a stale lock and a partially written lock yield exactly one critical-section owner (#22)', { timeout: 10000 }, async t => {
  const dir = mkdtempSync(path.join(os.tmpdir(), 'ss-lockrace-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));

  const worker = `
    import { appendFileSync } from 'node:fs';
    import { acquireLock, LockedError } from ${JSON.stringify(stateModUrl)};
    const [outDir, runId, logFile] = process.argv.slice(1);
    try {
      const release = acquireLock(outDir, runId, { partialGraceMs: 40 });
      appendFileSync(logFile, JSON.stringify({ runId, event: 'acquired', ts: Date.now() }) + '\\n');
      await new Promise(r => setTimeout(r, 180));
      if (!release.isOwned()) throw new Error('ownership lost during critical section');
      appendFileSync(logFile, JSON.stringify({ runId, event: 'releasing', ts: Date.now() }) + '\\n');
      release();
    } catch (err) {
      if (err instanceof LockedError) {
        appendFileSync(logFile, JSON.stringify({ runId, event: 'locked', ts: Date.now() }) + '\\n');
        process.exit(0);
      }
      throw err;
    }
  `;

  const runRace = async (subDir, setup) => {
    const outDir = path.join(dir, subDir);
    const logFile = path.join(dir, `${subDir}.jsonl`);
    mkdirSync(outDir, { recursive: true });
    setup(outDir);

    const launch = (runId) => new Promise((resolve, reject) => {
      const child = spawn(process.execPath, ['--input-type=module', '-e', worker, outDir, runId, logFile], { stdio: ['ignore', 'pipe', 'pipe'] });
      let err = '';
      child.stderr.on('data', (d) => { err += d; });
      child.once('close', (code) => (code === 0 ? resolve() : reject(new Error(`${runId} exit ${code}: ${err}`))));
    });

    await Promise.all([launch('race0001'), launch('race0002'), launch('race0003')]);
    const events = readFileSync(logFile, 'utf8').trim().split('\n').map((l) => JSON.parse(l));
    const acquired = events.filter((e) => e.event === 'acquired');
    const locked = events.filter((e) => e.event === 'locked');
    assert.equal(acquired.length, 1, `expected exactly 1 winner in ${subDir}, got ${acquired.length}`);
    assert.equal(locked.length, 2, `expected 2 locked contenders in ${subDir}, got ${locked.length}`);
    assert.equal(existsSync(path.join(outDir, 'lock.d')), false);
    assert.equal(existsSync(path.join(outDir, 'lock.json')), false);
  };

  // Case 1: Stale lock.d with dead PID.
  await runRace('stale-dir', (outDir) => {
    mkdirSync(path.join(outDir, 'lock.d'));
    writeFileSync(path.join(outDir, 'lock.d/owner.json'), JSON.stringify({ token: 'deadbeef00112233', pid: 999999999, runId: 'dead0001' }));
  });

  // Case 2: Partially written / truncated owner.json in lock.d.
  await runRace('partial-dir', (outDir) => {
    mkdirSync(path.join(outDir, 'lock.d'));
    writeFileSync(path.join(outDir, 'lock.d/owner.json'), '{"pid": 123');
  });

  // Case 3: Partially written legacy lock.json.
  await runRace('partial-legacy', (outDir) => {
    writeFileSync(path.join(outDir, 'lock.json'), '{"runId": "half');
  });
});

test('PID reuse takeover, late release cannot delete successor lock, and late writer cannot overwrite newer results (#22)', t => {
  const dir = mkdtempSync(path.join(os.tmpdir(), 'ss-pidreuse-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));

  // 1. Original owner acquires lock with startTime "boot:100".
  const oldRelease = acquireLock(dir, 'old00001', {
    probe: { isAlive: () => true, processStartTime: () => 'boot:100' },
  });
  assert.equal(oldRelease.isOwned(), true);

  // 2. Same PID is alive, but OS startTime is now "boot:200" (PID reuse!) -> successor safely takes over!
  const newRelease = acquireLock(dir, 'new00002', {
    probe: { isAlive: () => true, processStartTime: () => 'boot:200' },
  });
  assert.equal(newRelease.isOwned(), true);
  assert.equal(oldRelease.isOwned(), false, 'previous owner must detect lost ownership');

  // 3. Late release from previous owner must NOT delete successor's lock.d or lock.json!
  oldRelease();
  assert.equal(newRelease.isOwned(), true);
  assert.equal(readJson(path.join(dir, 'lock.json'), null)?.runId, 'new00002');

  // 4. Successor publishes timings & last-run; late writer with stale handle cannot overwrite either.
  assert.deepEqual(saveTimings(dir, { a: 500 }, ['a'], { lock: newRelease }), { a: 500 });
  assert.equal(publishLastRun(dir, { runId: 'new00002', ok: true, publishedAtMs: 2000 }, { lock: newRelease }), true);

  assert.equal(saveTimings(dir, { a: 999 }, ['a'], { lock: oldRelease }), null);
  assert.equal(publishLastRun(dir, { runId: 'old00001', ok: false, publishedAtMs: 1000 }, { lock: oldRelease }), false);
  // Even without a lock handle, an older timestamp cannot clobber a newer published result.
  assert.equal(publishLastRun(dir, { runId: 'old00001', ok: false, publishedAtMs: 1500 }), false);

  assert.deepEqual(readTimings(dir), { a: 500 });
  assert.equal(readJson(path.join(dir, 'last-run.json'), null)?.runId, 'new00002');
  newRelease();
});

test('shared app directory lock serializes custom outDirs while distinct worktrees stay independent (#22)', t => {
  const dir = mkdtempSync(path.join(os.tmpdir(), 'ss-scopes-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const locksDir = path.join(dir, 'locks');
  const appA = path.join(dir, 'wt-a/app');
  const appB = path.join(dir, 'wt-b/app');
  const out1 = path.join(dir, 'out-1');
  const out2 = path.join(dir, 'out-2');
  mkdirSync(appA, { recursive: true });
  mkdirSync(appB, { recursive: true });

  // Run 1 locks appA + out1.
  const appLock1 = acquireAppLock(appA, 'run10001', { locksDir });
  const outLock1 = acquireLock(out1, 'run10001');

  // Run 2 targeting the SAME appA with a DIFFERENT custom outDir (out2) is blocked on appA!
  assert.throws(() => acquireAppLock(appA, 'run20002', { locksDir }), LockedError);

  // Run 3 targeting a DISTINCT worktree (appB) + out2 runs freely!
  const appLock3 = acquireAppLock(appB, 'run30003', { locksDir });
  const outLock3 = acquireLock(out2, 'run30003');
  assert.equal(appLock3.isOwned(), true);
  assert.equal(outLock3.isOwned(), true);

  appLock3();
  outLock3();
  appLock1();
  outLock1();
});

test('cleanStaleLock never removes a live lock and atomically removes stale locks (#22)', t => {
  const dir = mkdtempSync(path.join(os.tmpdir(), 'ss-cleanlock-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));

  const release = acquireLock(dir, 'live0001');
  assert.deepEqual(cleanStaleLock(dir), { removed: false, live: true });
  assert.equal(release.isOwned(), true);
  release();

  // Stale lock.d removed cleanly.
  mkdirSync(path.join(dir, 'lock.d'));
  writeFileSync(path.join(dir, 'lock.d/owner.json'), JSON.stringify({ token: '0123456789abcdef', pid: 999999999, runId: 'dead0001' }));
  writeFileSync(path.join(dir, 'lock.json'), JSON.stringify({ token: '0123456789abcdef', pid: 999999999, runId: 'dead0001' }));
  assert.deepEqual(cleanStaleLock(dir), { removed: true, live: false });
  assert.equal(existsSync(path.join(dir, 'lock.d')), false);
  assert.equal(existsSync(path.join(dir, 'lock.json')), false);

  // Legacy stale lock.json removed cleanly.
  writeFileSync(path.join(dir, 'lock.json'), JSON.stringify({ pid: 999999999, runId: 'dead0002' }));
  assert.deepEqual(cleanStaleLock(dir), { removed: true, live: false });
  assert.equal(existsSync(path.join(dir, 'lock.json')), false);
});
