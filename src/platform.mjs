// Everything that differs between operating systems lives here: reading free memory and CPU temperature,
// counting free file-watch instances, starting a process tree and stopping it again, and linking a
// directory. The rest of the package only calls these functions.
import os from 'node:os';
import net from 'node:net';
import { cpSync, existsSync, openSync, readdirSync, readFileSync, statfsSync, symlinkSync } from 'node:fs';
import { spawn, spawnSync } from 'node:child_process';
import { Worker } from 'node:worker_threads';

export const platform = process.platform;
export const isWindows = platform === 'win32';

const GiB = 2 ** 30;

/** Resolves `true` after `ms`, or `false` immediately if `signal` aborts. */
export function abortableSleep(ms, signal = null) {
  if (signal?.aborted) return Promise.resolve(false);
  return new Promise((resolve) => {
    const onAbort = () => {
      clearTimeout(timer);
      resolve(false);
    };
    const timer = setTimeout(() => {
      signal?.removeEventListener('abort', onAbort);
      resolve(true);
    }, ms);
    signal?.addEventListener('abort', onAbort, { once: true });
  });
}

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

/**
 * Starts an executable directly with an argument array (no shell), logging to `logPath`, in its
 * own process tree so stopTree() can end it cleanly without shell-escaping hazards.
 * @param {string} bin
 * @param {string[]} args
 * @param {{ cwd: string, env: NodeJS.ProcessEnv, logPath: string }} options
 */
export function startProcess(bin, args, { cwd, env, logPath }) {
  const log = openSync(logPath, 'a', 0o600);
  return spawn(bin, args, { cwd, env, shell: false, detached: !isWindows, windowsHide: true, stdio: ['ignore', log, log] });
}

/** Resolves with the exit code once `child` has exited. */
export function exited(child) {
  if (child.exitCode !== null || child.signalCode !== null) return Promise.resolve(child.exitCode ?? 128);
  return new Promise((resolve) => {
    child.once('error', () => resolve(-1));
    child.once('close', (code, signal) => resolve(code ?? (signal ? 128 : 1)));
  });
}

function isProcessGroupAlive(pid) {
  if (isWindows || !Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(-pid, 0);
    return true;
  } catch (err) {
    return err?.code !== 'ESRCH';
  }
}

const waitRef = (ms) => {
  let timer;
  const promise = new Promise((resolve) => { timer = setTimeout(resolve, ms); });
  return { promise, cancel: () => clearTimeout(timer) };
};

const raceWithTimeout = async (promise, ms) => {
  const w = waitRef(ms);
  try { await Promise.race([promise, w.promise]); }
  finally { w.cancel(); }
};

/**
 * Ends a tree started by startTree(): asks first (SIGTERM, or SIGINT when `gentle`), verifies the
 * entire POSIX process group exits even if the shell leader dies early, and forces SIGKILL after
 * `graceMs` when descendants survive. Keeps polling timers referenced so Node cannot exit early
 * before verification completes. Returns `true` when verified gone, `false` if still alive.
 */
