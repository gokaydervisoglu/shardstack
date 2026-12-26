// Distributed coordinator (`shardstack run --workers workers.json`, #11).
// Owns global inventory, parity & duplicate-host verification, capacity-aware static LPT planning,
// bounded 2-phase PREPARE, cluster-wide fail-fast setup cancellation, heartbeats, strict P0 result
// acceptance, mandatory cleanup confirmation (always exit 2 when unconfirmed/incomplete), separate
// `timings-distributed.json`, and authoritative `summary.json` / `last-run.json` publication.
import { existsSync, mkdirSync, readFileSync } from 'node:fs';
import path from 'node:path';
import { checkDocker, checkEnv, checkFiles, checkNode, checkProviderTools, failed } from '../checks.mjs';
import { loadConfig } from '../config.mjs';
import { cleanupStaleTracked } from '../docker-tracking.mjs';
import { baseEnv, dryPlaceholders, fillEnv, redactSecrets } from '../env.mjs';
import { createPhaseTracker, RUN_PHASES } from '../metrics.mjs';
import { createDistributedStatus } from '../monitor-state.mjs';
import { planDistributedShards, selectFiles } from '../plan.mjs';
import { stopTree } from '../platform.mjs';
import { findAllStale, getProvider, removeAllStale } from '../providers/index.mjs';
import { evaluate, extractTimings } from '../report.mjs';
import { listSuite } from '../runners/index.mjs';
import { acquireLock, liveRunIds, newRunId, publishLastRun, readJson, readSkips, readTimings, registerRun, writeJson } from '../state.mjs';
import { MARK, bold, dim, green, red, say, seconds, yellow } from '../ui.mjs';
import { pruneRuns, runSharedPreflight } from '../commands/run.mjs';
import { captureGitState, captureWorkerParity, verifyParityMatch } from './parity.mjs';
import { acceptDistributedResults, aggregateDistributedMetrics, createDistributedPlan, hashInventory, PROTOCOL_VERSION } from './protocol.mjs';
import { createLocalTransport, createSshTransport } from './transport.mjs';
import { loadWorkersConfig } from './workers-config.mjs';

const DISTRIBUTED_TIMINGS_FILE = 'timings-distributed.json';

function readDistributedTimings(outDir) {
  const distRaw = readJson(path.join(outDir, DISTRIBUTED_TIMINGS_FILE), null);
  const single = readTimings(outDir);
  if (!distRaw || typeof distRaw !== 'object' || Array.isArray(distRaw)) return single;
  const out = { ...single };
  for (const [k, v] of Object.entries(distRaw)) {
    if (Number.isFinite(v) && v > 0) out[k] = Math.round(v);
  }
  return out;
}

function saveDistributedTimings(outDir, measured, existingKeys, { lock, prune = false, sources = {} } = {}) {
  if (lock && typeof lock.isOwned === 'function' && !lock.isOwned()) return null;
  const file = path.join(outDir, DISTRIBUTED_TIMINGS_FILE);
  const existing = readJson(file, null);
  const base = (existing && typeof existing === 'object' && !Array.isArray(existing)) ? existing : {};
  const valid = {};
  for (const [k, v] of Object.entries(measured ?? {})) {
    if (Number.isFinite(v) && v > 0) valid[k] = Math.round(v);
  }
  const combined = { ...base, ...valid };
  const keep = prune && Array.isArray(existingKeys) ? new Set(existingKeys) : null;
  const merged = Object.fromEntries(
    Object.entries(combined)
      .filter(([k]) => !keep || keep.has(k))
      .sort(([a], [b]) => (a < b ? -1 : 1)),
  );
  if (lock && typeof lock.isOwned === 'function' && !lock.isOwned()) return null;
  writeJson(file, merged);
  return merged;
}

function waitForResponse(transport, expectedType, timeoutMs, signal = null) {
  return new Promise((resolve, reject) => {
    if (signal?.aborted) {
      reject(new Error('run aborted'));
      return;
    }
    let settled = false;
    const onAbort = () => finish(reject, new Error('run aborted'));
    const finish = (fn, val) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      offMsg();
      offClose();
      signal?.removeEventListener('abort', onAbort);
      fn(val);
    };
    const timer = setTimeout(() => {
      finish(reject, new Error(`timed out after ${Math.round(timeoutMs / 1000)}s waiting for ${expectedType} from worker "${transport.id}"`));
    }, timeoutMs);
    timer.unref?.();
    const offMsg = transport.onMessage((msg) => {
      if (msg.type === expectedType) finish(resolve, msg);
    });
    const offClose = transport.onClose((reason) => {
      const tail = transport.stderrTail?.();
      const safeTail = tail ? redactSecrets(tail) : '';
      finish(reject, new Error(`worker "${transport.id}" closed before ${expectedType} (${redactSecrets(String(reason))})${safeTail ? `: ${safeTail}` : ''}`));
    });
    signal?.addEventListener('abort', onAbort, { once: true });
  });
}

