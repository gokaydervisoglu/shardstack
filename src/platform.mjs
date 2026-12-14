// Everything that differs between operating systems lives here: reading free memory and CPU temperature,
// counting free file-watch instances, starting a process tree and stopping it again, and linking a
// directory. The rest of the package only calls these functions.
import os from 'node:os';
import { cpSync, existsSync, openSync, readdirSync, readFileSync, statfsSync, symlinkSync } from 'node:fs';
import { spawn, spawnSync } from 'node:child_process';
import { Worker } from 'node:worker_threads';

export const platform = process.platform;
export const isWindows = platform === 'win32';

const GiB = 2 ** 30;

/**
 * Memory that can be given to new processes without swapping, in GiB. Linux reports MemAvailable,
 * which counts reclaimable cache; elsewhere os.freemem() is the best portable figure (it is lower,
 * so the automatic shard count errs on the safe side).
 * @param {{ meminfo?: string | null, freemem?: number }} [probe] injected values for tests
 */
export function availableMemoryGiB(probe = {}) {
  const meminfo = probe.meminfo !== undefined ? probe.meminfo : readIfExists('/proc/meminfo');
  const kib = meminfo ? Number(/^MemAvailable:\s+(\d+)\s*kB/m.exec(meminfo)?.[1]) : NaN;
  const bytes = Number.isFinite(kib) ? kib * 1024 : (probe.freemem ?? os.freemem());
  return round1(bytes / GiB);
}

/** Free disk space under `dir`, in GiB. */
export function freeDiskGiB(dir) {
  const fs = statfsSync(dir);
  return round1((fs.bavail * fs.bsize) / GiB);
}

/** Logical CPUs available to this process. */
export const cpuThreads = () => (typeof os.availableParallelism === 'function' ? os.availableParallelism() : os.cpus().length);

const CPU_SENSORS = /^(coretemp|k10temp|zenpower|cpu_thermal|soc_thermal|cpu)$/;

/**
 * Hottest CPU sensor in °C, or null where the system does not expose one to normal users
 * (macOS, Windows, most VMs and WSL). A null reading switches the temperature guard off.
 * @param {string} [hwmon] sysfs root, injectable for tests
 */
export function cpuTemperatureC(hwmon = '/sys/class/hwmon') {
  if (platform !== 'linux' && hwmon === '/sys/class/hwmon') return null;
  try {
    for (const zone of readdirSync(hwmon)) {
      const dir = `${hwmon}/${zone}`;
      const name = readIfExists(`${dir}/name`)?.trim();
      if (!name || !CPU_SENSORS.test(name)) continue;
      const values = readdirSync(dir).filter((f) => /^temp\d+_input$/.test(f)).map((f) => Number(readFileSync(`${dir}/${f}`, 'utf8')) / 1000).filter(Number.isFinite);
      if (values.length) return Math.round(Math.max(...values));
    }
  } catch { /* no sensors */ }
  return null;
}

// libuv holds one inotify instance per event loop that watches something, so a worker thread that
// opens a watch holds exactly one, or fails with EMFILE once the per-user limit is reached.
const WATCH_PROBE = `
  const fail = () => process.exit(3);
  process.on('uncaughtException', fail);
  try { require('node:fs').watch(${JSON.stringify(os.tmpdir())}, () => {}).on('error', fail); } catch { fail(); }
  require('node:worker_threads').parentPort.postMessage('open');
  setInterval(() => {}, 60000);
`;

/**
 * How many more inotify instances this user can open, counted by opening up to `limit` of them and
 * closing them again. Infinity where inotify limits do not apply.
 * @returns {Promise<number>}
 */
export function freeWatchInstances(limit = 64) {
  if (platform !== 'linux') return Promise.resolve(Infinity);
  if (limit <= 0) return Promise.resolve(0);
  return new Promise((resolve) => {
    const probes = [];
    let open = 0;
    let done = false;
    const finish = () => {
      if (done) return;
      done = true;
      Promise.allSettled(probes.map((p) => p.worker.terminate())).then(() => resolve(open));
    };
    for (let i = 0; i < limit; i++) {
      const probe = { settled: false, worker: new Worker(WATCH_PROBE, { eval: true }) };
      probe.worker.on('message', () => { if (probe.settled) return; probe.settled = true; open++; if (probes.every((p) => p.settled)) finish(); });
      probe.worker.on('exit', () => { if (probe.settled) return; probe.settled = true; finish(); });
      probe.worker.on('error', () => { if (probe.settled) return; probe.settled = true; finish(); });
      probes.push(probe);
    }
  });
}

/**
 * Starts a command whose output goes to `logPath`, as a tree that stopTree() can end as a whole:
 * its own process group on POSIX; on Windows the tree is ended with taskkill.
 * @param {string} command shell command line
 * @param {{ cwd: string, env: NodeJS.ProcessEnv, logPath: string }} options
 */
export function startTree(command, { cwd, env, logPath }) {
  const log = openSync(logPath, 'a', 0o600);
  return spawn(command, { cwd, env, shell: true, detached: !isWindows, windowsHide: true, stdio: ['ignore', log, log] });
}

/** Resolves with the exit code once `child` has exited. */
export function exited(child) {
  if (child.exitCode !== null || child.signalCode !== null) return Promise.resolve(child.exitCode ?? 128);
  return new Promise((resolve) => {
    child.once('error', () => resolve(-1));
    child.once('close', (code, signal) => resolve(code ?? (signal ? 128 : 1)));
  });
}

/**
 * Ends a tree started by startTree(): asks first (SIGTERM, or SIGINT when `gentle`), and forces it
 * after `graceMs`. On Windows taskkill /T ends the whole tree at once.
 */
export async function stopTree(child, { graceMs = 10000, gentle = false } = {}) {
  if (!child?.pid || child.exitCode !== null || child.signalCode !== null) return;
  const done = exited(child);
  if (isWindows) {
    spawnSync('taskkill', ['/pid', String(child.pid), '/T', '/F'], { stdio: 'ignore', windowsHide: true });
    await done;
    return;
  }
  const signal = (name) => { try { process.kill(-child.pid, name); } catch { /* already gone */ } };
  signal(gentle ? 'SIGINT' : 'SIGTERM');
  const force = setTimeout(() => signal('SIGKILL'), graceMs);
  await done;
  clearTimeout(force);
}

/** Links `target` at `link`; where symlinks need extra rights (Windows), copies instead. */
export function linkOrCopy(target, link) {
  if (!existsSync(target)) return;
  try {
    symlinkSync(target, link, isWindows ? 'junction' : undefined);
  } catch {
    cpSync(target, link, { recursive: true });
  }
}

/** True when a process with this pid is alive (or exists but belongs to someone else). */
export function isAlive(pid) {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try { process.kill(pid, 0); return true; } catch (error) { return error.code === 'EPERM'; }
}

function readIfExists(file) {
  try { return readFileSync(file, 'utf8'); } catch { return null; }
}

const round1 = (n) => Math.round(n * 10) / 10;
