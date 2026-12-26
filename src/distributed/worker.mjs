// Distributed ShardStack worker session (`shardstack _worker` over stdio NDJSON, #11).
// Owns host-local config loading, parity reporting, locks, scheduler admission, ports, Docker/DB/app
// lifecycle, monotonic dead-man lease enforcement, progress streaming, and verified cleanup.
// Never publishes authoritative global verdicts or global timing history.
import { mkdirSync } from 'node:fs';
import path from 'node:path';
import { performance } from 'node:perf_hooks';
import { checkDocker, checkEnv, checkFiles, checkNode, checkProviderTools, checkResources, failed } from '../checks.mjs';
import { loadConfig } from '../config.mjs';
import { cleanupStaleTracked } from '../docker-tracking.mjs';
import { baseEnv, dryPlaceholders, fillEnv, redactSecrets } from '../env.mjs';
import { aggregatePhaseMetrics, sanitizePhases } from '../metrics.mjs';
import { networksPerShard } from '../networks.mjs';
import { findAllStale, getProvider, removeAllStale } from '../providers/index.mjs';
import { listSuite } from '../runners/index.mjs';
import { admitRun } from '../scheduler.mjs';
import { acquireAppLock, acquireLock, liveRunIds, readJson, registerRun } from '../state.mjs';
import { executeShardBatch, pruneRuns } from '../commands/run.mjs';
import { captureGitState, captureWorkerParity } from './parity.mjs';
import { createNdjsonChannel, hashInventory, projectMinimalReport, PROTOCOL_VERSION } from './protocol.mjs';

function applyPortOverrides(config, overrides, provider) {
  if (!overrides || typeof overrides !== 'object') return config;
  const ports = { ...config.ports };
  const portPinned = { ...config.portPinned };
  if (Number.isInteger(overrides.app)) { ports.app = overrides.app; portPinned.app = true; }
  if (Number.isInteger(overrides.database)) {
    ports.database = overrides.database;
    if (provider.name === 'supabase') ports.supabase = overrides.database;
    portPinned.database = true;
  }
  if (Number.isInteger(overrides.supabase)) {
    ports.supabase = overrides.supabase;
    ports.database = overrides.supabase;
    portPinned.database = true;
  }
  if (Number.isInteger(overrides.step)) ports.step = overrides.step;
  if (Number.isInteger(overrides.services)) { ports.services = overrides.services; portPinned.services = true; }
  return { ...config, ports, portPinned };
}

function readProgressFile(shardDir) {
  const data = readJson(path.join(shardDir, 'progress.json'), null);
  if (!data || !Number.isInteger(data.completed)) return null;
  const base = Object.fromEntries(['total', 'completed', 'passed', 'failed', 'skipped', 'flaky', 'todo'].map((k) => [k, Number.isInteger(data[k]) ? data[k] : null]));
  if (Number.isInteger(data.filesPlanned)) {
    base.filesPlanned = data.filesPlanned;
    base.filesCompleted = Number.isInteger(data.filesCompleted) ? data.filesCompleted : 0;
  }
  return base;
}

function serializeNetworkCapacity(netCap) {
  if (!netCap) return null;
  return {
    confidence: netCap.confidence ?? 'unknown',
    available: Number.isFinite(netCap.available) ? netCap.available : null,
    totalCapacity: Number.isFinite(netCap.totalCapacity) ? netCap.totalCapacity : null,
    existingBridgeNetworks: Number.isFinite(netCap.existingBridgeNetworks) ? netCap.existingBridgeNetworks : null,
    headroom: Number.isFinite(netCap.headroom) ? netCap.headroom : null,
  };
}

/**
 * Runs one worker NDJSON protocol session until `SHUTDOWN`, stream EOF, or completion after teardown.
 */
