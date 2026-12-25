import { spawn } from 'node:child_process';
import { appendFileSync, existsSync, readFileSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import path from 'node:path';
import { createInterface } from 'node:readline';

const env = process.env;
const read = file => JSON.parse(readFileSync(file, 'utf8'));

function output(name, value) {
  if (/[\r\n]/.test(String(value))) throw new Error('Invalid output path');
  appendFileSync(env.GITHUB_OUTPUT, `${name}=${value}\n`);
}

function report(id, code, receivedSignal = null) {
  const dir = path.resolve(env.INPUT_OUT_DIR || '.shardstack', 'runs', id);
  const file = path.join(dir, 'summary.json');
  if (!existsSync(file)) {
    output('run-id', id);
    const reason = receivedSignal ? `terminated after ${receivedSignal}` : 'no summary written';
    appendFileSync(env.GITHUB_STEP_SUMMARY, `### ShardStack · ${id} · exit ${code}\n\nRun aborted (${reason}).\n`);
    return;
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
  const incomplete = Array.isArray(summary.cleanupFailed) ? summary.cleanupFailed.filter(Number.isSafeInteger) : [];
  if (incomplete.length) lines.push(`Cleanup incomplete on shards ${incomplete.join(', ')}. Inspect resources and run "npx shardstack clean" before reuse.`, '');
  // status.json is best-effort. Only numeric counters and known states enter the public report.
  try {
    const status = read(path.join(dir, 'status.json'));
    if (status.runId !== id) throw new Error('Run status mismatch');
    const shards = status.shards.map(s => {
      const state = ['passed', 'failed', 'setup_failed', 'aborted', 'cancelled'].includes(s.state) ? s.state : 'unknown';
      const cleanup = ['done', 'incomplete', 'not_started'].includes(s.cleanup) ? s.cleanup : 'unknown';
      return { index: Number(s.index), state, cleanup, conflict: s.conflict === true,
        elapsedMs: s.ended - status.started, testStartedAt: ['passed', 'failed'].includes(state) ? s.stepStarted : null,
        testMs: ['passed', 'failed'].includes(state) ? s.ended - s.stepStarted : null };
    });
    const artifact = path.join(dir, 'shard-metrics.json');
    writeFileSync(artifact, JSON.stringify({ runId: id, durationMs: summary.durationMs, shards }, null, 2), { flag: 'wx', mode: 0o600 });
    output('shard-report', artifact);
    lines.push('| Shard | State | Elapsed ms | Test ms | Port conflict | Cleanup |', '|---:|---|---:|---:|---|---|');
    for (const s of shards) lines.push(`| ${s.index} | ${s.state} | ${s.elapsedMs} | ${s.testMs ?? '—'} | ${s.conflict} | ${s.cleanup} |`);
  } catch {
    lines.push('Shard metrics unavailable.');
  }
  appendFileSync(env.GITHUB_STEP_SUMMARY, lines.join('\n') + '\n');
}

async function main() {
  const require = createRequire(path.resolve('package.json'));
  const manifest = require.resolve('shardstack/package.json');
  const cli = path.resolve(path.dirname(manifest), read(manifest).bin.shardstack);
  const args = [cli, 'run'];
  if (env.INPUT_SHARDS) args.push('--shards', env.INPUT_SHARDS);
  if (env.INPUT_FILES) args.push('--files', env.INPUT_FILES);
  const child = spawn(process.execPath, args, { stdio: ['ignore', 'pipe', 'inherit'], env: { ...env, NO_COLOR: '1' } });
  const exit = new Promise((resolve, reject) => {
    child.once('error', reject);
    child.once('close', code => resolve(code ?? 2));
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
  if (id) report(id, code, receivedSignal);
  else appendFileSync(env.GITHUB_STEP_SUMMARY, `### ShardStack · no run started · exit ${code}${receivedSignal ? ` (${receivedSignal})` : ''}\n`);
  return code;
}

try {
  process.exitCode = await main();
} catch (error) {
  console.error('ShardStack Action:', error.message);
  process.exitCode = 2;
}
