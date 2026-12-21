// Run on an isolated Linux runner. Host-wide counters include Docker and background work.
import { readFileSync, writeFileSync } from 'node:fs';
import { spawn } from 'node:child_process';
import { availableParallelism, totalmem } from 'node:os';

function sample() {
  const times = readFileSync('/proc/stat', 'utf8').split('\n')[0].trim().split(/\s+/).slice(1, 9).map(Number);
  const available = Number(/^MemAvailable:\s+(\d+)/m.exec(readFileSync('/proc/meminfo', 'utf8'))[1]);
  return {
    at: performance.now(),
    total: times.reduce((sum, n) => sum + n, 0),
    idle: times[3] + times[4],
    usedMiB: totalmem() / 1048576 - available / 1024,
  };
}

const [file, command, ...args] = process.argv.slice(2);
if (!file || !command) throw new Error('Usage: node sample.mjs output.json command [args...]');
const samples = [sample()];
const timer = setInterval(() => samples.push(sample()), 500);
const child = spawn(command, args, { stdio: 'inherit' });
for (const signal of ['SIGTERM', 'SIGINT']) process.once(signal, () => child.kill(signal));
child.on('error', error => console.error(error.message));
child.once('close', code => {
  clearInterval(timer);
  samples.push(sample());
  const first = samples[0], last = samples.at(-1);
  const elapsedMs = last.at - first.at;
  let area = 0;
  const peaks = [];
  for (let i = 1; i < samples.length; i++) {
    const prev = samples[i - 1], next = samples[i];
    const ticks = next.total - prev.total;
    if (ticks > 0) peaks.push(100 * (1 - (next.idle - prev.idle) / ticks));
    area += (next.usedMiB + prev.usedMiB) / 2 * (next.at - prev.at);
  }
  const result = {
    scope: 'linux-host', cpuThreads: availableParallelism(), ramMiB: totalmem() / 1048576,
    elapsedMs, exitCode: code ?? 2, intervals: samples.length - 1,
    cpuMeanPct: 100 * (1 - (last.idle - first.idle) / (last.total - first.total)),
    cpuPeakPct: peaks.length ? Math.max(...peaks) : null,
    ramMeanMiB: area / elapsedMs, ramPeakMiB: Math.max(...samples.map(s => s.usedMiB)),
  };
  writeFileSync(file, JSON.stringify(result, null, 2), { flag: 'wx' });
  process.exitCode = result.exitCode < 0 ? 2 : result.exitCode;
});
