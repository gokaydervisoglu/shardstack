import { test } from 'node:test';
import assert from 'node:assert/strict';
import { moveSelection, screen } from '../src/monitor-screen.mjs';

const run = {
  root: '/work/billing-api', runId: 'abc12345', pid: 8723, state: 'running', alive: true,
  provider: 'mariadb', runner: 'playwright', elapsedMs: 73400, portConflicts: [],
  shards: ['testing', 'testing', 'passed', 'app_starting'].map((state, i) => ({
    index: i + 1, state, elapsedMs: 71200, plannedMs: 108000,
    progress: i === 3 ? null : { completed: [7, 5, 12][i], total: 12 },
    resources: { totalCpuPct: 34.6, totalRamMiB: 1200 },
    cleanup: { state: 'idle', remainingProcesses: 2, containers: 1, networks: 1, volumes: 0 },
    ports: { app: { port: 3101 + i, status: 'bound' }, db: { port: 33101 + i, status: 'listening' } },
    pids: { app: 4321 + i, runner: 5133 + i },
  })),
};
const frame = {
  timestamp: '2026-12-21T10:30:15Z', registryReadable: true, runs: [run],
  host: { cpuThreads: 12, availableRamGiB: 12.4, cpuTempC: 67 },
  staleLeftovers: { containers: 0, volumes: 0, networks: 0 },
};

test('interactive layout fits wide, regular and narrow terminals with pinned controls', () => {
  for (const width of [38, 54, 80, 96, 120]) {
    const { lines } = screen(frame, { width, height: 24, color: false });
    assert.equal(lines.length, 24);
    assert.ok(lines.every(line => line.length < width && !line.includes('\x1b')));
    assert.match(lines[0], /ShardStack/);
    assert.match(lines.at(-1), /q quit/);
    assert.match(lines.join('\n'), /3101✓/);
    assert.match(lines.join('\n'), /PID app 4321/);
    if (width >= 96) assert.match(lines.join('\n'), /━+─+ 7\/12/);
  }
});

test('scrolling preserves the header and footer and reveals expanded detail', () => {
  const opts = { width: 80, height: 13, color: false, detail: 'docker' };
  const top = screen(frame, opts);
  const bottom = screen(frame, { ...opts, offset: 999 });
  assert.ok(bottom.offset > 0);
  assert.equal(top.lines[0], bottom.lines[0]);
  assert.equal(top.lines.at(-1), bottom.lines.at(-1));
  assert.match(bottom.lines.join('\n'), /host processes/);
  assert.match(screen(frame, { ...opts, detail: 'ports' }).lines.join('\n'), /✓ owned/);
});

test('idle and recent states are distinct and external names cannot inject terminal control codes', () => {
  const idle = { ...frame, runs: [] };
  assert.match(screen(idle).lines.join('\n'), /Waiting for a run/);
  const recent = [{ ...run, root: '/x/evil\x1b[2J', alive: false, state: 'finished' }];
  const text = screen(idle, { recent }).lines.join('\n');
  assert.match(text, /Last observed/);
  assert.match(text, /0 runs/);
  assert.match(text, /finished/);
  assert.ok(text.includes('\x1b[38;5;'));
  assert.ok(!text.includes('\x1b[2J'));
});

test('arrows move a small marker without hiding or reordering shards and runs', () => {
  const other = { ...run, root: '/work/shop', runId: 'xyz12345' };
  const runs = [run, other];
  const cursor = moveSelection(runs, null, 1);
  assert.deepEqual(cursor, { runId: run.runId, index: 2 });
  const next = moveSelection(runs, cursor, 'tab');
  assert.deepEqual(next, { runId: other.runId, index: 1 });
  assert.deepEqual(moveSelection(runs, next, -1), { runId: run.runId, index: 4 });
  assert.deepEqual(moveSelection([other, run], cursor), cursor);
  for (const focus of [cursor, next]) {
    const lines = screen({ ...frame, runs }, { cursor: focus, height: 36, color: false }).lines;
    const text = lines.join('\n');
    assert.ok(text.indexOf('billing-api') < text.indexOf('shop'));
    assert.deepEqual(lines.filter(l => /^ [▌›] \d/.test(l)).map(l => l[3]), [...'12341234']);
    assert.equal(lines.filter(l => /^ › \d/.test(l)).length, 1);
    assert.ok(lines.at(-2).includes(focus.runId + ' / #' + focus.index));
  }
});

test('selection follows expanded shard rows on small terminals and returns to the run header', () => {
  const options = { height: 14, width: 48, color: false, detail: 'docker', follow: true };
  const cursor = moveSelection([run], null, -1);
  const last = screen(frame, { ...options, cursor });
  assert.ok(last.offset > 0);
  assert.match(last.lines.join('\n'), /› 4 +● app starting/);
  assert.match(last.lines.join('\n'), /host processes/);
  const first = screen(frame, { ...options, cursor: moveSelection([run], cursor, 1), offset: last.offset });
  assert.match(first.lines.join('\n'), /billing-api/);
  assert.match(first.lines.join('\n'), /› 1 +● testing/);
});
