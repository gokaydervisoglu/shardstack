import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { acquireLock, LockedError, newRunId, readTimings, saveTimings } from '../src/state.mjs';
import { compareVersions, checkNode } from '../src/checks.mjs';
import { availableMemoryGiB, cpuTemperatureC } from '../src/platform.mjs';

test('run ids fit the project id pattern', () => {
  for (let i = 0; i < 50; i++) assert.match(newRunId(), /^[a-z0-9]{8}$/);
});

test('the lock refuses a second live run and takes over a dead one', () => {
  const dir = mkdtempSync(path.join(os.tmpdir(), 'ss-lock-'));
  const release = acquireLock(dir, 'aaaaaaaa');
  assert.throws(() => acquireLock(dir, 'bbbbbbbb'), LockedError);
  release();
  writeFileSync(path.join(dir, 'lock.json'), JSON.stringify({ pid: 999999999, runId: 'dead0000' }));
  acquireLock(dir, 'cccccccc')();
});

test('timings merge and forget removed tests', () => {
  const dir = mkdtempSync(path.join(os.tmpdir(), 'ss-time-'));
  saveTimings(dir, { a: 1, b: 2 }, ['a', 'b']);
  saveTimings(dir, { b: 3 }, ['b']);
  assert.deepEqual(readTimings(dir), { b: 3 });
});

test('version compare and node check', () => {
  assert.ok(compareVersions('2.10.0', '2.9.9') > 0);
  assert.ok(compareVersions('v22.18.0', '22.18.0') === 0);
  assert.equal(checkNode('22.17.1').level, 'fail');
  assert.equal(checkNode('24.0.0').level, 'pass');
});

test('memory reads MemAvailable, else freemem', () => {
  assert.equal(availableMemoryGiB({ meminfo: 'MemTotal: 1 kB\nMemAvailable:    8388608 kB\n' }), 8);
  assert.equal(availableMemoryGiB({ meminfo: null, freemem: 2 * 2 ** 30 }), 2);
});

test('temperature reads the hottest CPU sensor', () => {
  const root = mkdtempSync(path.join(os.tmpdir(), 'ss-hwmon-'));
  for (const [zone, name, temps] of [['hwmon0', 'nvme', [70000]], ['hwmon1', 'coretemp', [55000, 61000]]]) {
    mkdirSync(path.join(root, zone));
    writeFileSync(path.join(root, zone, 'name'), `${name}\n`);
    temps.forEach((t, i) => writeFileSync(path.join(root, zone, `temp${i + 1}_input`), String(t)));
  }
  assert.equal(cpuTemperatureC(root), 61);
});

test('skip reasons must be non-empty strings (#15)', async t => {
  const { readSkips } = await import('../src/state.mjs');
  const dir = mkdtempSync(path.join(os.tmpdir(), 'ss-skips-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  for (const reason of ['', '  ', false, null, 123]) {
    writeFileSync(path.join(dir, 'shardstack.skips.json'), JSON.stringify({ badKey: reason }));
    assert.throws(() => readSkips(dir), /badKey/);
  }
});
