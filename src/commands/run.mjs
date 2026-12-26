// `shardstack run`: lists the suite, plans the shards, coordinates host capacity and active ports,
// runs optional shared preflight once, pre-allocates isolated Docker networks with rollback, gives
// every shard its own database instance, app build (when configured) and app server, runs tests in
// parallel with unified cancellation, setup fail-fast, per-phase timing instrumentation, explicit
// test Docker tracking, non-binding failure diagnostics, complete cleanup and race-safe publication.
import { existsSync, mkdirSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { createBuildDir, removeBuilds, restoreNextEnv, snapshotNextEnv, startApp, stopApp, waitForApp } from '../build.mjs';
import { checkDocker, checkEnv, checkFiles, checkNode, checkProviderTools, checkResources, failed } from '../checks.mjs';
import { loadConfig } from '../config.mjs';
import { cleanupStaleTracked, cleanupTrackedResources, discardTrackedOwnerFile, readTrackedResources } from '../docker-tracking.mjs';
import { baseEnv, commandProblems, dotEnvProblems, dryPlaceholders, envProblems, fill, fillEnv, passEnvProblems, placeholders, redactSecrets, userPassEnvValues } from '../env.mjs';
import { sourceFingerprint } from '../fingerprint.mjs';
import { aggregatePhaseMetrics, createPhaseTracker, RUN_PHASES, SHARD_PHASES } from '../metrics.mjs';
import { createStatus } from '../monitor-state.mjs';
import { networksPerShard, preallocateShardNetworks } from '../networks.mjs';
import { BUILD_DIR_ENV } from '../next.mjs';
import { filesByProject, layoutShards, planShards, selectFiles } from '../plan.mjs';
import { abortableSleep, checkPortFree, cpuTemperatureC, exited, startTree, stopTree } from '../platform.mjs';
import { formatRangeOverlapWarning, resolvePortPlan } from '../ports.mjs';
import { findAllStale, getProvider, removeAllStale } from '../providers/index.mjs';
import { evaluate, extractTimings } from '../report.mjs';
import { listSuite, mergeRunnerReports, runShardTests } from '../runners/index.mjs';
import { admitRun, PortConflictError, SchedulerTimeoutError } from '../scheduler.mjs';
import { needsInternalNetwork, startShardServices, stopShardServices } from '../services.mjs';
import { acquireAppLock, acquireLock, liveRunIds, newRunId, publishLastRun, readSkips, readTimings, registerRun, saveTimings, writeJson } from '../state.mjs';
import { MARK, bold, dim, green, red, say, seconds, shardLine, yellow } from '../ui.mjs';

const KEEP_RUNS = 5;

/** Simple FIFO async semaphore for bounded shard setup concurrency (`shards.setupConcurrency`). */
function createSemaphore(limit) {
  let available = limit;
  const waiters = [];
  return {
    acquire(signal) {
      if (signal?.aborted) return Promise.reject(new Error('run stopped'));
      if (available > 0) {
        available--;
        return Promise.resolve();
      }
      return new Promise((resolve, reject) => {
        const entry = { resolve, reject, signal };
        const onAbort = () => {
          const idx = waiters.indexOf(entry);
          if (idx !== -1) waiters.splice(idx, 1);
          reject(new Error('run stopped'));
        };
        entry.onAbort = onAbort;
        signal?.addEventListener('abort', onAbort, { once: true });
        waiters.push(entry);
      });
    },
    release() {
      const next = waiters.shift();
      if (next) {
        next.signal?.removeEventListener('abort', next.onAbort);
        next.resolve();
      } else {
        available++;
      }
    },
  };
}

const tailOf = (file, n = 10) => {
  try {
    return readFileSync(file, 'utf8').trim().split('\n').slice(-n).join('\n');
  } catch {
    return '';
  }
};

/**
 * Runs once-per-run invariant preflight command(s) before starting any shard database or build.
 * Returns null on success, or `{ code, detail }` on failure.
 */
export async function runSharedPreflight(commands, { cwd, env, logPath, children, signal, secrets = [] }) {
  const list = Array.isArray(commands) ? commands : (typeof commands === 'string' && commands.trim() ? [commands] : []);
  if (!list.length) return null;
  for (const command of list) {
    if (signal?.aborted) return { code: 'RUN_ABORTED', detail: 'stopped with the run' };
    const t0 = Date.now();
    const child = startTree(command, { cwd, env, logPath });
    children.add(child);
    let code;
    let treeStopped = true;
    try {
      code = await exited(child);
    } finally {
      children.delete(child);
      treeStopped = await stopTree(child, { graceMs: 5000 });
    }
    if (signal?.aborted) return { code: 'RUN_ABORTED', detail: 'stopped with the run' };
    if (!treeStopped) {
      return {
        code: 'PREFLIGHT_CLEANUP_INCOMPLETE',
        detail: 'shared preflight left surviving background processes',
      };
    }
    if (code !== 0) {
      const tail = redactSecrets(tailOf(logPath, 8), secrets);
      const snippet = tail ? `\n${tail}` : '';
      return {
        code: 'PREFLIGHT_FAILED',
        detail: `shared preflight failed (exit ${code}), see ${logPath}${snippet}`,
      };
    }
    say(dim(`Preflight passed in ${seconds(Date.now() - t0)}`));
  }
  return null;
}

/**
 * @param {{ root: string, shards?: number, files?: string[], dryRun?: boolean, schedulerMode?: string, waitTimeoutSec?: number }} options
 * @returns {Promise<number>} exit code: 0 green, 1 test failures, 2 the run itself is not trustworthy
 */
export async function runCommand({ root, shards: requested, files, dryRun = false, schedulerMode, waitTimeoutSec }) {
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

  const allowedSkips = config.skips === 'file' ? readSkips(root) : {};
  // 1. Preconditions.
  const checks = [checkNode(), ...checkFiles(config), checkEnv(config)];
  if (!dryRun) checks.push(await checkDocker(env0), ...(await checkProviderTools(config, env0, root)));
  const blocking = failed(checks);
  if (blocking.length) {
    for (const c of blocking) say(`${MARK.fail} ${c.name}: ${c.detail}${c.fix ? dim(` (${c.fix})`) : ''}`);
    say(red('\nNot started. "npx shardstack doctor" shows every check.'));
    return 2;
  }

  // 2. The suite and capacity probe.
  const listing = await listSuite(config, {
    pwSearchDirs,
    env: { ...env0, ...fillEnv(config.env, dryPlaceholders(config, provider)) },
  });
  const rootDir = listing.rootDir ?? null;
  const support = new Set(listing.support);
  const all = listing.tests.filter((t) => !support.has(t.project));
  const tests = selectFiles(all, files);
  if (!tests.length) { say(red('✗ No tests matched. Check runner.dir / runner.pattern or --files.')); return 2; }
  const groups = new Set(tests.map((t) => `${t.project}\u0000${t.file}`)).size;
  const resources = await checkResources(config, root, { env: env0, docker: !dryRun });
  const capacity = resources.count;
  const limitingFactors = resources.explanation?.limitingFactors ?? [];
  const perShardNets = networksPerShard(config);

  // Enforce known Docker network capacity before provisioning: never silently reduce explicit
  // --shards requests and never silently disable database.isolateNetwork.
  const desiredCount = Math.max(1, Math.min(requested ?? capacity, groups, config.shards.max));
  if (!dryRun && perShardNets.total > 0 && resources.networkCapacity?.confidence === 'known' && resources.networkCapacity.available !== null) {
    const needed = desiredCount * perShardNets.total;
    if (requested !== undefined && needed > resources.networkCapacity.available) {
      say(red(`✗ Docker network capacity insufficient for --shards ${requested}: needs ${needed} networks (${desiredCount} × ${perShardNets.summary}), only ${resources.networkCapacity.available} available (pool ${resources.networkCapacity.totalCapacity}, existing ${resources.networkCapacity.existingBridgeNetworks}, headroom ${resources.networkCapacity.headroom}).`));
      say(dim('  Lower --shards, run "npx shardstack clean", or expand Docker default-address-pools.'));
      return 2;
    }
    if (requested === undefined && resources.explanation?.insufficientNetworks) {
      say(red(`✗ Docker network capacity insufficient even for 1 shard: needs ${perShardNets.total} networks (${perShardNets.summary}), only ${resources.networkCapacity.available} available.`));
      say(dim('  Run "npx shardstack clean" or expand Docker default-address-pools.'));
      return 2;
    }
  }

  const timings = readTimings(config.paths.out);
  const runId = newRunId();
  const unit = config.runner.type === 'node-test' ? 'file' : 'test';
  const quantity = (n) => `${n} ${unit}${n === 1 ? '' : 's'}`;
  const selection = unit === 'file' ? quantity(groups) : `${tests.length} tests in ${groups} spec files`;

  const printPlan = (count, plan, layout, replanned, overlaps) => {
    const layoutByIndex = new Map(layout.map((sh) => [sh.index, sh]));
    const capNote = requested
      ? ''
      : dim(` (machine allows ${capacity}${limitingFactors.length ? `, limited by ${limitingFactors.join(', ')}` : ''})`);
    say(`${bold('shardstack')} ${dim(`run ${runId}`)}: ${selection}, ${count} shard${count === 1 ? '' : 's'}${capNote}${plan.untimed ? dim(`, ${plan.untimed} without a recorded time`) : ''}`);
    if (replanned?.length) {
      say(yellow(`! Replanned automatic ports: ${replanned.map((r) => `${r.group} ${r.from}→${r.to}`).join(', ')}`));
    }
    const overlapMsg = formatRangeOverlapWarning(overlaps);
    if (overlapMsg) {
      say(yellow(`! Port range overlap: ${overlapMsg}`));
    }
    for (const s of plan.shards) {
      const sh = layoutByIndex.get(s.index) ?? layout[s.index - 1];
      const appPart = config.app.start === null ? 'no app' : `app ${sh.web}`;
      say(dim(`  shard ${s.index}: ${quantity(s.tests.length)}, ~${seconds(s.ms)}, ports ${appPart} / ${provider.portSummary(sh)}`));
    }
  };

  if (dryRun) {
    const dryPlan = planShards(tests, timings, desiredCount);
    const resolved = await resolvePortPlan({
      count: desiredCount,
      runId,
      config,
      provider,
      allowReplan: Boolean(config.ports.autoReplan || config.scheduler.mode === 'shared'),
    });
    printPlan(desiredCount, dryPlan, resolved.layout, resolved.replanned, resolved.overlaps);
    if (!resolved.ok) {
      for (const c of resolved.conflicts.slice(0, 5)) say(yellow(`! Port conflict: shard ${c.shard} ${c.name}:${c.port} (${c.reason})`));
    }
    return 0;
  }

  // 3. Run: acquire scoped locks immediately inside try/finally so nothing leaks on early errors.
  const needsAppLock = config.app.build !== null || config.app.framework === 'next';
  const runDir = path.join(config.paths.out, 'runs', runId);
  const started = Date.now();
  const runPhases = createPhaseTracker(RUN_PHASES);
  const shardTrackers = new Map();
  const runAbort = new AbortController();
  let aborted = null;
  let signalCount = 0;
  const children = new Set();
  const spawnedTrees = new Set();
  const setupChildren = new Set();
  const stacks = new Map();

  const abort = (reason) => {
    if (aborted) return;
    aborted = reason;
    say(red(`\nStopping: ${reason}`));
    runAbort.abort(reason);
    for (const child of children) stopTree(child, { graceMs: 5000 }).catch(() => {});
  };
  const onSignal = (signal) => {
    signalCount++;
    if (signalCount === 1) {
      abort(`received ${signal}`);
    } else {
      say(yellow(`\nReceived ${signal} again; finishing teardown…`));
      for (const child of children) stopTree(child, { graceMs: 1000 }).catch(() => {});
    }
  };

  let appLock = null;
  let outLock = null;
  let unregister = null;
  let schedulerRelease = null;
  let status = null;
  let nextEnv = null;
  let sourceStart = null;
  let timeout = null;
  let rollbackPrealloc = null;
  let runEntered = false;
  let count = desiredCount;
  let plan = planShards(tests, timings, count);
  let layout = layoutShards(count, runId, config.ports, provider, config.services);
  let fatalError = null;
  const results = [];
  let cleanupFailed = [];
  let exitCode = 2;

  process.on('SIGINT', onSignal);
  process.on('SIGTERM', onSignal);

  try {
    if (needsAppLock) appLock = acquireAppLock(appDir, runId);
    outLock = acquireLock(config.paths.out, runId);
    mkdirSync(runDir, { recursive: true, mode: 0o700 });
    runEntered = true;
    unregister = registerRun(runId, root, runDir, { projectName: config.name });
    status = createStatus(runDir, runId, config, layout, plan.shards);
    timeout = setTimeout(() => abort(`the run took longer than timeoutMin (${config.timeoutMin} min)`), config.timeoutMin * 60000);
    timeout.unref?.();

    // 3a. Host scheduler admission + active port preflight (#19, #21).
    if (config.scheduler.mode !== 'independent') {
      status.phase('waiting');
      runPhases.start('scheduler_wait');
    } else {
      runPhases.skip('scheduler_wait');
    }
    let admitted = null;
    try {
      admitted = await admitRun({
        runId,
        root,
        config,
        provider,
        requestedShards: requested,
        groups,
        hostProbe: { ...resources.probe, capacity, networkCapacity: resources.networkCapacity },
        env: env0,
        signal: runAbort.signal,
        onWaiting: (waitInfo) => {
          status.scheduler(waitInfo);
          say(yellow(`Waiting (${waitInfo.mode}): ${waitInfo.reason}`));
        },
      });
      if (config.scheduler.mode !== 'independent') runPhases.end('scheduler_wait', { status: 'ok' });
      schedulerRelease = admitted.release;
      count = admitted.count;
      layout = admitted.layout;
      plan = planShards(tests, timings, count);
      status.setLayout(layout, plan.shards);
      if (config.scheduler.mode !== 'independent') {
        status.scheduler({
          mode: config.scheduler.mode,
          state: 'admitted',
          reason: null,
          queuePosition: null,
          heldBy: [],
          allocation: admitted.allocation,
        });
      }
      printPlan(count, plan, layout, admitted.replanned, admitted.overlaps);
      writeJson(path.join(runDir, 'plan.json'), {
        runId,
        provider: provider.name,
        count,
        ports: admitted.effectivePorts,
        allocation: admitted.allocation,
        shards: plan.shards.map((s) => ({ index: s.index, ms: s.ms, groups: s.groups })),
      });
    } catch (error) {
      if (config.scheduler.mode !== 'independent') {
        runPhases.end('scheduler_wait', { status: aborted || runAbort.signal.aborted ? 'aborted' : 'failed' });
      }
      if (aborted || runAbort.signal.aborted) {
        printPlan(count, plan, layout, [], null);
      } else if (error instanceof PortConflictError) {
        printPlan(count, plan, layout, [], null);
        fatalError = { code: 'PORT_CONFLICT', detail: error.message };
      } else if (error instanceof SchedulerTimeoutError) {
        printPlan(count, plan, layout, [], null);
        fatalError = { code: 'SCHEDULER_TIMEOUT', detail: error.message };
      } else {
        throw error;
      }
    }

    // 3b. Clean leftovers from crashed previous runs (never touches live runs).
    if (!fatalError && !aborted) {
      runPhases.start('stale_cleanup');
      const live = liveRunIds();
      const stale = findAllStale(live);
      for (const error of stale.errors) say(yellow(redactSecrets(error)));
      if (stale.containers.length || stale.volumes.length || stale.networks.length) {
        const removed = removeAllStale(stale);
        for (const error of removed.errors.slice(stale.errors.length)) say(yellow(redactSecrets(error)));
        say(dim(`Removed leftovers of earlier runs: ${removed.containers} containers, ${removed.volumes} volumes, ${removed.networks} networks.`));
      }
      const staleTracked = cleanupStaleTracked(live);
      for (const error of staleTracked.errors) say(yellow(redactSecrets(error)));
      if (staleTracked.containers || staleTracked.volumes || staleTracked.networks) {
        say(dim(`Removed tracked test leftovers: ${staleTracked.containers} containers, ${staleTracked.volumes} volumes, ${staleTracked.networks} networks.`));
      }
      runPhases.end('stale_cleanup', { status: 'ok' });
    } else {
      runPhases.skip('stale_cleanup');
    }

    // 3c. Shared once-per-run preflight checks before any DB or build (#23).
    if (!fatalError && !aborted && config.preflight) {
      status.phase('preflight');
      runPhases.start('preflight');
      const preflightRes = await runSharedPreflight(config.preflight, {
        cwd: config.root,
        env: env0,
        logPath: path.join(runDir, 'preflight.log'),
        children,
        signal: runAbort.signal,
      });
      runPhases.end('preflight', { status: aborted ? 'aborted' : preflightRes ? 'failed' : 'ok' });
      if (preflightRes && !aborted) {
        fatalError = preflightRes;
      }
    } else {
      runPhases.skip('preflight');
    }

    // 3d. Pre-allocate ShardStack-owned Docker networks before starting any DB or build (#20).
    let preallocatedNetworks = null;
    if (!fatalError && !aborted) {
      status.phase('running');
      nextEnv = config.app.framework === 'next' ? snapshotNextEnv(appDir) : null;
      sourceStart = sourceFingerprint(root);
      runPhases.start('network_prealloc');
      try {
        const prealloc = await preallocateShardNetworks(layout, {
          config,
          provider,
          env: env0,
          signal: runAbort.signal,
        });
        preallocatedNetworks = prealloc.created;
        rollbackPrealloc = prealloc.rollback;
        runPhases.end('network_prealloc', { status: 'ok' });
      } catch (error) {
        runPhases.end('network_prealloc', { status: aborted || error.code === 'RUN_ABORTED' ? 'aborted' : 'failed' });
        if (!aborted && error.code !== 'RUN_ABORTED') {
          if (error.rollbackErrors?.length) {
            say(yellow(`Network rollback warnings: ${error.rollbackErrors.join('; ')}`));
          }
          fatalError = { code: error.code || 'NETWORK_CREATE_FAILED', detail: error.message };
        }
      }
    } else {
      runPhases.skip('network_prealloc');
    }

    // 3e. Execute shards in parallel (with optional setupConcurrency, failFastSetup & phase tracking).
    if (!fatalError && !aborted) {
      runPhases.start('shards');
      const layoutByIndex = new Map(layout.map((sh) => [sh.index, sh]));
      for (const s of plan.shards) {
        const sh = layoutByIndex.get(s.index) ?? layout[s.index - 1];
        const shardDir = path.join(runDir, `shard-${sh.index}`);
        const workdir = path.join(shardDir, 'stack');
        const tracker = createPhaseTracker(SHARD_PHASES);
        shardTrackers.set(sh.index, tracker);
        stacks.set(sh.index, { shard: sh, workdir, shardDir, tracker });
      }
      // Once stacks are registered, teardown owns network cleanup (no duplicate prealloc rollback).
      rollbackPrealloc = null;

      const setupAbort = new AbortController();
      let firstSetupCause = null;
      const onSetupFailure = (shardIndex, message) => {
        if (firstSetupCause) return;
        firstSetupCause = { shard: shardIndex, message };
        if (config.failFastSetup) {
          setupAbort.abort(firstSetupCause);
          for (const child of setupChildren) stopTree(child, { graceMs: 5000 }).catch(() => {});
        }
      };
      const setupSemaphore = config.shards.setupConcurrency ? createSemaphore(config.shards.setupConcurrency) : null;

      const outcomes = await Promise.all(plan.shards.map((s) => runShard({
        status,
        config,
        provider,
        pwSearchDirs,
        rootDir,
        env0,
        runId,
        runDir,
        total: count,
        shard: layoutByIndex.get(s.index) ?? layout[s.index - 1],
        tracker: shardTrackers.get(s.index),
        files: filesByProject(s),
        children,
        spawnedTrees,
        setupChildren,
        stacks,
        runSignal: runAbort.signal,
        setupAbort,
        getFirstSetupCause: () => firstSetupCause,
        onSetupFailure,
        setupSemaphore,
        preallocatedNetworks,
        isAborted: () => aborted,
      })));
      results.push(...outcomes);
      runPhases.end('shards', { status: aborted ? 'aborted' : outcomes.some((o) => o.setupError) ? 'failed' : 'ok' });
    } else {
      runPhases.skip('shards');
    }
  } finally {
    if (timeout) clearTimeout(timeout);
    if (status) status.phase('cleaning');
    if (runEntered) {
      say(dim('Cleaning up…'));
      runPhases.start('cleanup');
    }
    const allTrees = new Set([...children, ...spawnedTrees]);
    const stopResults = await Promise.all([...allTrees].map((c) => stopTree(c, { graceMs: 5000 })));
    const survivingChildren = stopResults.some((ok) => ok === false);
    if (stacks.size) {
      cleanupFailed = await cleanupStacks([...stacks.values()], {
        stopServices: stopShardServices,
        cleanupTracked: (shard, shardDir) => {
          const trackFile = shardDir ? path.join(shardDir, 'docker-resources.jsonl') : null;
          const records = trackFile ? readTrackedResources(trackFile) : [];
          const res = cleanupTrackedResources(records, {
            projectId: shard.projectId,
            allowCleanup: Boolean(config.dockerTracking?.allowCleanup),
          });
          if (!res.errors.length) discardTrackedOwnerFile(shard.projectId);
          return res.errors;
        },
        remove: (shard, workdir) => provider.remove(shard, { workdir, env: env0, reuseNetwork: Boolean(config.network?.reuse) }),
        update: status.update,
      });
    } else if (rollbackPrealloc) {
      const rbErrors = await rollbackPrealloc();
      if (rbErrors.length) say(yellow(`Network rollback warnings: ${rbErrors.join('; ')}`));
    }
    if (survivingChildren && stacks.size) {
      cleanupFailed = [...new Set([...cleanupFailed, ...stacks.keys()])].sort((a, b) => a - b);
    }
    if (config.app.build !== null && appLock) removeBuilds(appDir, runId);
    if (nextEnv) restoreNextEnv(nextEnv);
    if (runEntered) runPhases.end('cleanup', { status: cleanupFailed.length ? 'incomplete' : 'ok' });
    // App mutations are complete; release appLock before final output publication.
    if (appLock) { appLock(); appLock = null; }
    // Release host scheduler reservation immediately once all Docker/app resources are torn down.
    if (schedulerRelease) { schedulerRelease(); schedulerRelease = null; }
    if (status) {
      status.phase(aborted ? 'aborted' : fatalError ? 'failed' : results.length === count ? 'finished' : 'interrupted');
    }
    if (unregister) { unregister(); unregister = null; }
    process.off('SIGINT', onSignal);
    process.off('SIGTERM', onSignal);

    // 4. Verdict & Race-Safe Publication (STILL holding outLock until all writes finish — #22).
    if (runEntered) {
      try {
        const sourceEnd = sourceStart ? sourceFingerprint(root) : null;
        const evaluation = {
          cleanupFailed,
          strictCleanup: config.strictCleanup,
          inventory: listing.tests.map((t) => t.key),
          aborted,
          fatalError,
          planned: tests.map((t) => t.key),
          support: [...support],
          runId,
          shards: results,
          skips: config.skips,
          allowedSkips,
          sourceStart,
          sourceEnd,
        };
        const verdict = evaluateAndSaveTimings(evaluation, config.paths.out, all.map((t) => t.key), {
          lock: outLock,
          allowPrune: !files?.length,
        });
        let htmlReport = null;
        if (!fatalError && !aborted && results.length && config.runner.type === 'playwright') {
          runPhases.start('report_merge');
          htmlReport = await mergeRunnerReports(config, { appDir, pwSearchDirs, runDir, env: env0 });
          runPhases.end('report_merge', { status: 'ok' });
        } else {
          runPhases.skip('report_merge');
        }
        const endedAt = Date.now();
        const metrics = aggregatePhaseMetrics(
          [...shardTrackers.entries()].map(([index, tr]) => ({ index, phases: tr.snapshot() })),
          { cliStartedAt: started, cliEndedAt: endedAt, runPhases: runPhases.snapshot(), provider: provider.name },
        );
        const summary = {
          runId,
          ...(config.name ? { projectName: config.name } : {}),
          cleanupFailed,
          provider: provider.name,
          startedAt: new Date(started).toISOString(),
          durationMs: endedAt - started,
          shards: count,
          ...verdict,
          metrics,
          htmlReport,
        };
        writeJson(path.join(runDir, 'summary.json'), summary);
        publishLastRun(config.paths.out, summary, { lock: outLock });
        pruneRuns(path.join(config.paths.out, 'runs'));
        printVerdict(summary, runDir, root);
        exitCode = verdict.exitCode;
      } finally {
        if (outLock) { outLock(); outLock = null; }
      }
    } else {
      if (outLock) { outLock(); outLock = null; }
    }
  }

  return exitCode;
}

export function evaluateAndSaveTimings(evaluation, outDir, existingKeys, { lock, allowPrune = true } = {}) {
  const verdict = evaluate(evaluation);
  const extracted = extractTimings(evaluation, verdict);
  let saved = null;
  const prune = Boolean(allowPrune && extracted.prune);
  if (extracted.timings && (extracted.accepted > 0 || prune)) {
    saved = saveTimings(outDir, extracted.timings, existingKeys, {
      lock,
      prune,
      sources: extracted.sources,
    });
  }
  verdict.timingStats = {
    accepted: extracted.accepted,
    rejected: extracted.rejected,
    pruned: Boolean(saved && prune),
    reason: extracted.reason,
  };
  return verdict;
}

// All cleanup steps (sidecars, opt-in tracked test resources, provider stack) must run even when one
// throws. Never copy provider output into the verdict, which may be consumed by CI without status.json.
export async function cleanupStacks(stacks, { stopServices, cleanupTracked = null, remove, update }) {
  const results = await Promise.all(stacks.map(async ({ shard, workdir, shardDir, tracker }) => {
    tracker?.start('cleanup');
    let failed = false;
    try { if (stopServices(shard).length > 0) failed = true; } catch { failed = true; }
    if (cleanupTracked) {
      try { if ((await cleanupTracked(shard, shardDir)).length > 0) failed = true; } catch { failed = true; }
    }
    try { await remove(shard, workdir); } catch { failed = true; }
    tracker?.end('cleanup', { status: failed ? 'incomplete' : 'ok' });
    update(shard.index, {
      cleanup: failed ? 'incomplete' : 'done',
      ...(tracker ? { phases: tracker.snapshot() } : {}),
    });
    return failed ? shard.index : null;
  }));
  return results.filter((index) => index !== null);
}

/** Waits while the CPU is at or above the configured limit (at most ten minutes). */
async function coolDown(maxC, index, signal) {
  if (!maxC) return;
  const deadline = Date.now() + 10 * 60000;
  let told = false;
  while (Date.now() < deadline && !signal?.aborted) {
    const temp = cpuTemperatureC();
    if (temp === null || temp < maxC) return;
    if (!told) { shardLine(index, yellow(`CPU at ${temp} °C, waiting to cool below ${maxC} °C`)); told = true; }
    if (!(await abortableSleep(10000, signal))) return;
  }
}

async function runShard({
  status,
  config,
  provider,
  pwSearchDirs,
  rootDir = null,
  env0,
  runId,
  runDir,
  total,
  shard,
  tracker,
  files,
  children,
  spawnedTrees = null,
  setupChildren,
  stacks,
  runSignal,
  setupAbort,
  getFirstSetupCause,
  onSetupFailure,
  setupSemaphore,
  preallocatedNetworks,
  isAborted,
  sanitizeReport = null,
}) {
  const dir = path.join(runDir, `shard-${shard.index}`);
  const shardOutputDir = path.join(dir, 'artifacts');
  mkdirSync(shardOutputDir, { recursive: true, mode: 0o700 });
  const log = (name) => path.join(dir, `${name}.log`);
  const appUrl = `http://127.0.0.1:${shard.web}`;
  const result = { index: shard.index, report: null, exitCode: null, setupError: null, cancelled: false, cancelledBy: null };
  const setupSignal = AbortSignal.any([runSignal, setupAbort.signal]);
  const update = (patch) => status.update(shard.index, { ...patch, ...(tracker ? { phases: tracker.snapshot() } : {}) });
  const checkSetupAbort = () => {
    if (runSignal.aborted || isAborted()) throw new Error('run stopped');
    if (setupAbort.signal.aborted) throw Object.assign(new Error('setup cancelled'), { setupCancelled: true });
  };

  const step = async (state, phaseName, name, fn, { isSetup = true, combined = false } = {}) => {
    if (isSetup) checkSetupAbort();
    else if (runSignal.aborted || isAborted()) throw new Error('run stopped');
    const t0 = Date.now();
    tracker?.start(phaseName, { startedAt: t0, combined });
    update({ state, stepStarted: t0 });
    try {
      const value = await fn();
      tracker?.end(phaseName, { status: 'ok' });
      update({});
      shardLine(shard.index, `${name} ${dim(seconds(Date.now() - t0))}`);
      return value;
    } catch (error) {
      const endStatus = (runSignal.aborted || isAborted()) ? 'aborted'
        : (error?.setupCancelled || (isSetup && setupAbort.signal.aborted)) ? 'cancelled'
        : 'failed';
      tracker?.end(phaseName, { status: endStatus });
      update({});
      throw error;
    }
  };
  const pids = {};
  const track = (child, role = 'step', { isSetup = false } = {}) => {
    children.add(child);
    spawnedTrees?.add(child);
    if (isSetup) setupChildren.add(child);
    pids[role] = child.pid;
    update({ pids });
    child.once('close', () => {
      children.delete(child);
      setupChildren.delete(child);
      if (pids[role] === child.pid) {
        delete pids[role];
        update({ pids });
      }
    });
    return child;
  };

  let server = null;
  let shardSecrets = [];
  let inSetup = true;
  let holdingPermit = false;

  try {
    checkSetupAbort();
    if (setupSemaphore) {
      tracker?.start('queue_wait');
      update({ state: 'queued' });
      try {
        await setupSemaphore.acquire(setupSignal);
        holdingPermit = true;
        tracker?.end('queue_wait', { status: 'ok' });
      } catch (err) {
        tracker?.end('queue_wait', { status: runSignal.aborted ? 'aborted' : 'cancelled' });
        throw err;
      }
      checkSetupAbort();
    } else {
      tracker?.skip('queue_wait');
    }

    const workdir = path.join(dir, 'stack');
    provider.prepare(shard, { config, workdir, appUrl });
    if (!stacks.has(shard.index)) stacks.set(shard.index, { shard, workdir, shardDir: dir, tracker });
    await step('db_starting', 'db', 'database up', () => provider.start(shard, {
      config, workdir, env: env0, isAborted: () => setupSignal.aborted, signal: setupSignal, preallocatedNetworks,
    }), { combined: provider.name === 'supabase' });
    const creds = await provider.credentials(shard, {
      config, workdir, env: env0, isAborted: () => setupSignal.aborted, signal: setupSignal,
    });
    shardSecrets = [creds.password, creds.rootPassword, creds.serviceRoleKey, creds.secretKey, creds.jwtSecret].filter(Boolean);
    const values = placeholders(shard, creds, { runId, total, runDir, shardDir: dir, shardOutputDir }, provider, config);
    const shardEnv = fillEnv(config.env, values);
    const dbContainers = [...(provider.shardDbContainers?.(shard) ?? [])];
    if (needsInternalNetwork(config) && dbContainers.length) {
      dbContainers.push({ host: config.network?.dbAlias || 'db', ports: dbContainers[0].ports });
    }
    const shardContext = {
      dbPorts: provider.allowedDbPorts(shard),
      dbContainers,
    };
    const effectiveEnv = { ...userPassEnvValues(env0, config.safety.passEnv, shardEnv), ...shardEnv };
    const envLiterals = Object.entries(effectiveEnv)
      .filter(([k, v]) => /(?:secret|token|key|pass|pwd|auth|jwt)/i.test(k) && typeof v === 'string' && v.length >= 6)
      .map(([, v]) => v);
    shardSecrets = [...new Set([...shardSecrets, ...envLiterals])];
    const preCommands = {
      migrate: config.migrate ? fill(config.migrate, values) : null,
      seed: config.seed ? fill(config.seed, values) : null,
    };
    const serviceProblems = [];
    for (const [name, svc] of Object.entries(config.services ?? {})) {
      if (svc.env) {
        for (const p of envProblems(fillEnv(svc.env, values), config.safety, shardContext)) {
          serviceProblems.push(`services.${name}.env: ${p}`);
        }
      }
      if (Array.isArray(svc.command) && svc.command.length) {
        const cmd = svc.command.map((a) => fill(a, values)).join(' ');
        serviceProblems.push(...commandProblems({ [`services.${name}.command`]: cmd }, config.safety, shardContext));
      }
    }
    const scanDirs = [...pwSearchDirs, ...(config.paths.runnerDir ? [config.paths.runnerDir] : [])];
    const problems = [
      ...passEnvProblems(config.safety.passEnv, config.env, config.safety),
      ...envProblems(effectiveEnv, config.safety, shardContext),
      ...commandProblems(preCommands, config.safety, shardContext),
      ...serviceProblems,
      ...dotEnvProblems(scanDirs, config.env, config.safety, shardContext, config.root),
    ];
    if (problems.length) throw new Error(`unsafe shard env: ${problems.join('; ')}`);
    const env = {
      ...env0,
      SHARDSTACK_RUN_DIR: runDir,
      SHARDSTACK_SHARD_DIR: dir,
      SHARDSTACK_SHARD_OUTPUT_DIR: shardOutputDir,
      ...shardEnv,
    };

    if (needsInternalNetwork(config) || Object.keys(config.services ?? {}).length) {
      await step('services_starting', 'services', 'services up', () => startShardServices(shard, {
        config, values, fill, fillEnv, env: env0, isAborted: () => setupSignal.aborted, signal: setupSignal, secrets: shardSecrets, preallocatedNetworks,
      }));
    } else {
      tracker?.skip('services');
    }

    if (config.migrate) {
      await step('migrating', 'migrate', 'migrated', async () => {
        const code = await exited(track(startTree(preCommands.migrate, { cwd: config.root, env, logPath: log('migrate') }), 'step', { isSetup: true }));
        checkSetupAbort();
        if (code !== 0) throw new Error(`migrate command failed (exit ${code}), see ${log('migrate')}`);
      });
    } else {
      tracker?.skip('migrate');
    }

    if (config.seed) {
      await step('seeding', 'seed', 'seeded', async () => {
        const code = await exited(track(startTree(preCommands.seed, { cwd: config.root, env, logPath: log('seed') }), 'step', { isSetup: true }));
        checkSetupAbort();
        if (code !== 0) throw new Error(`seed command failed (exit ${code}), see ${log('seed')}`);
      });
    } else {
      tracker?.skip('seed');
    }

    let buildDir = null;
    let commandValues = values;
    if (config.app.build !== null) {
      buildDir = createBuildDir(config.paths.app, runId, shard);
      commandValues = { ...values, buildDir };
      const filledBuild = fill(config.app.build, commandValues);
      const buildProblems = commandProblems({ 'app.build': filledBuild }, config.safety, shardContext);
      if (buildProblems.length) throw new Error(`unsafe build command: ${buildProblems.join('; ')}`);
      await coolDown(config.temperatureGuard.maxC, shard.index, setupSignal);
      await step('building', 'build', 'app built', async () => {
        const child = track(startTree(filledBuild, { cwd: config.paths.app, env: { ...env, [BUILD_DIR_ENV]: buildDir }, logPath: log('build') }), 'step', { isSetup: true });
        const code = await exited(child);
        checkSetupAbort();
        if (code !== 0) throw new Error(`app build failed (exit ${code}), see ${log('build')}`);
      });
    } else {
      tracker?.skip('build');
    }

    if (config.app.start !== null) {
      const filledStart = fill(config.app.start, commandValues);
      const startProblems = commandProblems({ 'app.start': filledStart }, config.safety, shardContext);
      if (startProblems.length) throw new Error(`unsafe start command: ${startProblems.join('; ')}`);
      await checkPortFree(shard.web, '127.0.0.1');
      checkSetupAbort();
      server = track(startApp({ command: filledStart, appDir: config.paths.app, env, buildDir, logPath: log('app') }), 'app', { isSetup: true });
      await step('app_starting', 'app_start', 'app up', () => waitForApp(`${appUrl}${config.app.readyPath}`, {
        child: server,
        timeoutSec: config.app.readyTimeoutSec,
        signal: setupSignal,
      }));
      // App is up; remove from setupChildren so sibling failFastSetup does not abruptly kill an active server outside setup.
      setupChildren.delete(server);
    } else {
      tracker?.skip('app_start');
    }

    inSetup = false;
    if (holdingPermit) {
      setupSemaphore.release();
      holdingPermit = false;
    }

    const outcome = await step('testing', 'test', 'tests done', () => runShardTests(config, {
      shard, total, runId, runDir, shardDir: dir, files, appUrl, env, pwSearchDirs, rootDir, values: commandValues, shardContext,
      track: (child) => track(child, 'runner', { isSetup: false }), log, secrets: shardSecrets,
    }), { isSetup: false });
    result.exitCode = outcome.exitCode;
    result.report = (sanitizeReport && outcome.report)
      ? sanitizeReport(outcome.report, config.runner.type, shardSecrets)
      : outcome.report;
    if (outcome.setupError) result.setupError = redactSecrets(outcome.setupError, shardSecrets);
  } catch (error) {
    if (isAborted() || runSignal.aborted) {
      result.setupError = 'stopped with the run';
    } else if (inSetup && (error.setupCancelled || setupAbort.signal.aborted)) {
      const cause = getFirstSetupCause();
      result.cancelled = true;
      result.cancelledBy = cause?.shard ?? null;
      shardLine(shard.index, dim(`setup cancelled${cause ? ` after shard ${cause.shard} failed` : ''}`));
    } else {
      const safeMessage = redactSecrets(error.message, shardSecrets);
      result.setupError = safeMessage;
      shardLine(shard.index, red(safeMessage.split('\n')[0]));
      writeFileSync(log('error'), `${redactSecrets(error.stack ?? error.message, shardSecrets)}\n`, { mode: 0o600 });
      if (inSetup) onSetupFailure(shard.index, safeMessage);
    }
  } finally {
    if (holdingPermit) {
      setupSemaphore.release();
      holdingPermit = false;
    }
    const state = (isAborted() || runSignal.aborted)
      ? 'aborted'
      : result.cancelled
        ? 'cancelled'
        : result.setupError
          ? 'setup_failed'
          : result.exitCode === 0
            ? 'passed'
            : 'failed';
    const conflict = /EADDRINUSE|already in use|port is already allocated|address in use|held by an unrelated process/i.test(result.setupError ?? '');
    update({ state, ended: Date.now(), conflict });
    if (server) await stopApp(server);
  }
  return result;
}

export function pruneRuns(runsDir) {
  let names = [];
  try { names = readdirSync(runsDir, { withFileTypes: true }).filter((e) => e.isDirectory()).map((e) => e.name); } catch { return; }
  const live = liveRunIds();
  if (!live) return;
  const byAge = names.map((name) => ({ name, at: safeMtime(path.join(runsDir, name)) })).sort((a, b) => b.at - a.at);
  for (const { name } of byAge.slice(KEEP_RUNS)) if (!live.has(name)) rmSync(path.join(runsDir, name), { recursive: true, force: true });
}
const safeMtime = (p) => { try { return statSync(p).mtimeMs; } catch { return 0; } };

const plain = (text) => String(text).replace(/\x1b\[[0-9;]*m/g, '');
const LIST_LIMIT = 10;

function formatDiagnostic(d) {
  if (!d || d.category === 'unknown') return '';
  const prefix = d.possibleInfra ? `possible ${d.category}` : d.category;
  return dim(` [${prefix}${d.signal ? `: ${d.signal}` : ''}]`);
}

function printVerdict(summary, runDir, root) {
  const { counts, failures, warnings } = summary;
  const rel = (p) => path.relative(root, p);
  const aborted = summary.problems.find((p) => p.code === 'RUN_ABORTED');
  const fatal = summary.problems.find((p) => ['PREFLIGHT_FAILED', 'PORT_CONFLICT', 'NETWORK_POOL_EXHAUSTED', 'NETWORK_CREATE_FAILED', 'SCHEDULER_TIMEOUT'].includes(p.code));
  const setupFailed = summary.problems.some((p) => p.code === 'SHARD_SETUP_FAILED');
  const notRun = summary.problems.filter((p) => p.code === 'TEST_NOT_RUN').length;
  const problems = aborted ? [aborted, ...summary.problems.filter((p) => p.code === 'SHARD_SETUP_FAILED' && p.detail !== 'stopped with the run')]
    : (fatal || setupFailed)
      ? [...summary.problems.filter((p) => p.code !== 'TEST_NOT_RUN'), ...(notRun ? [{ code: 'TEST_NOT_RUN', detail: `${notRun} planned tests did not run because ${fatal ? 'the run stopped before shard execution' : 'their shard did not come up'}` }] : [])]
      : summary.problems;
  const list = (items, show) => {
    for (const item of items.slice(0, LIST_LIMIT)) show(item);
    if (items.length > LIST_LIMIT) say(dim(`  … and ${items.length - LIST_LIMIT} more (see summary.json)`));
  };
  say('');
  list(failures, (f) => say(`${MARK.fail} ${f.key} ${dim(`(shard ${f.shard})`)}${formatDiagnostic(f.diagnostic)}${f.error ? `\n    ${plain(f.error).split('\n')[0]}` : ''}`));
  // Cleanup guidance must stay visible even when the issue list is truncated.
  if (summary.cleanupFailed.length) say(yellow(`CLEANUP_INCOMPLETE on shards ${summary.cleanupFailed.join(', ')}. Inspect resources and run "npx shardstack clean" before reuse.`));
  list(problems.filter((p) => p.code !== 'CLEANUP_INCOMPLETE'), (p) => say(`${MARK.fail} ${bold(p.code)}${p.key ? ` ${p.key}` : ''}${p.shard ? dim(` (shard ${p.shard})`) : ''}${p.detail ? `: ${plain(p.detail)}` : ''}`));
  list(warnings.filter((w) => w.code !== 'CLEANUP_INCOMPLETE'), (w) => {
    const prior = w.priorFailures?.[0];
    const priorNote = prior ? dim(` (prior attempt #${prior.attempt}${prior.diagnostic?.signal ? `: ${prior.diagnostic.signal}` : ''})`) : '';
    say(`${MARK.warn} ${w.code} ${w.key ?? ''}${priorNote}${w.detail ? dim(`: ${w.detail}`) : ''}`);
  });
  list(summary.skippedTests, (t) => say(dim(`  ${t.status}: ${t.key}${t.reason ? ': ' + t.reason : ''}`)));
  const line = `${counts.passed} passed, ${counts.failed} failed, ${counts.flaky} flaky, ${counts.skipped} skipped` + (counts.todo ? `, ${counts.todo} todo` : '') +
    `${counts.missing ? `, ${counts.missing} not run` : ''}${counts.unplanned ? `, ${counts.unplanned} unplanned` : ''} in ${seconds(summary.durationMs)}`;
  say('');
  if (summary.exitCode === 0) say(green(`✓ Green: ${line}`));
  else if (aborted) say(red(`✗ Stopped: ${line}`));
  else if (summary.exitCode === 1) say(red(`✗ Tests failed: ${line}`));
  else say(red(`✗ Run not trustworthy: ${line}`));
  say(dim(`Logs: ${rel(runDir)}${summary.htmlReport ? `  Report: ${rel(summary.htmlReport)}` : ''}`));
}

/**
 * Reusable worker-local shard batch executor shared by distributed workers (#11).
 * Reuses the exact `runShard`, `preallocateShardNetworks`, `cleanupStacks`, `removeBuilds`,
 * `restoreNextEnv`, and monotonic phase tracking logic with a single lifecycle map keyed by global
 * `shard.index` so provider `WeakMap` claims stay intact through teardown.
 */
export async function executeShardBatch({
  config,
  provider,
  pwSearchDirs,
  rootDir = null,
  env0,
  runId,
  runDir,
  total,
  layout,
  shardPlans,
  runAbort,
  setupAbort,
  onShardUpdate = () => {},
  onSetupFailure = () => {},
  onShardResult = () => {},
  manageAppLock = false,
  getFirstSetupCause = () => null,
  isAborted = () => false,
  cleanupDeps = {},
  sanitizeReport = null,
}) {
  const appDir = config.paths.app;
  const children = new Set();
  const spawnedTrees = new Set();
  const setupChildren = new Set();
  const stacks = new Map();
  const shardTrackers = new Map();
  const layoutByIndex = new Map(layout.map((sh) => [sh.index, sh]));
  const statusAdapter = {
    update(index, patch) { onShardUpdate(index, patch); },
  };
  const onRunAbort = () => {
    for (const child of children) stopTree(child, { graceMs: 5000 }).catch(() => {});
  };
  const onSetupAbort = () => {
    for (const child of setupChildren) stopTree(child, { graceMs: 5000 }).catch(() => {});
  };
  runAbort.signal.addEventListener('abort', onRunAbort, { once: true });
  setupAbort.signal.addEventListener('abort', onSetupAbort, { once: true });
  if (runAbort.signal.aborted) onRunAbort();
  if (setupAbort.signal.aborted) onSetupAbort();

  let nextEnv = null;
  let preallocatedNetworks = null;
  let rollbackPrealloc = null;
  let cleanupFailed = [];
  let fatalError = null;
  let outcomes = [];

  try {
    nextEnv = config.app.framework === 'next' ? snapshotNextEnv(appDir) : null;
    try {
      const prealloc = await preallocateShardNetworks(layout, {
        config,
        provider,
        env: env0,
        signal: runAbort.signal,
      });
      preallocatedNetworks = prealloc.created;
      rollbackPrealloc = prealloc.rollback;
    } catch (error) {
      if (error?.rollbackErrors?.length) {
        cleanupFailed = layout.map((sh) => sh.index);
      }
      if (!isAborted() && !runAbort.signal.aborted && error.code !== 'RUN_ABORTED') {
        const rbNote = error?.rollbackErrors?.length
          ? `; network rollback failed: ${error.rollbackErrors.join('; ')}`
          : '';
        fatalError = { code: error.code || 'NETWORK_CREATE_FAILED', detail: redactSecrets(`${error.message}${rbNote}`) };
      }
    }

    if (!fatalError && !isAborted() && !runAbort.signal.aborted) {
      for (const s of shardPlans) {
        const sh = layoutByIndex.get(s.index);
        const shardDir = path.join(runDir, `shard-${sh.index}`);
        const workdir = path.join(shardDir, 'stack');
        const tracker = createPhaseTracker(SHARD_PHASES);
        shardTrackers.set(sh.index, tracker);
        stacks.set(sh.index, { shard: sh, workdir, shardDir, tracker });
      }
      rollbackPrealloc = null;

      let localSetupCause = null;
      const handleSetupFailure = (shardIndex, message) => {
        if (!localSetupCause) {
          localSetupCause = { shard: shardIndex, message };
          onSetupFailure(shardIndex, message);
        }
        if (config.failFastSetup) {
          setupAbort.abort(localSetupCause);
          for (const child of setupChildren) stopTree(child, { graceMs: 5000 }).catch(() => {});
        }
      };
      const setupSemaphore = config.shards.setupConcurrency ? createSemaphore(config.shards.setupConcurrency) : null;

      outcomes = await Promise.all(shardPlans.map(async (s) => {
        const res = await runShard({
          status: statusAdapter,
          config,
          provider,
          pwSearchDirs,
          rootDir,
          env0,
          runId,
          runDir,
          total,
          shard: layoutByIndex.get(s.index),
          tracker: shardTrackers.get(s.index),
          files: filesByProject(s),
          children,
          spawnedTrees,
          setupChildren,
          stacks,
          runSignal: runAbort.signal,
          setupAbort,
          getFirstSetupCause: () => getFirstSetupCause() ?? localSetupCause,
          onSetupFailure: handleSetupFailure,
          setupSemaphore,
          preallocatedNetworks,
          isAborted: () => isAborted() || runAbort.signal.aborted,
          sanitizeReport,
        });
        onShardResult(res);
        return res;
      }));
    }
  } finally {
    runAbort.signal.removeEventListener('abort', onRunAbort);
    setupAbort.signal.removeEventListener('abort', onSetupAbort);
    const allTrees = new Set([...children, ...spawnedTrees]);
    const stopResults = await Promise.all([...allTrees].map((c) => stopTree(c, { graceMs: 5000 })));
    const survivingChildren = stopResults.some((ok) => ok === false);
    const stopServicesFn = cleanupDeps.stopServices ?? stopShardServices;
    const discardOwnerFn = cleanupDeps.discardOwnerFile ?? discardTrackedOwnerFile;
    const cleanupTrackedFn = cleanupDeps.cleanupTracked ?? ((shard, shardDir) => {
      const trackFile = shardDir ? path.join(shardDir, 'docker-resources.jsonl') : null;
      const records = trackFile ? readTrackedResources(trackFile) : [];
      const res = cleanupTrackedResources(records, {
        projectId: shard.projectId,
        allowCleanup: Boolean(config.dockerTracking?.allowCleanup),
      });
      if (!res.errors.length) discardOwnerFn(shard.projectId);
      return res.errors;
    });
    if (stacks.size) {
      cleanupFailed = await cleanupStacks([...stacks.values()], {
        stopServices: stopServicesFn,
        cleanupTracked: cleanupTrackedFn,
        remove: (shard, workdir) => provider.remove(shard, { workdir, env: env0, reuseNetwork: Boolean(config.network?.reuse) }),
        update: statusAdapter.update,
      });
    } else if (rollbackPrealloc) {
      const rbErrors = await rollbackPrealloc();
      if (rbErrors.length) cleanupFailed = layout.map((sh) => sh.index);
    }
    if (survivingChildren) {
      cleanupFailed = [...new Set([...cleanupFailed, ...layout.map((sh) => sh.index)])].sort((a, b) => a - b);
    }
    if (config.app.build !== null && manageAppLock) removeBuilds(appDir, runId);
    if (nextEnv) restoreNextEnv(nextEnv);
  }

  return {
    outcomes,
    cleanupFailed,
    fatalError,
    shardPhases: [...shardTrackers.entries()].map(([index, tr]) => ({ index, phases: tr.snapshot() })),
  };
}
