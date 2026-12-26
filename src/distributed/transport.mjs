// Worker transport implementations for distributed ShardStack runs (#11):
//   - `createSshTransport`: persistent OpenSSH stdio NDJSON stream (no ControlMaster, zero extra npm deps,
//     zero forwarded secrets/DOCKER_*/SHARDSTACK_* env vars, strict option-injection hardening).
//   - `createChildProcessTransport`: local stdio subprocess transport (for deterministic multi-host tests).
//   - `createLocalTransport`: in-process stream transport sharing coordinator registration & locks.
import { spawn } from 'node:child_process';
import { PassThrough } from 'node:stream';
import { createNdjsonChannel } from './protocol.mjs';
import { runWorkerSession } from './worker.mjs';

const SAFE_SSH_ENV_KEYS = ['PATH', 'HOME', 'USER', 'LOGNAME', 'SSH_AUTH_SOCK'];
const MAX_STDERR_BYTES = 8192;

/** POSIX single-quote escaping for remote command arguments. */
export function shellQuotePosix(arg) {
  return `'${String(arg).replace(/'/g, `'\\''`)}'`;
}

/** Builds a minimal SSH client environment with zero repo secrets, DOCKER_*, or SHARDSTACK_* leakage. */
export function buildSshClientEnv(parentEnv = process.env) {
  const out = {};
  for (const key of SAFE_SSH_ENV_KEYS) {
    if (typeof parentEnv?.[key] === 'string' && parentEnv[key]) out[key] = parentEnv[key];
  }
  return out;
}

/** Builds the remote POSIX command invoked over SSH stdio. */
export function buildRemoteWorkerCommand(worker) {
  const cdPart = `cd ${shellQuotePosix(worker.workspace)}`;
  const execPart = `exec ${shellQuotePosix(worker.nodePath ?? 'node')} ${shellQuotePosix(worker.shardstackBin)} _worker --cwd ${shellQuotePosix(worker.workspace)}`;
  return `${cdPart} && ${execPart}`;
}

/** Builds OpenSSH argv using strict `-F /dev/null` isolation, disabled forwarding/mux, and allowlisted options. */
export function buildSshArgs(worker, remoteCommand = buildRemoteWorkerCommand(worker)) {
  const args = [
    '-T',
    '-F', '/dev/null',
    '-o', 'BatchMode=yes',
    '-o', 'ClearAllForwardings=yes',
    '-o', 'ForwardAgent=no',
    '-o', 'ForwardX11=no',
    '-o', 'ControlMaster=no',
    '-o', 'ControlPath=none',
    '-o', 'ControlPersist=no',
    '-o', 'Tunnel=no',
    '-o', 'PermitLocalCommand=no',
    '-o', 'ServerAliveInterval=10',
    '-o', 'ServerAliveCountMax=3',
  ];
  if (worker.identityFile) {
    args.push('-i', worker.identityFile, '-o', 'IdentitiesOnly=yes');
  }
  if (Number.isInteger(worker.port)) {
    args.push('-p', String(worker.port));
  }
  for (const opt of worker.sshOptions ?? []) {
    args.push('-o', opt);
  }
  const target = worker.user ? `${worker.user}@${worker.host}` : worker.host;
  args.push('--', target, remoteCommand);
  return args;
}

function wrapStreamTransport(worker, child, { onBeforeClose = null } = {}) {
  const messageHandlers = new Set();
  const closeHandlers = new Set();
  let closed = false;
  let closeReason = null;
  let stderrBuf = '';

  const emitClose = (reason) => {
    if (closed) return;
    closed = true;
    closeReason = reason;
    for (const fn of closeHandlers) {
      try { fn(reason); } catch { /* ignore listener errors */ }
    }
  };

  child.stderr?.on('data', (chunk) => {
    stderrBuf += typeof chunk === 'string' ? chunk : chunk.toString('utf8');
    if (stderrBuf.length > MAX_STDERR_BYTES) stderrBuf = stderrBuf.slice(-MAX_STDERR_BYTES);
  });

  const channel = createNdjsonChannel(child.stdout, child.stdin, {
    onMessage: (msg) => {
      for (const fn of messageHandlers) fn(msg);
    },
    onError: (err) => emitClose(err?.message || 'protocol error'),
    onClose: (err) => {
      if (err) emitClose(err.message);
    },
  });

  child.once('error', (err) => emitClose(`spawn error: ${err.message}`));
  child.once('close', (code, signal) => {
    const reason = closeReason || (signal ? `signal ${signal}` : code === 0 ? 'eof' : `exit ${code}`);
    emitClose(reason);
  });

  return {
    id: worker.id,
    transport: worker.transport,
    send(msg) { return channel.send(msg); },
    onMessage(fn) { messageHandlers.add(fn); return () => messageHandlers.delete(fn); },
    onClose(fn) {
      closeHandlers.add(fn);
      if (closed) queueMicrotask(() => fn(closeReason));
      return () => closeHandlers.delete(fn);
    },
    stderrTail() { return stderrBuf.trim().split('\n').slice(-10).join('\n'); },
    isClosed() { return closed; },
    async close() {
      try { onBeforeClose?.(); } catch { /* ignore */ }
      channel.close();
      if (child.exitCode === null && child.signalCode === null) {
        await new Promise((resolve) => {
          const timer = setTimeout(() => {
            try { child.kill('SIGTERM'); } catch { /* ignore */ }
            const kTimer = setTimeout(() => {
              try { child.kill('SIGKILL'); } catch { /* ignore */ }
              resolve();
            }, 1500);
            kTimer.unref?.();
          }, 2000);
          timer.unref?.();
          child.once('close', () => { clearTimeout(timer); resolve(); });
        });
      }
    },
    kill(signal = 'SIGTERM') {
      try { child.kill(signal); } catch { /* ignore */ }
    },
  };
}

/** Spawns a persistent OpenSSH stdio worker process. */
export function createSshTransport(worker, { sshBin = 'ssh', parentEnv = process.env } = {}) {
  const args = buildSshArgs(worker);
  const child = spawn(sshBin, args, {
    stdio: ['pipe', 'pipe', 'pipe'],
    env: buildSshClientEnv(parentEnv),
  });
  return wrapStreamTransport(worker, child);
}

/** Spawns a local `_worker` subprocess over stdio pipes (used for deterministic multi-host tests). */
export function createChildProcessTransport(worker, { nodeBin = process.execPath, cliPath, workspace, env = process.env } = {}) {
  const child = spawn(nodeBin, [cliPath, '_worker', '--cwd', workspace], {
    stdio: ['pipe', 'pipe', 'pipe'],
    env: { ...env },
  });
  return wrapStreamTransport(worker, child);
}

/** Runs `runWorkerSession` in-process over memory streams, sharing the coordinator's single host registry. */
export function createLocalTransport(worker, { root, coordinatorOwner = null } = {}) {
  const toWorker = new PassThrough();
  const fromWorker = new PassThrough();
  const messageHandlers = new Set();
  const closeHandlers = new Set();
  let closed = false;
  let closeReason = null;

  const emitClose = (reason) => {
    if (closed) return;
    closed = true;
    closeReason = reason;
    for (const fn of closeHandlers) {
      try { fn(reason); } catch { /* ignore */ }
    }
  };

  const channel = createNdjsonChannel(fromWorker, toWorker, {
    onMessage: (msg) => {
      for (const fn of messageHandlers) fn(msg);
    },
    onError: (err) => emitClose(err?.message || 'local worker protocol error'),
    onClose: (err) => emitClose(err?.message || 'eof'),
  });

  const sessionPromise = runWorkerSession({
    root,
    input: toWorker,
    output: fromWorker,
    isLocal: true,
    coordinatorOwner,
  }).then(
    () => { try { fromWorker.end(); } catch { /* ignore */ } emitClose('eof'); },
    (err) => { try { fromWorker.end(); } catch { /* ignore */ } emitClose(err?.message || 'local worker error'); },
  );

  return {
    id: worker.id,
    transport: 'local',
    send(msg) { return channel.send(msg); },
    onMessage(fn) { messageHandlers.add(fn); return () => messageHandlers.delete(fn); },
    onClose(fn) {
      closeHandlers.add(fn);
      if (closed) queueMicrotask(() => fn(closeReason));
      return () => closeHandlers.delete(fn);
    },
    stderrTail() { return ''; },
    isClosed() { return closed; },
    async close({ timeoutMs = 5000 } = {}) {
      channel.close();
      await Promise.race([
        sessionPromise.catch(() => {}),
        new Promise((resolve) => {
          const t = setTimeout(resolve, timeoutMs);
          t.unref?.();
        }),
      ]);
    },
    kill() {
      channel.close();
    },
  };
}
