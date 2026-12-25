import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { waitForApp } from '../src/build.mjs';
import { isAlive } from '../src/platform.mjs';
import { run } from '../src/proc.mjs';
import { startStack } from '../src/supabase.mjs';

const action = fileURLToPath(new URL('../action/run.mjs', import.meta.url));

test('proc.run honors pre-aborted signal, terminates full process tree on abort and bounds timeout (#24)', { timeout: 10000 }, async t => {
  const dir = mkdtempSync(path.join(os.tmpdir(), 'ss-cancel-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));

  // 1. Pre-aborted signal spawns zero processes.
  const marker = path.join(dir, 'should-not-exist');
  const pre = new AbortController();
  pre.abort('already-stopped');
  const preRes = await run(process.execPath, ['-e', `require('node:fs').writeFileSync(${JSON.stringify(marker)}, 'x')`], { signal: pre.signal });
  assert.equal(preRes.aborted, true);
  assert.equal(preRes.code, -2);
  assert.equal(existsSync(marker), false);

  // 2. Abort mid-execution terminates BOTH parent and spawned grandchild and waits until exited.
  const pidFile = path.join(dir, 'grandchild.pid');
  const unrelated = spawn(process.execPath, ['-e', 'setTimeout(() => {}, 15000)'], { stdio: 'ignore' });
  t.after(() => { try { unrelated.kill('SIGKILL'); } catch { /* gone */ } });

  const script = `
    const { spawn } = require('node:child_process');
    const fs = require('node:fs');
    const grand = spawn(process.execPath, ['-e', 'setTimeout(() => {}, 30000)'], { stdio: 'ignore' });
    fs.writeFileSync(${JSON.stringify(pidFile)}, String(grand.pid));
    setTimeout(() => {}, 30000);
  `;
  const ac = new AbortController();
  const pending = run(process.execPath, ['-e', script], { signal: ac.signal, graceMs: 1000 });
  const deadline = Date.now() + 3000;
  while (!existsSync(pidFile) && Date.now() < deadline) await new Promise((r) => setTimeout(r, 20));
  const grandPid = Number(readFileSync(pidFile, 'utf8'));
  assert.ok(isAlive(grandPid), 'grandchild should be alive before abort');

  ac.abort('received SIGINT');
  const res = await pending;
  assert.equal(res.aborted, true);
  // Give the OS a brief moment to reap the killed grandchild.
  await new Promise((r) => setTimeout(r, 80));
  assert.equal(isAlive(grandPid), false, 'grandchild process tree must be terminated on abort');
  assert.equal(isAlive(unrelated.pid), true, 'unrelated process must never be stopped');

  // 3. Timeout kills slow child cleanly.
  const timed = await run(process.execPath, ['-e', 'setTimeout(() => {}, 20000)'], { timeoutMs: 120, graceMs: 500 });
  assert.equal(timed.code, 124);
});

test('Supabase startStack and waitForApp immediately honor AbortSignal without starting new work (#24)', async () => {
  const ac = new AbortController();
  ac.abort('received SIGTERM');

  await assert.rejects(
    () => startStack({ index: 1, projectId: 'ss_abrt0001_1' }, {
      root: '/repo',
      workdir: '/nonexistent-workdir',
      exclude: [],
      isolateNetwork: false,
      env: {},
      signal: ac.signal,
    }),
    /run stopped/,
  );

  await assert.rejects(
    () => waitForApp('http://127.0.0.1:65432/', { timeoutSec: 30, signal: ac.signal }),
    /run stopped/,
  );
});

test('GitHub Action forwards SIGTERM (including repeated signals), waits for teardown and reports exit 2 (#24)', { timeout: 10000 }, async t => {
  const cwd = mkdtempSync(path.join(os.tmpdir(), 'ss-action-sig-'));
  t.after(() => rmSync(cwd, { recursive: true, force: true }));
  const pkg = path.join(cwd, 'node_modules/shardstack');
  const dir = path.join(cwd, '.shardstack/runs/sig12345');
  mkdirSync(pkg, { recursive: true });
  mkdirSync(dir, { recursive: true });
  writeFileSync(path.join(pkg, 'package.json'), JSON.stringify({ bin: { shardstack: 'cli.mjs' } }));
  const teardownMarker = path.join(cwd, 'teardown-finished');
  writeFileSync(path.join(pkg, 'cli.mjs'), `
    import { writeFileSync } from 'node:fs';
    import path from 'node:path';
    console.log('shardstack run sig12345: 2 tests');
    let stopping = false;
    const stop = (sig) => {
      if (stopping) return;
      stopping = true;
      setTimeout(() => {
        writeFileSync(${JSON.stringify(teardownMarker)}, sig);
        writeFileSync(path.join(${JSON.stringify(dir)}, 'summary.json'), JSON.stringify({
          runId: 'sig12345', exitCode: 2, durationMs: 120, cleanupFailed: [],
          counts: { passed: 0, failed: 0, skipped: 0, flaky: 0, missing: 2 },
        }));
        process.exit(2);
      }, 150);
    };
    process.on('SIGTERM', stop);
    process.on('SIGINT', stop);
    setTimeout(() => process.exit(0), 10000);
  `);

  const output = path.join(cwd, 'output');
  const summary = path.join(cwd, 'summary');
  const child = spawn(process.execPath, [action], {
    cwd,
    env: { ...process.env, INPUT_OUT_DIR: '.shardstack', GITHUB_OUTPUT: output, GITHUB_STEP_SUMMARY: summary },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  let out = '';
  child.stdout.on('data', (d) => { out += d; });
  const deadline = Date.now() + 3000;
  while (!out.includes('sig12345') && Date.now() < deadline) await new Promise((r) => setTimeout(r, 20));

  // Send SIGTERM twice; Action must NOT die on the second signal before child completes teardown!
  child.kill('SIGTERM');
  await new Promise((r) => setTimeout(r, 40));
  child.kill('SIGTERM');

  const code = await new Promise((resolve) => child.once('close', (c) => resolve(c)));
  assert.equal(code, 2);
  assert.equal(readFileSync(teardownMarker, 'utf8'), 'SIGTERM');
  assert.match(readFileSync(output, 'utf8'), /exit-code=2/);
  assert.match(readFileSync(output, 'utf8'), /run-id=sig12345/);
  assert.match(readFileSync(summary, 'utf8'), /ShardStack · sig12345 · exit 2/);
});

test('GitHub Action degrades gracefully when child is hard-killed before writing summary.json (#24)', { timeout: 10000 }, async t => {
  const cwd = mkdtempSync(path.join(os.tmpdir(), 'ss-action-kill-'));
  t.after(() => rmSync(cwd, { recursive: true, force: true }));
  const pkg = path.join(cwd, 'node_modules/shardstack');
  mkdirSync(pkg, { recursive: true });
  writeFileSync(path.join(pkg, 'package.json'), JSON.stringify({ bin: { shardstack: 'cli.mjs' } }));
  writeFileSync(path.join(pkg, 'cli.mjs'), `
    console.log('shardstack run kil12345: 1 tests');
    process.kill(process.pid, 'SIGKILL');
  `);

  const output = path.join(cwd, 'output');
  const summary = path.join(cwd, 'summary');
  const child = spawn(process.execPath, [action], {
    cwd,
    env: { ...process.env, INPUT_OUT_DIR: '.shardstack', GITHUB_OUTPUT: output, GITHUB_STEP_SUMMARY: summary },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  const code = await new Promise((resolve) => child.once('close', (c) => resolve(c)));
  assert.equal(code, 2);
  assert.match(readFileSync(output, 'utf8'), /exit-code=2/);
  assert.match(readFileSync(summary, 'utf8'), /Run aborted/);
});