function defaultTransportFactory(worker, { root, coordinatorOwner }) {
  if (worker.transport === 'local') {
    return createLocalTransport(worker, { root, coordinatorOwner });
  }
  return createSshTransport(worker);
}

/**
 * Runs a single test suite across local + remote SSH workers with strict parity verification,
 * static capacity-aware LPT planning, lease heartbeats, mandatory cleanup confirmation, and one
 * authoritative coordinator verdict (`0` green / `1` test failures / `2` untrustworthy).
 */
export async function runDistributedCommand({
  root,
  workersFile,
  shards: requested,
  files,
  dryRun = false,
  schedulerMode,
  waitTimeoutSec,
  transportFactory = null,
  deps = {},
}) {
  const checkDockerFn = deps.checkDocker ?? checkDocker;
  const checkProviderToolsFn = deps.checkProviderTools ?? checkProviderTools;
  const captureWorkerParityFn = deps.captureWorkerParity ?? captureWorkerParity;
  const captureGitStateFn = deps.captureGitState ?? captureGitState;
  const registerRunFn = deps.registerRun ?? registerRun;
  const liveRunIdsFn = deps.liveRunIds ?? liveRunIds;
  const findAllStaleFn = deps.findAllStale ?? findAllStale;
  const removeAllStaleFn = deps.removeAllStale ?? removeAllStale;
  const cleanupStaleTrackedFn = deps.cleanupStaleTracked ?? cleanupStaleTracked;
  const acquireLockFn = deps.acquireLock ?? acquireLock;
  const runSharedPreflightFn = deps.runSharedPreflight ?? runSharedPreflight;
  const pruneRunsFn = deps.pruneRuns ?? pruneRuns;

  const workersCfg = loadWorkersConfig(workersFile, { baseDir: root });
  const loaded = await loadConfig(root);
  const config = (schedulerMode !== undefined || waitTimeoutSec !== undefined)
    ? {
      ...loaded,
      scheduler: {
        ...loaded.scheduler,
        ...(schedulerMode !== undefined ? { mode: schedulerMode } : {}),
        ...(waitTimeoutSec !== undefined ? { waitTimeoutSec } : {}),
      },
    }
    : loaded;
  const provider = getProvider(config.database.provider);
  const appDir = config.paths.app;
  const pwDir = path.dirname(config.paths.playwrightConfig);
  const pwSearchDirs = [pwDir, appDir, root];
  const env0 = baseEnv(process.env, { root, appDir, passEnv: config.safety.passEnv, extraBinDirs: [pwDir] });

  if (config.runner.type === 'command') {
    say(red('✗ runner.type "command" is not supported in distributed mode (cannot prove per-file execution).'));
    return 2;
  }

  // Coordinator preconditions.
  const coordChecks = [checkNode(), ...checkFiles(config), checkEnv(config)];
  if (!dryRun && workersCfg.workers.some((w) => w.transport === 'local')) {
    coordChecks.push(await checkDockerFn(env0), ...(await checkProviderToolsFn(config, env0, root)));
  }
  const blocking = failed(coordChecks);
  if (blocking.length) {
    for (const c of blocking) say(`${MARK.fail} ${c.name}: ${c.detail}${c.fix ? dim(` (${c.fix})`) : ''}`);
    return 2;
  }

  const coordParity = await captureWorkerParityFn({ root, config, provider, pwSearchDirs, env: env0 });
  const coordPlatform = deps.platform ?? coordParity.platform;
  if (coordPlatform !== 'linux') {
    say(red(`✗ Distributed MVP requires Linux coordinator and workers (got ${coordPlatform}).`));
    return 2;
  }

  const listing = await listSuite(config, {
    pwSearchDirs,
    env: { ...env0, ...fillEnv(config.env, dryPlaceholders(config, provider)) },
  });
  const support = [...new Set(listing.support)];
  const supportSet = new Set(support);
  const supportTests = listing.tests.filter((t) => supportSet.has(t.project)).map((t) => t.key);
  const all = listing.tests.filter((t) => !supportSet.has(t.project));
  const tests = selectFiles(all, files);
  if (!tests.length) { say(red('✗ No tests matched. Check runner.dir / runner.pattern or --files.')); return 2; }

  const coordInvHash = hashInventory(all.map((t) => t.key), support, {
    supportTests,
    supportByProject: listing.supportByProject ?? null,
  });
  const allowedSkips = config.skips === 'file' ? readSkips(root) : {};
  const schedulerOverrides = (schedulerMode !== undefined || waitTimeoutSec !== undefined)
    ? {
      ...(schedulerMode !== undefined ? { mode: schedulerMode } : {}),
      ...(waitTimeoutSec !== undefined ? { waitTimeoutSec } : {}),
    }
    : null;
  const runId = newRunId();
  const runDir = path.join(config.paths.out, 'runs', runId);
  const started = Date.now();
  const runPhases = createPhaseTracker(RUN_PHASES);
  const makeTransport = transportFactory ?? defaultTransportFactory;
  const transports = new Map();
  const workerStates = new Map();
  const workerMetrics = new Map();
  const envelopes = [];
  let outLock = null;
  let unregister = null;
  let status = null;
  let heartbeatTimer = null;
  let timeoutTimer = null;
  let aborted = null;
  let fatalError = null;
  let signalCount = 0;
  let runEntered = false;
  let exitCode = 2;
  let plan = null;
  let startDispatched = false;
  const coordAbort = new AbortController();
  const children = new Set();
  const teardownKillTimers = new Set();

  const closeAllTransports = async () => {
    if (heartbeatTimer) { clearInterval(heartbeatTimer); heartbeatTimer = null; }
    for (const timer of teardownKillTimers) clearTimeout(timer);
    teardownKillTimers.clear();
    for (const t of transports.values()) {
      try { t.send({ type: 'SHUTDOWN' }); } catch { /* ignore */ }
    }
    const timeoutMs = workersCfg.teardownTimeoutSec * 1000;
    await Promise.race([
      Promise.all([...transports.values()].map((t) => t.close({ timeoutMs }).catch(() => {}))),
      new Promise((resolve) => {
        const timer = setTimeout(resolve, timeoutMs + 500);
        timer.unref?.();
      }),
    ]);
  };

  const broadcastCancel = (reason) => {
    if (aborted) return;
    aborted = reason;
    coordAbort.abort(reason);
    say(red(`\nStopping distributed run: ${reason}`));
    for (const child of children) stopTree(child, { graceMs: 5000 }).catch(() => {});
    for (const t of transports.values()) {
      try { t.send({ type: 'CANCEL_RUN', reason }); } catch { /* ignore */ }
    }
    // Bound teardown wait so hung remote workers never stall coordinator indefinitely.
    const tdTimer = setTimeout(() => {
      for (const [wId, ws] of workerStates.entries()) {
        if (!ws.done) {
          ws.disconnected = true;
          ws.disconnectReason = 'teardown timeout exceeded';
          ws.cleanupStatus = 'unknown';
          transports.get(wId)?.kill('SIGKILL');
        }
      }
    }, workersCfg.teardownTimeoutSec * 1000);
    tdTimer.unref?.();
    teardownKillTimers.add(tdTimer);
  };
  const onSignal = (sig) => {
    signalCount++;
    if (signalCount === 1) broadcastCancel(`received ${sig}`);
    else {
      say(yellow(`\nReceived ${sig} again; forcing worker teardown…`));
      for (const t of transports.values()) t.kill(sig);
    }
  };

  process.on('SIGINT', onSignal);
  process.on('SIGTERM', onSignal);

  try {
    // 1. Connect and HELLO probe all workers concurrently.
    const helloResults = await Promise.all(workersCfg.workers.map(async (w) => {
      const t = makeTransport(w, { root, coordinatorOwner: { runId } });
      transports.set(w.id, t);
      workerStates.set(w.id, {
        disconnected: false,
        disconnectReason: null,
        cleanupStatus: 'unknown',
        cleanupFailed: [],
        sourceAfter: null,
        aborted: null,
        fatalError: null,
        receivedDone: false,
        duplicateDone: false,
        invalidDone: null,
        done: false,
      });
      const wait = waitForResponse(t, 'HELLO_ACK', workersCfg.prepareTimeoutSec * 1000, coordAbort.signal);
      t.send({ type: 'HELLO', workerId: w.id, portOverrides: w.ports ?? null });
      const ack = await wait;
      return { worker: w, ack };
    }));

    // 2. Validate worker preconditions, strict parity, inventory hash, and duplicate Docker Engine IDs.
    const seenEngineIds = new Map();
    const seenHostnames = new Map();
    const hostIdByWorker = new Map();
    const knownNetMaxByWorker = new Map();
    const problems = [];
    const allocations = [];
    for (const { worker, ack } of helloResults) {
      if (!ack.ok) {
        problems.push(...(ack.problems ?? [`worker "${worker.id}" failed HELLO`]));
        continue;
      }
      const parityRes = verifyParityMatch(coordParity, ack.parity, worker.id);
      if (!parityRes.ok) problems.push(...parityRes.problems);
      if (ack.inventoryHash !== coordInvHash) {
        problems.push(`worker "${worker.id}" test inventory mismatch against coordinator`);
      }
      const engId = ack.parity?.hostIdentity?.dockerEngineId;
      const hn = ack.parity?.hostIdentity?.hostname;
      hostIdByWorker.set(worker.id, engId || hn || null);
      if (engId) {
        if (seenEngineIds.has(engId)) {
          problems.push(`duplicate execution host detected: workers "${seenEngineIds.get(engId)}" and "${worker.id}" share Docker engine ${engId}`);
        } else {
          seenEngineIds.set(engId, worker.id);
        }
      } else if (hn) {
        if (seenHostnames.has(hn)) {
          problems.push(`duplicate execution host detected: workers "${seenHostnames.get(hn)}" and "${worker.id}" share hostname "${hn}"`);
        } else {
          seenHostnames.set(hn, worker.id);
        }
      }
      const cap = ack.capability?.maxShards ?? 0;
      const knownNetMax = ack.capability?.knownNetworkMaxShards;
      if (Number.isInteger(knownNetMax)) knownNetMaxByWorker.set(worker.id, knownNetMax);
      let alloc;
      if (worker.maxShards !== null) {
        if (worker.maxShards > config.shards.max) {
          problems.push(`worker "${worker.id}" maxShards (${worker.maxShards}) exceeds config shards.max (${config.shards.max})`);
        }
        alloc = worker.maxShards;
        if (cap < worker.maxShards) {
          const reason = ack.capability?.limitingFactors?.length ? ` (${ack.capability.limitingFactors.join(', ')})` : '';
          say(yellow(`! Worker "${worker.id}": advisory capacity probe reports ${cap} shard${cap === 1 ? '' : 's'}${reason}; honoring explicit maxShards=${worker.maxShards}.`));
        }
      } else {
        alloc = cap;
        if (alloc < 1) {
          problems.push(`worker "${worker.id}" has zero available shard capacity`);
        }
      }
      allocations.push({ workerId: worker.id, shards: alloc });
    }
    if (problems.length) {
      for (const p of problems) say(`${MARK.fail} ${p}`);
      await closeAllTransports();
      return 2;
    }

    // 3. Build deterministic capacity-aware static LPT plan.
    const timings = readDistributedTimings(config.paths.out);
    let distributedLayout;
    try {
      distributedLayout = planDistributedShards(tests, timings, allocations, { requestedShards: requested });
    } catch (error) {
      say(red(`✗ ${error.message}`));
      await closeAllTransports();
      return 2;
    }

    // Enforce known Docker network capacity against each worker's ACTUAL selected assignment count.
    const netProblems = [];
    for (const [wId, wShards] of distributedLayout.byWorker.entries()) {
      const knownNetMax = knownNetMaxByWorker.get(wId);
      if (Number.isInteger(knownNetMax) && knownNetMax < wShards.length) {
        netProblems.push(`worker "${wId}" Docker network capacity insufficient for planned ${wShards.length} shards (known available: ${knownNetMax})`);
      }
    }
    if (netProblems.length) {
      for (const p of netProblems) say(`${MARK.fail} ${p}`);
      await closeAllTransports();
      return 2;
    }

    plan = createDistributedPlan({
      runId,
      provider: provider.name,
      runner: config.runner.type,
      parity: coordParity,
      inventory: listing.tests.map((t) => t.key),
      planned: tests.map((t) => t.key),
      support,
      supportTests,
      supportByProject: listing.supportByProject ?? null,
      skips: config.skips,
      allowedSkips,
      shardAssignments: distributedLayout.shards,
    });

    const unit = config.runner.type === 'node-test' ? 'file' : 'test';
    say(`${bold('shardstack')} ${dim(`distributed run ${runId}`)}: ${tests.length} ${unit}${tests.length === 1 ? '' : 's'}, ${plan.shards.length} shards across ${plan.byWorker.size} worker${plan.byWorker.size === 1 ? '' : 's'}`);
    for (const [wId, wShards] of plan.byWorker.entries()) {
      const w = workersCfg.workers.find((item) => item.id === wId);
      const label = w?.transport === 'ssh' ? `ssh:${w.host}` : 'local';
      say(dim(`  worker ${wId} (${label}): ${wShards.length} shard${wShards.length === 1 ? '' : 's'} — global [${wShards.map((s) => s.index).join(', ')}], slots [${wShards.map((s) => s.slotIndex).join(', ')}]`));
    }

    if (dryRun) {
      await closeAllTransports();
      return 0;
    }

    // 4. Acquire coordinator lock, register single run owner, create status v2, and run optional shared preflight.
    outLock = acquireLockFn(config.paths.out, runId);
    mkdirSync(runDir, { recursive: true, mode: 0o700 });
    runEntered = true;
    unregister = registerRunFn(runId, root, runDir, { projectName: config.name });
    const statusWorkers = workersCfg.workers.map((w) => ({ ...w, hostId: hostIdByWorker.get(w.id) ?? null }));
    status = createDistributedStatus(runDir, runId, config, plan, statusWorkers);
    status.phase('preflight');
    timeoutTimer = setTimeout(() => broadcastCancel(`run exceeded timeoutMin (${config.timeoutMin} min)`), config.timeoutMin * 60000);
    timeoutTimer.unref?.();

    if (workersCfg.workers.some((w) => w.transport === 'local')) {
      runPhases.start('stale_cleanup');
      const live = liveRunIdsFn();
      const stale = findAllStaleFn(live);
      if (stale.containers.length || stale.volumes.length || stale.networks.length) removeAllStaleFn(stale);
      cleanupStaleTrackedFn(live);
      runPhases.end('stale_cleanup', { status: 'ok' });
    } else {
      runPhases.skip('stale_cleanup');
    }

    if (config.preflight) {
      runPhases.start('preflight');
      const pf = await runSharedPreflightFn(config.preflight, {
        cwd: config.root,
        env: env0,
        logPath: path.join(runDir, 'preflight.log'),
        children,
        signal: coordAbort.signal,
      });
      runPhases.end('preflight', { status: pf ? 'failed' : 'ok' });
      if (pf && !aborted) {
        fatalError = pf;
        await closeAllTransports();
      } else if (aborted) {
        await closeAllTransports();
      }
    } else {
      runPhases.skip('preflight');
    }

    // 5. Bounded 2-phase PREPARE across participating workers (start heartbeats immediately so waiting prepared workers renew their lease).
    if (!fatalError && !aborted) {
      runPhases.start('scheduler_wait');
      const usedWorkers = workersCfg.workers.filter((w) => plan.byWorker.has(w.id));
      heartbeatTimer = setInterval(() => {
        for (const w of usedWorkers) {
          transports.get(w.id)?.send({ type: 'HEARTBEAT', ts: Date.now() });
        }
      }, workersCfg.heartbeatIntervalSec * 1000);
      heartbeatTimer.unref?.();
      const prepResults = await Promise.allSettled(usedWorkers.map(async (w) => {
        const t = transports.get(w.id);
        const wShards = plan.byWorker.get(w.id);
        const wait = waitForResponse(t, 'PREPARE_ACK', workersCfg.prepareTimeoutSec * 1000, coordAbort.signal);
        t.send({
          type: 'PREPARE',
          runId,
          planHash: plan.planHash,
          workerId: w.id,
          leaseTtlSec: workersCfg.leaseTtlSec,
          ...(schedulerOverrides ? { schedulerOverrides } : {}),
          shards: wShards,
        });
        const ack = await wait;
        if (!ack.ok) throw new Error(`worker "${w.id}" prepare failed: ${ack.error || 'unknown error'}`);
        status.updateWorker(w.id, { state: 'prepared' });
        return { workerId: w.id, ack };
      }));
      const failedPrep = prepResults.filter((r) => r.status === 'rejected');
      runPhases.end('scheduler_wait', { status: failedPrep.length ? 'failed' : 'ok' });
      if (failedPrep.length && !aborted) {
        fatalError = {
          code: 'DISTRIBUTED_PREPARE_FAILED',
          detail: failedPrep.map((r) => r.reason?.message || String(r.reason)).join('; '),
        };
        await closeAllTransports();
      } else if (aborted) {
        await closeAllTransports();
      }
    } else {
      runPhases.skip('scheduler_wait');
    }

    // 6. Freeze plan, dispatch START, stream telemetry/heartbeats, and await terminal outcomes.
    if (!fatalError && !aborted) {
      writeJson(path.join(runDir, 'plan.json'), {
        schemaVersion: 1,
        distributed: true,
        runId,
        planHash: plan.planHash,
        provider: provider.name,
        runner: config.runner.type,
        commit: coordParity.git.head,
        shards: plan.shards.map((s) => ({
          index: s.index,
          slotIndex: s.slotIndex,
          workerId: s.workerId,
          attemptId: s.attemptId,
          ms: s.ms,
          groups: s.groups,
        })),
      });

      status.phase('running');
      runPhases.start('shards');
      startDispatched = true;

      const usedWorkers = workersCfg.workers.filter((w) => plan.byWorker.has(w.id));
      let setupCancelledBroadcast = false;
      const donePromises = [];

      for (const w of usedWorkers) {
        const t = transports.get(w.id);
        const ws = workerStates.get(w.id);
        status.updateWorker(w.id, { state: 'running' });

        const doneP = new Promise((resolve) => {
          let settled = false;
          let disconnectTimer = null;
          const finish = () => {
            if (settled) return;
            settled = true;
            if (disconnectTimer) clearTimeout(disconnectTimer);
            resolve();
          };
          t.onMessage((msg) => {
            if (msg.v !== PROTOCOL_VERSION) return;
            if (msg.workerId !== w.id || msg.runId !== runId || msg.planHash !== plan.planHash) {
              if (msg.type === 'RUN_DONE') {
                ws.invalidDone = 'RUN_DONE identity mismatch';
                ws.done = true;
                ws.cleanupStatus = 'unknown';
                status.updateWorker(w.id, { state: 'disconnected', cleanup: 'unknown' });
                finish();
              }
              return;
            }
            if (msg.type === 'SHARD_UPDATE' && Number.isInteger(msg.shardIndex)) {
              if (plan.byIndex.get(msg.shardIndex)?.workerId !== w.id) return;
              const allowedKeys = new Set([
                'state', 'cleanup', 'phases', 'ports', 'progress', 'workerElapsedMs', 'conflict', 'resources',
                ...(w.transport === 'local' ? ['pids', 'stepStarted', 'ended'] : []),
              ]);
              const rawPatch = {};
              if (msg.patch && typeof msg.patch === 'object') {
                for (const [k, v] of Object.entries(msg.patch)) {
                  if (allowedKeys.has(k)) rawPatch[k] = v;
                }
              }
              status.update(msg.shardIndex, rawPatch);
              return;
            }
            if (msg.type === 'SHARD_SETUP_FAILED') {
              if (plan.byIndex.get(msg.shardIndex)?.workerId !== w.id) return;
              status.update(msg.shardIndex, { state: 'setup_failed' });
              if (config.failFastSetup !== false && !setupCancelledBroadcast) {
                setupCancelledBroadcast = true;
                for (const other of transports.values()) {
                  other.send({ type: 'CANCEL_SETUP', shardIndex: msg.shardIndex, reason: `shard ${msg.shardIndex} setup failed` });
                }
              }
              return;
            }
            if (msg.type === 'SHARD_RESULT') {
              envelopes.push(msg);
              const targetState = msg.setupError ? 'setup_failed' : msg.cancelled ? 'cancelled' : msg.exitCode === 0 ? 'passed' : 'failed';
              if (plan.byIndex.get(msg.shardIndex)?.workerId === w.id) {
                status.update(msg.shardIndex, {
                  state: targetState,
                  cleanup: msg.cleanupStatus === 'confirmed' ? 'done' : msg.cleanupStatus === 'incomplete' ? 'incomplete' : 'unknown',
                  ...(msg.phases ? { phases: msg.phases } : {}),
                });
              }
              return;
            }
            if (msg.type === 'RUN_DONE') {
              if (ws.receivedDone) {
                ws.duplicateDone = true;
                return;
              }
              const assignedIndices = new Set((plan.byWorker.get(w.id) ?? []).map((s) => s.index));
              const validStatus = typeof msg.cleanupStatus === 'string' && ['confirmed', 'incomplete', 'unknown'].includes(msg.cleanupStatus);
              const validFailedList = msg.cleanupFailed === undefined || (
                Array.isArray(msg.cleanupFailed) && msg.cleanupFailed.every((x) => Number.isInteger(x) && assignedIndices.has(x))
              );
              const contradictory = msg.cleanupStatus === 'confirmed' && Array.isArray(msg.cleanupFailed) && msg.cleanupFailed.length > 0;
              ws.receivedDone = true;
              ws.done = true;
              ws.cleanupFailed = msg.cleanupFailed;
              ws.sourceAfter = msg.sourceAfter ?? null;
              ws.aborted = msg.aborted ?? null;
              ws.fatalError = msg.fatalError ?? null;
              if (!validStatus || !validFailedList || contradictory) {
                ws.invalidDone = !validStatus
                  ? `invalid cleanupStatus "${String(msg.cleanupStatus)}"`
                  : contradictory
                    ? 'cleanupStatus "confirmed" contradicts non-empty cleanupFailed'
                    : 'malformed cleanupFailed list';
                ws.cleanupStatus = 'unknown';
              } else {
                ws.cleanupStatus = msg.cleanupStatus;
              }
              if (msg.metrics) workerMetrics.set(w.id, msg.metrics);
              status.updateWorker(w.id, { state: 'finished', cleanup: ws.cleanupStatus });
              finish();
            }
          });
          t.onClose((reason) => {
            if (!ws.done) {
              ws.disconnected = true;
              ws.disconnectReason = reason || 'connection closed';
              ws.cleanupStatus = 'unknown';
              status.updateWorker(w.id, { state: 'disconnected', disconnected: true, cleanup: 'unknown' });
              for (const s of plan.byWorker.get(w.id)) {
                if (!envelopes.some((e) => e.shardIndex === s.index)) {
                  status.update(s.index, { state: 'aborted', cleanup: 'unknown' });
                }
              }
            }
            finish();
          });
          disconnectTimer = setTimeout(() => {
            if (!ws.done && aborted) {
              ws.disconnected = true;
              ws.disconnectReason = 'teardown timeout exceeded';
              ws.cleanupStatus = 'unknown';
              t.kill('SIGKILL');
              finish();
            }
          }, (config.timeoutMin * 60 + workersCfg.teardownTimeoutSec + 10) * 1000);
          disconnectTimer.unref?.();
        });
        donePromises.push(doneP);

        t.send({
          type: 'START',
          runId,
          planHash: plan.planHash,
          workerId: w.id,
          totalShards: plan.shards.length,
          shards: plan.byWorker.get(w.id),
        });
      }

      if (!heartbeatTimer) {
        heartbeatTimer = setInterval(() => {
          for (const w of usedWorkers) {
            transports.get(w.id)?.send({ type: 'HEARTBEAT', ts: Date.now() });
          }
        }, workersCfg.heartbeatIntervalSec * 1000);
        heartbeatTimer.unref?.();
      }

      await Promise.all(donePromises);
      if (heartbeatTimer) { clearInterval(heartbeatTimer); heartbeatTimer = null; }
      runPhases.end('shards', { status: aborted ? 'aborted' : 'ok' });
    } else {
      runPhases.skip('shards');
    }
  } finally {
    if (timeoutTimer) clearTimeout(timeoutTimer);
    if (status) status.phase('cleaning');
    await closeAllTransports();
    if (unregister) { unregister(); unregister = null; }
    process.off('SIGINT', onSignal);
    process.off('SIGTERM', onSignal);

    if (runEntered && plan) {
      try {
        let verdict;
        let cleanupFailed = [];
        let shardMetricEntries = [];
        if (!startDispatched) {
          const preProb = fatalError
            ? { code: fatalError.code || 'DISTRIBUTED_PREPARE_FAILED', detail: fatalError.detail }
            : { code: 'RUN_ABORTED', detail: aborted || 'stopped before shard execution' };
          verdict = {
            ok: false,
            exitCode: 2,
            counts: { passed: 0, failed: 0, flaky: 0, skipped: 0, missing: plan.planned.length, unplanned: 0 },
            failures: [],
            problems: [preProb],
            warnings: [],
            skippedTests: [],
            diagnostics: { categories: { setup: 1 }, possibleInfraFailures: 0 },
            timingStats: { accepted: 0, rejected: 0, pruned: false, reason: preProb.code },
          };
        } else {
          const coordSourceAfter = captureGitStateFn(root, { outDir: config.outDir ?? '.shardstack' });
          const acceptance = acceptDistributedResults(plan, envelopes, workerStates, { coordSourceAfter });
          cleanupFailed = acceptance.cleanupFailed;
          const evaluation = {
            cleanupFailed: acceptance.cleanupFailed,
            // Decision A4: unconfirmed or incomplete remote/local cleanup ALWAYS yields exitCode 2.
            strictCleanup: true,
            inventory: plan.inventory,
            aborted,
            fatalError,
            planned: plan.planned,
            support: plan.support,
            runId,
            shards: acceptance.acceptedShards,
            skips: plan.skips,
            allowedSkips: plan.allowedSkips,
            sourceStart: null,
            sourceEnd: null,
          };
          verdict = evaluate(evaluation);
          // Merge strict P0 acceptance problems cleanly (deduplicating CLEANUP_INCOMPLETE per shard).
          for (const prob of acceptance.extraProblems) {
            if (prob.code === 'CLEANUP_INCOMPLETE' && verdict.problems.some((p) => p.code === 'CLEANUP_INCOMPLETE' && p.shard === prob.shard)) {
              continue;
            }
            if (prob.code === 'CLEANUP_UNCONFIRMED') {
              verdict.problems = verdict.problems.filter((p) => !(p.code === 'CLEANUP_INCOMPLETE' && p.shard === prob.shard));
            }
            verdict.problems.push(prob);
          }
          verdict.exitCode = verdict.problems.length ? 2 : verdict.failures.length ? 1 : 0;
          verdict.ok = verdict.exitCode === 0;

          // Extract timing samples ONLY from strictly accepted trustworthy shards (#26 partial retention).
          const timingShards = acceptance.acceptedShards.filter((s) => acceptance.trustworthyTimingShardIndices.has(s.index));
          const extracted = extractTimings({ ...evaluation, shards: timingShards }, verdict);
          const allowPrune = Boolean(!files?.length && extracted.prune && acceptance.extraProblems.length === 0);
          if (extracted.timings && (extracted.accepted > 0 || allowPrune)) {
            saveDistributedTimings(config.paths.out, extracted.timings, all.map((t) => t.key), {
              lock: outLock,
              prune: allowPrune,
              sources: extracted.sources,
            });
          }
          verdict.timingStats = {
            accepted: extracted.accepted,
            rejected: extracted.rejected,
            pruned: allowPrune,
            reason: extracted.reason,
          };
          shardMetricEntries = plan.shards.map((s) => {
            const env = envelopes.find((e) => e.shardIndex === s.index);
            return { index: s.index, workerId: s.workerId, slotIndex: s.slotIndex, phases: env?.phases ?? {} };
          });
        }

        const sanitizedProblems = (verdict.problems ?? []).map((p) => (
          p?.detail != null ? { ...p, detail: redactSecrets(String(p.detail)) } : p
        ));
        const sanitizedFailures = (verdict.failures ?? []).map((f) => (
          f?.error != null ? { ...f, error: redactSecrets(String(f.error)) } : f
        ));
        verdict = { ...verdict, problems: sanitizedProblems, failures: sanitizedFailures };

        const endedAt = Date.now();
        const metrics = aggregateDistributedMetrics(workerMetrics, shardMetricEntries, {
          cliStartedAt: started,
          cliEndedAt: endedAt,
          runPhases: runPhases.snapshot(),
          provider: provider.name,
          plannedWorkerCount: plan.byWorker.size,
        });
        const summary = {
          runId,
          distributed: true,
          planHash: plan.planHash,
          ...(config.name ? { projectName: config.name } : {}),
          workers: workersCfg.workers.map((w) => {
            const allocatedShards = plan.byWorker.get(w.id)?.length ?? 0;
            return {
              id: w.id,
              transport: w.transport,
              host: w.transport === 'ssh' ? w.host : 'local',
              allocatedShards,
              disconnected: Boolean(workerStates.get(w.id)?.disconnected),
              cleanupStatus: (startDispatched && allocatedShards > 0)
                ? (workerStates.get(w.id)?.cleanupStatus ?? 'unknown')
                : 'not_started',
            };
          }),
          cleanupFailed,
          provider: provider.name,
          startedAt: new Date(started).toISOString(),
          durationMs: endedAt - started,
          shards: plan.shards.length,
          ...verdict,
          metrics,
          htmlReport: null,
        };
        writeJson(path.join(runDir, 'summary.json'), summary);
        publishLastRun(config.paths.out, summary, { lock: outLock });
        try { pruneRunsFn(path.join(config.paths.out, 'runs')); } catch { /* best-effort retention */ }
        if (status) status.phase(aborted ? 'aborted' : verdict.exitCode === 2 ? 'failed' : 'finished');

        say('');
        for (const f of summary.failures.slice(0, 10)) say(`${MARK.fail} ${f.key} ${dim(`(shard ${f.shard})`)}`);
        for (const p of summary.problems.slice(0, 10)) say(`${MARK.fail} ${bold(p.code)}${p.shard ? dim(` (shard ${p.shard})`) : ''}${p.detail ? `: ${redactSecrets(String(p.detail)).split('\n')[0]}` : ''}`);
        const { counts } = summary;
        const line = `${counts.passed} passed, ${counts.failed} failed, ${counts.flaky} flaky, ${counts.skipped} skipped in ${seconds(summary.durationMs)}`;
        say('');
        if (summary.exitCode === 0) say(green(`✓ Green (distributed): ${line}`));
        else if (summary.exitCode === 1) say(red(`✗ Tests failed (distributed): ${line}`));
        else say(red(`✗ Distributed run not trustworthy: ${line}`));
        say(dim(`Logs: ${path.relative(root, runDir)}`));
        exitCode = verdict.exitCode;
      } finally {
        if (outLock) { outLock(); outLock = null; }
      }
    } else if (outLock) {
      outLock(); outLock = null;
    }
  }

  return exitCode;
}