export async function stopTree(child, { graceMs = 10000, gentle = false } = {}) {
  if (!child?.pid) return true;
  if (child.__ssTreeStopped) return true;
  const done = exited(child);
  if (isWindows) {
    if (child.exitCode === null && child.signalCode === null) {
      spawnSync('taskkill', ['/pid', String(child.pid), '/T', '/F'], { stdio: 'ignore', windowsHide: true });
      await done;
    }
    child.__ssTreeStopped = true;
    return true;
  }
  const signal = (name) => { try { process.kill(-child.pid, name); } catch { /* already gone */ } };
  if (child.exitCode === null && child.signalCode === null) {
    signal(gentle ? 'SIGINT' : 'SIGTERM');
  } else if (!isProcessGroupAlive(child.pid)) {
    child.__ssTreeStopped = true;
    return true;
  } else {
    signal(gentle ? 'SIGINT' : 'SIGTERM');
  }
  const deadline = Date.now() + Math.max(0, graceMs);
  await raceWithTimeout(done, Math.max(0, graceMs));
  while (isProcessGroupAlive(child.pid) && Date.now() < deadline) {
    await waitRef(50).promise;
  }
  if (isProcessGroupAlive(child.pid)) {
    signal('SIGKILL');
    const killDeadline = Date.now() + 2000;
    await raceWithTimeout(done, 2000);
    while (isProcessGroupAlive(child.pid) && Date.now() < killDeadline) {
      await waitRef(50).promise;
    }
  }
  const gone = !isProcessGroupAlive(child.pid);
  if (gone) child.__ssTreeStopped = true;
  return gone;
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

/**
 * Opaque start-time identity for `pid` so stale locks and reservations can detect PID reuse.
 * Returns null where the OS does not expose start time cleanly.
 */
export function processStartTime(pid, probe = {}) {
  if (!Number.isInteger(pid) || pid <= 0) return null;
  if (probe.stat !== undefined) {
    if (!probe.stat) return null;
    const end = probe.stat.lastIndexOf(')');
    if (end === -1) return null;
    const fields = probe.stat.slice(end + 2).trim().split(/\s+/);
    return fields[19] && /^\d+$/.test(fields[19]) ? `linux:${fields[19]}` : null;
  }
  if (platform === 'linux') {
    const raw = readIfExists(`/proc/${pid}/stat`);
    if (!raw) return null;
    const end = raw.lastIndexOf(')');
    if (end === -1) return null;
    const fields = raw.slice(end + 2).trim().split(/\s+/);
    return fields[19] && /^\d+$/.test(fields[19]) ? `linux:${fields[19]}` : null;
  }
  if (platform === 'darwin') {
    const r = spawnSync('ps', ['-o', 'lstart=', '-p', String(pid)], { encoding: 'utf8', timeout: 2000, stdio: ['ignore', 'pipe', 'ignore'] });
    const text = r.status === 0 ? r.stdout.trim() : '';
    return text ? `darwin:${text}` : null;
  }
  return null;
}

/**
 * Checks whether `pid` is still alive AND (when `expectedStart` is recorded and readable on this OS)
 * still refers to the same process instance rather than a recycled PID.
 */
export function isProcessAlive(pid, expectedStart = null, probe = {}) {
  const alive = probe.isAlive ? probe.isAlive(pid) : isAlive(pid);
  if (!alive) return false;
  if (expectedStart) {
    const current = probe.processStartTime ? probe.processStartTime(pid) : processStartTime(pid);
    if (current && current !== expectedStart) return false;
  }
  return true;
}

/**
 * Reads the host's dynamic/ephemeral outbound port range `[lo, hi]`, or `null` when unavailable.
 * Never assumes a universal OS default threshold.
 */
export function ephemeralPortRange(probe = {}) {
  const p = probe.platform ?? platform;
  if (p === 'linux') {
    const raw = probe.linuxRange !== undefined ? probe.linuxRange : readIfExists('/proc/sys/net/ipv4/ip_local_port_range');
    if (!raw) return null;
    const m = /^\s*(\d+)\s+(\d+)\s*$/.exec(raw);
    if (!m) return null;
    const lo = Number(m[1]);
    const hi = Number(m[2]);
    return Number.isInteger(lo) && Number.isInteger(hi) && lo >= 1 && hi <= 65535 && lo <= hi ? [lo, hi] : null;
  }
  if (p === 'darwin') {
    const readSysctl = (key) => {
      const r = spawnSync('sysctl', ['-n', key], { encoding: 'utf8', timeout: 2000, stdio: ['ignore', 'pipe', 'ignore'] });
      return r.status === 0 ? r.stdout.trim() : null;
    };
    const first = probe.darwinFirst !== undefined ? probe.darwinFirst : readSysctl('net.inet.ip.portrange.first');
    const last = probe.darwinLast !== undefined ? probe.darwinLast : readSysctl('net.inet.ip.portrange.last');
    const lo = Number(first);
    const hi = Number(last);
    return Number.isInteger(lo) && Number.isInteger(hi) && lo >= 1 && hi <= 65535 && lo <= hi ? [lo, hi] : null;
  }
  return null;
}

/** Reads Linux `ip_local_reserved_ports` ranges (`Array<[number, number]>`), or `[]` when unavailable. */
export function reservedPortRanges(probe = {}) {
  const p = probe.platform ?? platform;
  if (p !== 'linux') return [];
  const raw = probe.linuxReserved !== undefined ? probe.linuxReserved : readIfExists('/proc/sys/net/ipv4/ip_local_reserved_ports');
  if (!raw || !raw.trim()) return [];
  const ranges = [];
  for (const part of raw.trim().split(',')) {
    const item = part.trim();
    if (!item) continue;
    const m = /^(\d+)(?:-(\d+))?$/.exec(item);
    if (!m) continue;
    const lo = Number(m[1]);
    const hi = m[2] ? Number(m[2]) : lo;
    if (lo >= 1 && hi <= 65535 && lo <= hi) ranges.push([lo, hi]);
  }
  return ranges;
}

/**
 * Verifies that `127.0.0.1:<port>` is not already bound by another listener on this machine.
 * Prevents a shard's readiness check from accepting an unrelated pre-existing server.
 */
export function checkPortFree(port, host = '127.0.0.1') {
  return new Promise((resolve, reject) => {
    const server = net.createServer();
    server.unref();
    server.once('error', (err) => {
      if (err.code === 'EADDRINUSE') reject(new Error(`port ${port} on ${host} is already in use by another process`));
      else reject(new Error(`could not verify port ${port} on ${host}: ${err.message}`));
    });
    server.listen(port, host, () => {
      server.close((closeErr) => (closeErr ? reject(closeErr) : resolve()));
    });
  });
}

/**
 * Connects over TCP to `127.0.0.1:<port>` and verifies that a MySQL/MariaDB server greeting packet
 * arrives from the host's own loopback network namespace (proves Docker daemon locality).
 */
export function verifyMysqlHostEndpoint(port, host = '127.0.0.1', timeoutMs = 5000, signal = null) {
  if (signal?.aborted) return Promise.reject(new Error('run stopped'));
  return new Promise((resolve, reject) => {
    const socket = net.createConnection({ host, port });
    let settled = false;
    const onAbort = () => finish(new Error('run stopped'));
    const finish = (err) => {
      if (settled) return;
      settled = true;
      signal?.removeEventListener('abort', onAbort);
      socket.destroy();
      if (err) reject(err);
      else resolve();
    };
    signal?.addEventListener('abort', onAbort, { once: true });
    socket.setTimeout(timeoutMs, () => finish(new Error(`no MySQL/MariaDB greeting on ${host}:${port} within ${timeoutMs}ms`)));
    socket.once('error', (err) => finish(new Error(`cannot reach database on ${host}:${port}: ${err.message}`)));
    socket.once('data', (chunk) => {
      // MySQL/MariaDB initial handshake packet: 3-byte payload length, 1-byte seq (0), 1-byte protocol version (10).
      if (chunk.length >= 5 && chunk[3] === 0 && chunk[4] === 10) finish(null);
      else finish(new Error(`unexpected protocol response on ${host}:${port} (not a MySQL/MariaDB server)`));
    });
  });
}

function readIfExists(file) {
  try { return readFileSync(file, 'utf8'); } catch { return null; }
}

const round1 = (n) => Math.round(n * 10) / 10;