export async function runWorkerSession({
  root,
  input = process.stdin,
  output = process.stdout,
  isLocal = false,
  coordinatorOwner = null,
}) {
  // Reserve stdout strictly for framed NDJSON protocol messages when running as a stdio `_worker`.
  let protocolOut = output;
  let restoreStdout = null;
  if (!isLocal && output === process.stdout) {
    const rawWrite = process.stdout.write.bind(process.stdout);
    const stderrWrite = process.stderr.write.bind(process.stderr);
    protocolOut = {
      write: rawWrite,
      end: () => process.stdout.end?.(),
      get destroyed() { return process.stdout.destroyed; },
      get writableEnded() { return process.stdout.writableEnded; },
      on: (...args) => process.stdout.on(...args),
    };
    process.stdout.write = stderrWrite;
    restoreStdout = () => { process.stdout.write = rawWrite; };
  }
  let config = null;
  let provider = null;
  let pwSearchDirs = [];
  let rootDir = null;
  let env0 = null;
  let resources = null;
  let listing = null;
  let support = [];
  let supportByProject = null;
  let supportTests = [];
  let allTestSet = new Set();
  let testByKey = new Map();
  let parity = null;
  let runId = null;
  let planHash = null;
  let workerId = null;
  let runDir = null;
  let appLock = null;
  let outLock = null;
  let unregister = null;
  let schedulerRelease = null;
  let admitted = null;
  let assignedShards = [];
  let preparedPlan = null;
  let phase = 'idle';
  let leaseTtlMs = 60000;
  let lastHeartbeatMono = performance.now();
  let prepareLeaseTimer = null;
  let leaseTimer = null;
  let progressTimer = null;
  let started = false;
  let finished = false;
  let closing = false;
  let runAbort = new AbortController();
  let setupAbort = new AbortController();
  let abortReason = null;
  let firstSetupCause = null;
  const startedMono = performance.now();
  const shardSnapshots = new Map();
  let resolveDone;
  const donePromise = new Promise((resolve) => { resolveDone = resolve; });

  const releaseAllHostState = () => {
    if (prepareLeaseTimer) { clearTimeout(prepareLeaseTimer); prepareLeaseTimer = null; }
    if (leaseTimer) { clearInterval(leaseTimer); leaseTimer = null; }
    if (progressTimer) { clearInterval(progressTimer); progressTimer = null; }
    if (schedulerRelease) { try { schedulerRelease(); } catch { /* ignore */ } schedulerRelease = null; }
    if (appLock) { try { appLock(); } catch { /* ignore */ } appLock = null; }
    if (outLock) { try { outLock(); } catch { /* ignore */ } outLock = null; }
    if (unregister) { try { unregister(); } catch { /* ignore */ } unregister = null; }
  };

  const resetPrepareLeaseTimer = () => {
    if (prepareLeaseTimer) { clearTimeout(prepareLeaseTimer); prepareLeaseTimer = null; }
    prepareLeaseTimer = setTimeout(() => {
      if (phase === 'prepared' && !started) {
        triggerRunAbort(`coordinator did not send START within ${Math.round(leaseTtlMs / 1000)}s`);
        phase = 'done';
        finished = true;
        releaseAllHostState();
      }
    }, leaseTtlMs);
    prepareLeaseTimer.unref?.();
  };

  const triggerRunAbort = (reason) => {
    if (abortReason) return;
    abortReason = reason;
    runAbort.abort(reason);
  };

  const onSig = (sig) => triggerRunAbort(`received ${sig}`);
  if (!isLocal) {
    process.on('SIGINT', onSig);
    process.on('SIGTERM', onSig);
  }

  const sendShardUpdate = (index, patch, extra = {}) => {
    const cur = shardSnapshots.get(index) ?? {};
    const merged = { ...cur, ...patch, ...extra };
    if ('phases' in merged) merged.phases = sanitizePhases(merged.phases) ?? {};
    shardSnapshots.set(index, merged);
    const shardDir = runDir ? path.join(runDir, `shard-${index}`) : null;
    const progress = shardDir ? readProgressFile(shardDir) : null;
    const layoutObj = admitted?.layout?.find((sh) => sh.index === index);
    const ports = layoutObj ? {
      ...(config.app.start === null ? {} : { app: layoutObj.web }),
      db: layoutObj.db.port,
      ...layoutObj.supabase,
      ...Object.fromEntries(Object.entries(layoutObj.services ?? {}).map(([name, port]) => [`services.${name}`, port])),
    } : undefined;
    channel.send({
      type: 'SHARD_UPDATE',
      runId,
      planHash,
      workerId,
      shardIndex: index,
      patch: {
        ...(merged.state ? { state: merged.state } : {}),
        ...(merged.cleanup ? { cleanup: merged.cleanup } : {}),
        ...(merged.phases ? { phases: merged.phases } : {}),
        ...(ports ? { ports } : {}),
        ...(progress ? { progress } : {}),
        ...(isLocal && merged.pids ? { pids: merged.pids } : {}),
        ...(isLocal && merged.stepStarted !== undefined ? { stepStarted: merged.stepStarted } : {}),
        ...(isLocal && merged.ended !== undefined ? { ended: merged.ended } : {}),
        workerElapsedMs: Math.round(performance.now() - startedMono),
        ...(merged.conflict !== undefined ? { conflict: Boolean(merged.conflict) } : {}),
      },
    });
  };

  const handleHello = async (msg) => {
    if (phase !== 'idle') {
      channel.send({
        type: 'HELLO_ACK',
        workerId: msg.workerId ?? workerId,
        ok: false,
        problems: [`unexpected HELLO in worker phase "${phase}"`],
      });
      return;
    }
    workerId = msg.workerId ?? 'worker';
    const loaded = await loadConfig(root);
    provider = getProvider(loaded.database.provider);
    config = applyPortOverrides(loaded, msg.portOverrides, provider);
    if (provider.name === 'supabase' && config.ports.step < 10) {
      channel.send({
        type: 'HELLO_ACK',
        workerId,
        ok: false,
        problems: ['ports.step must be at least 10 for supabase'],
      });
      return;
    }
    const appDir = config.paths.app;
    const pwDir = path.dirname(config.paths.playwrightConfig);
    pwSearchDirs = [pwDir, appDir, root];
    env0 = baseEnv(process.env, { root, appDir, passEnv: config.safety.passEnv, extraBinDirs: [pwDir] });

    if (config.runner.type === 'command') {
      channel.send({
        type: 'HELLO_ACK',
        workerId,
        ok: false,
        problems: ['runner.type "command" is not supported in distributed mode'],
      });
      return;
    }

    const checks = [checkNode(), ...checkFiles(config), checkEnv(config), await checkDocker(env0), ...(await checkProviderTools(config, env0, root))];
    const blocking = failed(checks);
    if (blocking.length) {
      channel.send({
        type: 'HELLO_ACK',
        workerId,
        ok: false,
        problems: blocking.map((c) => `${c.name}: ${redactSecrets(c.detail)}`),
      });
      return;
    }

    parity = await captureWorkerParity({ root, config, provider, pwSearchDirs, env: env0 });
    listing = await listSuite(config, {
      pwSearchDirs,
      env: { ...env0, ...fillEnv(config.env, dryPlaceholders(config, provider)) },
    });
    rootDir = listing.rootDir ?? null;
    support = [...new Set(listing.support)];
    const supportSet = new Set(support);
    supportByProject = listing.supportByProject ?? null;
    supportTests = listing.tests.filter((t) => supportSet.has(t.project)).map((t) => t.key);
    const allTestObjects = listing.tests.filter((t) => !supportSet.has(t.project));
    const allTests = allTestObjects.map((t) => t.key);
    allTestSet = new Set(allTests);
    testByKey = new Map(allTestObjects.map((t) => [t.key, { project: t.project ?? '', file: t.file }]));
    resources = await checkResources(config, root, { env: env0, docker: true });
    const rawAvail = resources.explanation?.rawAvailable ?? resources.count;
    const perShardNets = networksPerShard(config);
    const netCap = serializeNetworkCapacity(resources.networkCapacity);
    const maxCap = Math.min(32, config.shards.max, Math.max(0, rawAvail));
    const knownNetMax = (netCap?.confidence === 'known' && netCap.available !== null && perShardNets.total > 0)
      ? Math.floor(netCap.available / perShardNets.total)
      : null;

    phase = 'hello_done';
    channel.send({
      type: 'HELLO_ACK',
      workerId,
      ok: true,
      parity,
      inventoryHash: hashInventory(allTests, support, { supportTests, supportByProject }),
      testKeys: allTests,
      supportProjects: support,
      capability: {
        cpuThreads: resources.probe.cpuThreads,
        availableGiB: resources.probe.availableGiB,
        freeGiB: resources.probe.freeGiB,
        freeWatches: Number.isFinite(resources.probe.freeWatches) ? resources.probe.freeWatches : null,
        rawAvailable: rawAvail,
        maxShards: Math.max(0, maxCap),
        knownNetworkMaxShards: knownNetMax,
        networksPerShard: perShardNets.total,
        networkCapacity: netCap,
        limitingFactors: resources.explanation?.limitingFactors ?? [],
      },
    });
  };

  const validatePreparePayload = (msg) => {
    if (phase !== 'hello_done') return `unexpected PREPARE in worker phase "${phase}"`;
    if (typeof msg.runId !== 'string' || !/^[a-z0-9]{8}$/.test(msg.runId)) return 'invalid runId format';
    if (typeof msg.planHash !== 'string' || !/^[a-f0-9]{64}$/.test(msg.planHash)) return 'invalid planHash format';
    if (msg.workerId !== workerId) return `workerId mismatch (expected "${workerId}", got "${msg.workerId}")`;
    if (msg.schedulerOverrides !== undefined && msg.schedulerOverrides !== null) {
      if (typeof msg.schedulerOverrides !== 'object' || Array.isArray(msg.schedulerOverrides)) return 'invalid schedulerOverrides';
      if (msg.schedulerOverrides.mode !== undefined && !['independent', 'exclusive', 'shared'].includes(msg.schedulerOverrides.mode)) {
        return `invalid schedulerOverrides.mode "${msg.schedulerOverrides.mode}"`;
      }
      if (msg.schedulerOverrides.waitTimeoutSec !== undefined && (!Number.isInteger(msg.schedulerOverrides.waitTimeoutSec) || msg.schedulerOverrides.waitTimeoutSec < 0 || msg.schedulerOverrides.waitTimeoutSec > 86400)) {
        return 'invalid schedulerOverrides.waitTimeoutSec';
      }
    }
    const maxWorkerShards = Math.min(32, config.shards.max);
    if (!Array.isArray(msg.shards) || msg.shards.length < 1 || msg.shards.length > maxWorkerShards) {
      return `invalid shard assignment count (expected 1..${maxWorkerShards})`;
    }
    const seenIndex = new Set();
    const seenSlot = new Set();
    const seenKeys = new Set();
    for (const s of msg.shards) {
      if (!s || typeof s !== 'object') return 'invalid shard entry';
      if (!Number.isInteger(s.index) || s.index < 1 || s.index > 99) return `invalid global shard index: ${s.index}`;
      if (!Number.isInteger(s.slotIndex) || s.slotIndex < 1 || s.slotIndex > 32) return `invalid local slotIndex: ${s.slotIndex}`;
      if (seenIndex.has(s.index)) return `duplicate global shard index: ${s.index}`;
      if (seenSlot.has(s.slotIndex)) return `duplicate local slotIndex: ${s.slotIndex}`;
      seenIndex.add(s.index);
      seenSlot.add(s.slotIndex);
      if (typeof s.attemptId !== 'string' || !s.attemptId.trim()) return `missing attemptId for shard ${s.index}`;
      if (s.workerId !== undefined && s.workerId !== workerId) return `shard ${s.index} targets wrong worker "${s.workerId}"`;
      if (!Array.isArray(s.groups) || !s.groups.length || !Array.isArray(s.tests) || !s.tests.length) {
        return `shard ${s.index} has empty groups or tests`;
      }
      const derivedGroupIds = new Set();
      for (const tk of s.tests) {
        if (typeof tk !== 'string' || !allTestSet.has(tk)) return `shard ${s.index} references unknown test key`;
        if (seenKeys.has(tk)) return `duplicate test key assigned across shards: ${tk}`;
        seenKeys.add(tk);
        const meta = testByKey.get(tk);
        derivedGroupIds.add(`${meta.project}\u0000${meta.file}`);
      }
      const sentGroupIds = new Set();
      for (const g of s.groups) {
        if (!g || typeof g !== 'object' || typeof g.file !== 'string' || typeof (g.project ?? '') !== 'string') {
          return `shard ${s.index} has invalid group entry`;
        }
        const gid = `${g.project ?? ''}\u0000${g.file}`;
        if (sentGroupIds.has(gid)) return `shard ${s.index} has duplicate group entry`;
        sentGroupIds.add(gid);
      }
      if (sentGroupIds.size !== derivedGroupIds.size || [...derivedGroupIds].some((id) => !sentGroupIds.has(id))) {
        return `shard ${s.index} groups do not match assigned test keys`;
      }
    }
    return null;
  };

  const handlePrepare = async (msg) => {
    const validationError = validatePreparePayload(msg);
    if (validationError) {
      channel.send({ type: 'PREPARE_ACK', workerId, ok: false, error: redactSecrets(validationError) });
      return;
    }
    if (runAbort.signal.aborted || closing) {
      channel.send({ type: 'PREPARE_ACK', workerId, ok: false, error: 'worker shutting down before prepare' });
      return;
    }
    try {
      phase = 'preparing';
      runId = msg.runId;
      planHash = msg.planHash;
      const frozenShards = msg.shards.map((s) => {
        const canonicalGroupMap = new Map();
        for (const tk of s.tests) {
          const meta = testByKey.get(tk);
          canonicalGroupMap.set(`${meta.project}\u0000${meta.file}`, { project: meta.project, file: meta.file });
        }
        return {
          index: s.index,
          slotIndex: s.slotIndex,
          workerId,
          attemptId: s.attemptId,
          ms: Number.isFinite(s.ms) ? s.ms : 0,
          groups: [...canonicalGroupMap.values()],
          tests: [...s.tests],
        };
      });
      assignedShards = frozenShards;
      preparedPlan = Object.freeze({ runId, planHash, workerId, shards: frozenShards });
      leaseTtlMs = Math.max(15000, (msg.leaseTtlSec ?? 60) * 1000);
      lastHeartbeatMono = performance.now();
      runDir = path.join(config.paths.out, 'runs', runId);

      // Apply validated coordinator scheduler CLI overrides before admission (#11).
      const runConfig = msg.schedulerOverrides
        ? {
          ...config,
          scheduler: {
            ...config.scheduler,
            ...(msg.schedulerOverrides.mode !== undefined ? { mode: msg.schedulerOverrides.mode } : {}),
            ...(msg.schedulerOverrides.waitTimeoutSec !== undefined ? { waitTimeoutSec: msg.schedulerOverrides.waitTimeoutSec } : {}),
          },
        }
        : config;

      // Re-verify source cleanliness before acquiring execution locks/ports.
      const gitNow = captureGitState(root, { outDir: config.outDir ?? '.shardstack' });
      if (!gitNow.isGit || !gitNow.clean || gitNow.head !== parity.git.head) {
        phase = 'done';
        preparedPlan = null;
        channel.send({
          type: 'PREPARE_ACK',
          workerId,
          ok: false,
          error: 'source changed or became dirty before prepare',
        });
        return;
      }

      const needsAppLock = runConfig.app.build !== null || runConfig.app.framework === 'next';
      if (needsAppLock) appLock = acquireAppLock(runConfig.paths.app, runId);
      // Local in-process worker shares coordinator's outLock and single host registry record.
      if (!isLocal) {
        outLock = acquireLock(runConfig.paths.out, runId);
        mkdirSync(runDir, { recursive: true, mode: 0o700 });
        unregister = registerRun(runId, root, runDir, { projectName: runConfig.name });
      } else {
        mkdirSync(runDir, { recursive: true, mode: 0o700 });
      }

      const shardSpecs = frozenShards.map((s) => ({ index: s.index, slotIndex: s.slotIndex }));
      admitted = await admitRun({
        runId,
        root,
        config: runConfig,
        provider,
        shardSpecs,
        groups: shardSpecs.length,
        hostProbe: { ...resources.probe, capacity: resources.count, networkCapacity: resources.networkCapacity },
        env: env0,
        signal: runAbort.signal,
      });
      schedulerRelease = admitted.release;
      if (runAbort.signal.aborted || closing) {
        throw new Error('worker cancelled during prepare');
      }

      // Remote workers clean their own crashed leftovers (local host stale cleanup runs on coordinator).
      if (!isLocal) {
        const live = liveRunIds();
        const stale = findAllStale(live);
        if (stale.containers.length || stale.volumes.length || stale.networks.length) removeAllStale(stale);
        cleanupStaleTracked(live);
      }

      const portsByShard = {};
      for (const sh of admitted.layout) {
        portsByShard[sh.index] = {
          slotIndex: sh.slotIndex,
          ...(runConfig.app.start === null ? {} : { app: sh.web }),
          db: sh.db.port,
          ...sh.supabase,
          ...Object.fromEntries(Object.entries(sh.services ?? {}).map(([name, port]) => [`services.${name}`, port])),
        };
      }

      phase = 'prepared';
      resetPrepareLeaseTimer();

      channel.send({
        type: 'PREPARE_ACK',
        workerId,
        ok: true,
        effectivePorts: admitted.effectivePorts,
        portsByShard,
        allocation: admitted.allocation,
      });
    } catch (error) {
      phase = 'done';
      preparedPlan = null;
      releaseAllHostState();
      channel.send({
        type: 'PREPARE_ACK',
        workerId,
        ok: false,
        error: redactSecrets(error.message),
      });
    }
  };

  const handleStart = async (msg) => {
    if (started) return;
    if (phase !== 'prepared' || !preparedPlan) {
      channel.send({
        type: 'RUN_DONE',
        runId: msg.runId ?? runId,
        planHash: msg.planHash ?? planHash,
        workerId,
        cleanupStatus: 'unknown',
        cleanupFailed: assignedShards.map((s) => s.index),
        fatalError: { code: 'INVALID_START', detail: `unexpected START in worker phase "${phase}"` },
      });
      return;
    }
    if (msg.runId !== preparedPlan.runId || msg.planHash !== preparedPlan.planHash || msg.workerId !== preparedPlan.workerId) {
      releaseAllHostState();
      phase = 'done';
      finished = true;
      channel.send({
        type: 'RUN_DONE',
        runId: preparedPlan.runId,
        planHash: preparedPlan.planHash,
        workerId,
        cleanupStatus: 'confirmed',
        cleanupFailed: [],
        fatalError: { code: 'INVALID_START', detail: 'START identity does not match prepared plan' },
      });
      return;
    }
    if (!Number.isInteger(msg.totalShards) || msg.totalShards < preparedPlan.shards.length || msg.totalShards > 99) {
      releaseAllHostState();
      phase = 'done';
      finished = true;
      channel.send({
        type: 'RUN_DONE',
        runId: preparedPlan.runId,
        planHash: preparedPlan.planHash,
        workerId,
        cleanupStatus: 'confirmed',
        cleanupFailed: [],
        fatalError: { code: 'INVALID_START', detail: `invalid totalShards (${String(msg.totalShards)})` },
      });
      return;
    }
    if (prepareLeaseTimer) { clearTimeout(prepareLeaseTimer); prepareLeaseTimer = null; }
    started = true;
    phase = 'running';
    const total = msg.totalShards;
    const immutableShards = preparedPlan.shards;
    const attemptByIndex = new Map(immutableShards.map((s) => [s.index, s.attemptId]));
    const workerStartMono = performance.now();
    lastHeartbeatMono = performance.now();

    // Monotonic dead-man lease switch: abort & clean up if coordinator disappears silently.
    leaseTimer = setInterval(() => {
      if (performance.now() - lastHeartbeatMono > leaseTtlMs) {
        triggerRunAbort(`coordinator lease expired (${Math.round(leaseTtlMs / 1000)}s without heartbeat)`);
      }
    }, 1000);
    leaseTimer.unref?.();

    // Periodic progress & elapsed updates while shards run (independent of stdout buffering).
    progressTimer = setInterval(() => {
      for (const s of immutableShards) {
        const cur = shardSnapshots.get(s.index);
        if (!cur || ['passed', 'failed', 'setup_failed', 'aborted', 'cancelled'].includes(cur.state)) continue;
        const progress = readProgressFile(path.join(runDir, `shard-${s.index}`));
        if (progress) {
          channel.send({
            type: 'SHARD_UPDATE',
            runId,
            planHash,
            workerId,
            shardIndex: s.index,
            patch: { progress, workerElapsedMs: Math.round(performance.now() - startedMono) },
          });
        }
      }
    }, 1000);
    progressTimer.unref?.();

    const batch = await executeShardBatch({
      config,
      provider,
      pwSearchDirs,
      rootDir,
      env0,
      runId,
      runDir,
      total,
      layout: admitted.layout,
      shardPlans: immutableShards,
      runAbort,
      setupAbort,
      manageAppLock: Boolean(appLock),
      sanitizeReport: projectMinimalReport,
      getFirstSetupCause: () => firstSetupCause,
      isAborted: () => Boolean(abortReason) || runAbort.signal.aborted,
      onShardUpdate: (index, patch) => sendShardUpdate(index, patch),
      onSetupFailure: (shardIndex, message) => {
        if (!firstSetupCause) firstSetupCause = { shard: shardIndex, message };
        channel.send({
          type: 'SHARD_SETUP_FAILED',
          runId,
          planHash,
          workerId,
          shardIndex,
          detail: redactSecrets(message),
        });
      },
      onShardResult: () => {},
    });

    if (leaseTimer) { clearInterval(leaseTimer); leaseTimer = null; }
    if (progressTimer) { clearInterval(progressTimer); progressTimer = null; }

    const cleanupFailedSet = new Set(batch.cleanupFailed);
    const sourceAfter = captureGitState(root, { outDir: config.outDir ?? '.shardstack' });
    const workerWallMs = Math.round(performance.now() - workerStartMono);
    const workerMetrics = aggregatePhaseMetrics(batch.shardPhases, {
      cliStartedAt: 0,
      cliEndedAt: workerWallMs,
      provider: provider.name,
    });

    const outcomeByIndex = new Map(batch.outcomes.map((o) => [o.index, o]));
    for (const assigned of immutableShards) {
      const res = outcomeByIndex.get(assigned.index) ?? {
        index: assigned.index,
        report: null,
        exitCode: null,
        setupError: batch.fatalError?.detail ?? abortReason ?? 'shard did not produce an outcome',
        cancelled: false,
        cancelledBy: null,
      };
      const shardCleanup = cleanupFailedSet.has(assigned.index) ? 'incomplete' : 'confirmed';
      const phasesEntry = batch.shardPhases.find((p) => p.index === assigned.index)?.phases ?? {};
      channel.send({
        type: 'SHARD_RESULT',
        runId,
        planHash,
        workerId,
        shardIndex: assigned.index,
        slotIndex: assigned.slotIndex,
        attemptId: attemptByIndex.get(assigned.index) ?? assigned.attemptId,
        exitCode: res.exitCode,
        report: res.report ? projectMinimalReport(res.report, config.runner.type) : null,
        setupError: res.setupError ? redactSecrets(res.setupError) : null,
        cancelled: Boolean(res.cancelled),
        cancelledBy: res.cancelledBy ?? null,
        cleanupStatus: shardCleanup,
        phases: sanitizePhases(phasesEntry) ?? {},
      });
    }

    if (!isLocal) {
      try { pruneRuns(path.join(config.paths.out, 'runs')); } catch { /* best-effort retention */ }
    }
    const cleanupStatus = batch.cleanupFailed.length ? 'incomplete' : 'confirmed';
    phase = 'done';
    finished = true;
    releaseAllHostState();
    channel.send({
      type: 'RUN_DONE',
      runId,
      planHash,
      workerId,
      cleanupStatus,
      cleanupFailed: batch.cleanupFailed,
      sourceAfter: {
        isGit: sourceAfter.isGit,
        head: sourceAfter.head,
        clean: sourceAfter.clean,
        dirtyFiles: sourceAfter.dirtyFiles,
        hash: sourceAfter.hash,
      },
      metrics: workerMetrics,
      aborted: abortReason ? redactSecrets(abortReason) : null,
      fatalError: batch.fatalError ? { ...batch.fatalError, detail: redactSecrets(batch.fatalError.detail ?? '') } : null,
    });
  };

  let chain = Promise.resolve();
  const channel = createNdjsonChannel(input, protocolOut, {
    onMessage: (msg) => {
      if (msg.v !== PROTOCOL_VERSION) {
        if (msg.type === 'HELLO') {
          channel.send({ type: 'HELLO_ACK', workerId: msg.workerId ?? workerId, ok: false, problems: [`unsupported protocol version: ${String(msg.v)}`] });
        }
        return;
      }
      // Heartbeats and cancellations must bypass the async setup queue immediately.
      if (msg.type === 'HEARTBEAT') {
        lastHeartbeatMono = performance.now();
        if (phase === 'prepared' && !started) resetPrepareLeaseTimer();
        return;
      }
      if (msg.type === 'CANCEL_SETUP') {
        if (!firstSetupCause && msg.shardIndex) {
          firstSetupCause = { shard: msg.shardIndex, message: redactSecrets(msg.reason || 'cancelled by coordinator') };
        }
        setupAbort.abort(firstSetupCause ?? { shard: msg.shardIndex ?? null, message: redactSecrets(msg.reason || 'cancelled') });
        return;
      }
      if (msg.type === 'CANCEL_RUN') {
        triggerRunAbort(msg.reason || 'cancelled by coordinator');
        return;
      }
      if (msg.type === 'SHUTDOWN') {
        closing = true;
        if (phase !== 'done' && (phase === 'preparing' || phase === 'prepared' || phase === 'running')) {
          triggerRunAbort('shutdown requested');
          chain.finally(() => {
            phase = 'done';
            finished = true;
            releaseAllHostState();
            channel.close();
            resolveDone();
          });
          return;
        }
        phase = 'done';
        finished = true;
        releaseAllHostState();
        channel.close();
        resolveDone();
        return;
      }
      if (msg.type === 'HELLO') {
        chain = chain.then(() => handleHello(msg)).catch((err) => {
          channel.send({ type: 'HELLO_ACK', workerId: msg.workerId ?? workerId, ok: false, problems: [redactSecrets(err.message)] });
        });
      } else if (msg.type === 'PREPARE') {
        chain = chain.then(() => handlePrepare(msg)).catch((err) => {
          phase = 'done';
          releaseAllHostState();
          channel.send({ type: 'PREPARE_ACK', workerId: msg.workerId ?? workerId, ok: false, error: redactSecrets(err.message) });
        });
      } else if (msg.type === 'START') {
        chain = chain.then(() => handleStart(msg)).catch((err) => {
          phase = 'done';
          finished = true;
          releaseAllHostState();
          channel.send({
            type: 'RUN_DONE',
            runId,
            planHash,
            workerId,
            cleanupStatus: 'unknown',
            cleanupFailed: assignedShards.map((s) => s.index),
            fatalError: { code: 'WORKER_CRASH', detail: redactSecrets(err.message) },
          });
        });
      }
    },
    onError: (err) => {
      if (phase === 'preparing' || phase === 'prepared' || phase === 'running') {
        triggerRunAbort(`channel error: ${err.message}`);
      }
    },
    onClose: () => {
      closing = true;
      if (!finished && (phase === 'preparing' || phase === 'prepared' || phase === 'running')) {
        triggerRunAbort('coordinator disconnected');
      }
      chain.finally(() => {
        releaseAllHostState();
        if (!isLocal) {
          process.off('SIGINT', onSig);
          process.off('SIGTERM', onSig);
        }
        resolveDone();
      });
    },
  });

  try {
    await donePromise;
  } finally {
    if (!isLocal) {
      process.off('SIGINT', onSig);
      process.off('SIGTERM', onSig);
    }
    restoreStdout?.();
  }
  return 0;
}
