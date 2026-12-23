// `shardstack run`: lists the suite, plans the shards, gives every shard its own database instance,
// app build (when configured) and app server, runs Playwright in all of them at once, checks the
// result and removes everything it started, also when the run fails or is interrupted.
import { existsSync, mkdirSync, readdirSync, rmSync, statSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { createBuildDir, removeBuilds, restoreNextEnv, snapshotNextEnv, startApp, stopApp, waitForApp } from '../build.mjs';
import { checkDocker, checkEnv, checkFiles, checkNode, checkProviderTools, checkResources, failed } from '../checks.mjs';
import { loadConfig } from '../config.mjs';
import { baseEnv, commandProblems, dotEnvProblems, dryPlaceholders, envProblems, fill, fillEnv, passEnvProblems, placeholders, redactSecrets, userPassEnvValues } from '../env.mjs';
import { sourceFingerprint } from '../fingerprint.mjs';
import { BUILD_DIR_ENV } from '../next.mjs';
import { filesByProject, layoutShards, planShards, selectFiles } from '../plan.mjs';
import { checkPortFree, cpuTemperatureC, exited, startTree, stopTree } from '../platform.mjs';
import { findAllStale, getProvider, removeAllStale } from '../providers/index.mjs';
import { evaluate, timingsFrom } from '../report.mjs';
import { listSuite, mergeRunnerReports, runShardTests } from '../runners/index.mjs';
import { needsInternalNetwork, startShardServices, stopShardServices } from '../services.mjs';
import { acquireLock, liveRunIds, newRunId, readSkips, readTimings, registerRun, saveTimings, writeJson } from '../state.mjs';
import { createStatus } from '../monitor-state.mjs';
import { MARK, bold, dim, green, red, say, seconds, shardLine, yellow } from '../ui.mjs';

const KEEP_RUNS = 5;

/**
 * @param {{ root: string, shards?: number, files?: string[], dryRun?: boolean }} options
 * @returns {Promise<number>} exit code: 0 green, 1 test failures, 2 the run itself is not trustworthy
 */
export async function runCommand({ root, shards: requested, files, dryRun = false }) {
  const config = await loadConfig(root);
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

  // 2. The suite and the plan.
  const listing = await listSuite(config, {
    pwSearchDirs,
    env: { ...env0, ...fillEnv(config.env, dryPlaceholders(config, provider)) },
  });
  const support = new Set(listing.support);
  const all = listing.tests.filter((t) => !support.has(t.project));
  const tests = selectFiles(all, files);
  if (!tests.length) { say(red('✗ No tests matched. Check runner.dir / runner.pattern or --files.')); return 2; }
  const groups = new Set(tests.map((t) => `${t.project}\u0000${t.file}`)).size;
  const { count: capacity } = requested ? { count: requested } : await checkResources(config, root);
  const count = Math.max(1, Math.min(requested ?? capacity, groups, config.shards.max));
  const timings = readTimings(config.paths.out);
  const plan = planShards(tests, timings, count);
  const runId = newRunId();
  const layout = layoutShards(count, runId, config.ports, provider, config.services);
  const unit = config.runner.type === 'node-test' ? 'file' : 'test';
  const quantity = n => `${n} ${unit}${n === 1 ? '' : 's'}`;
  const selection = unit === 'file' ? quantity(groups) : `${tests.length} tests in ${groups} spec files`;
  say(`${bold('shardstack')} ${dim(`run ${runId}`)}: ${selection}, ${count} shard${count === 1 ? '' : 's'}` +
    `${requested ? '' : dim(` (machine allows ${capacity})`)}${plan.untimed ? dim(`, ${plan.untimed} without a recorded time`) : ''}`);
  for (const s of plan.shards) {
    const sh = layout[s.index - 1];
    say(dim(`  shard ${s.index}: ${quantity(s.tests.length)}, ~${seconds(s.ms)}, ports app ${sh.web} / ${provider.portSummary(sh)}`));
  }
  if (dryRun) return 0;

  // 3. Run.
  const releaseLock = acquireLock(config.paths.out, runId);
  const runDir = path.join(config.paths.out, 'runs', runId);
  const unregister = registerRun(runId, root, runDir);
  const started = Date.now();
  const status = createStatus(runDir, runId, config, layout, plan.shards);
  let nextEnv = null;
  let sourceStart = null;
  const children = new Set();
  const stacks = new Set();
  let aborted = null;
  const abort = (reason) => {
    if (aborted) return;
    aborted = reason;
    say(red(`\nStopping: ${reason}`));
    for (const child of children) stopTree(child, { graceMs: 5000 });
  };
  const onSignal = (signal) => abort(`received ${signal}`);
  let timeout = null;

  const results = [];
  let cleanupFailed = [];
  try {
    mkdirSync(runDir, { recursive: true, mode: 0o700 });
    writeJson(path.join(runDir, 'plan.json'), { runId, provider: provider.name, count, shards: plan.shards.map((s) => ({ index: s.index, ms: s.ms, groups: s.groups })) });
    status.phase('running');
    nextEnv = config.app.framework === 'next' ? snapshotNextEnv(appDir) : null;
    sourceStart = sourceFingerprint(root);
    process.on('SIGINT', onSignal);
    process.on('SIGTERM', onSignal);
    timeout = setTimeout(() => abort(`the run took longer than timeoutMin (${config.timeoutMin} min)`), config.timeoutMin * 60000);

    // Stacks left by runs that died without cleaning up hold ports and memory.
    const stale = findAllStale(liveRunIds());
    for (const error of stale.errors) say(yellow(redactSecrets(error)));
    if (stale.containers.length || stale.volumes.length || stale.networks.length) {
      const removed = removeAllStale(stale);
      for (const error of removed.errors.slice(stale.errors.length)) say(yellow(redactSecrets(error)));
      say(dim(`Removed leftovers of earlier runs: ${removed.containers} containers, ${removed.volumes} volumes, ${removed.networks} networks.`));
    }

    const outcomes = await Promise.all(plan.shards.map((s) => runShard({
      status, config, provider, pwSearchDirs, env0, runId, runDir, total: count,
      shard: layout[s.index - 1], files: filesByProject(s), children, stacks, isAborted: () => aborted,
    })));
    results.push(...outcomes);
  } finally {
    if (timeout) clearTimeout(timeout);
    status.phase('cleaning');
    say(dim('Cleaning up…'));
    await Promise.all([...children].map((c) => stopTree(c, { graceMs: 5000 })));
    cleanupFailed = await cleanupStacks([...stacks], {
      stopServices: stopShardServices,
      remove: (shard, workdir) => provider.remove(shard, { workdir, env: env0 }),
      update: status.update,
    });
    if (config.app.build !== null) removeBuilds(appDir, runId);
    if (nextEnv) restoreNextEnv(nextEnv);
    process.off('SIGINT', onSignal);
    process.off('SIGTERM', onSignal);
    status.phase(aborted ? 'aborted' : results.length === count ? 'finished' : 'interrupted');
    unregister();
    releaseLock();
  }

  // 4. Verdict.
  const sourceEnd = sourceFingerprint(root);
  const evaluation = {
    cleanupFailed, strictCleanup: config.strictCleanup,
    inventory: listing.tests.map(t => t.key), aborted,
    planned: tests.map((t) => t.key), support: [...support], runId, shards: results,
    skips: config.skips, allowedSkips, sourceStart, sourceEnd,
  };
  const verdict = evaluateAndSaveTimings(evaluation, config.paths.out, all.map(t => t.key));
  const htmlReport = await mergeRunnerReports(config, { appDir, pwSearchDirs, runDir, env: env0 });
  const summary = { runId, cleanupFailed, provider: provider.name, startedAt: new Date(started).toISOString(), durationMs: Date.now() - started, shards: count, ...verdict, htmlReport };
  writeJson(path.join(runDir, 'summary.json'), summary);
  writeJson(path.join(config.paths.out, 'last-run.json'), summary);
  pruneRuns(path.join(config.paths.out, 'runs'));
  printVerdict(summary, runDir, root);
  return verdict.exitCode;
}

export function evaluateAndSaveTimings(evaluation, outDir, existingKeys) {
  const verdict = evaluate(evaluation);
  const measured = timingsFrom(evaluation, verdict);
  if (measured) saveTimings(outDir, measured, existingKeys);
  return verdict;
}

// Both cleanup steps must run even when one throws. Never copy provider output
// into the verdict, which may be consumed by CI without optional status.json.
export async function cleanupStacks(stacks, { stopServices, remove, update }) {
  const results = await Promise.all(stacks.map(async ({ shard, workdir }) => {
    let failed = false;
    try { failed = stopServices(shard).length > 0; } catch { failed = true; }
    try { await remove(shard, workdir); } catch { failed = true; }
    update(shard.index, { cleanup: failed ? 'incomplete' : 'done' });
    return failed ? shard.index : null;
  }));
  return results.filter(index => index !== null);
}

/** Waits while the CPU is at or above the configured limit (at most ten minutes). */
async function coolDown(maxC, index, isAborted) {
  if (!maxC) return;
  const deadline = Date.now() + 10 * 60000;
  let told = false;
  while (Date.now() < deadline && !isAborted()) {
    const temp = cpuTemperatureC();
    if (temp === null || temp < maxC) return;
    if (!told) { shardLine(index, yellow(`CPU at ${temp} °C, waiting to cool below ${maxC} °C`)); told = true; }
    await new Promise((r) => setTimeout(r, 10000));
  }
}

async function runShard({ status, config, provider, pwSearchDirs, env0, runId, runDir, total, shard, files, children, stacks, isAborted }) {
  const dir = path.join(runDir, `shard-${shard.index}`);
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  const log = (name) => path.join(dir, `${name}.log`);
  const appUrl = `http://127.0.0.1:${shard.web}`;
  const result = { index: shard.index, report: null, exitCode: null, setupError: null };
  const update = (patch) => status.update(shard.index, patch);
  const step = async (state, name, fn) => {
    if (isAborted()) throw new Error('run stopped');
    const t0 = Date.now();
    update({ state, stepStarted: t0 });
    const value = await fn();
    shardLine(shard.index, `${name} ${dim(seconds(Date.now() - t0))}`);
    return value;
  };
  const pids = {};
  const track = (child, role = 'step') => {
    children.add(child);
    pids[role] = child.pid;
    update({ pids });
    child.once('close', () => {
      children.delete(child);
      if (pids[role] === child.pid) {
        delete pids[role];
        update({ pids });
      }
    });
    return child;
  };
  let server = null;
  let shardSecrets = [];
  try {
    const workdir = path.join(dir, 'stack');
    provider.prepare(shard, { config, workdir, appUrl });
    stacks.add({ shard, workdir });
    await step('db_starting', 'database up', () => provider.start(shard, { config, workdir, env: env0, isAborted }));
    const creds = await provider.credentials(shard, { config, workdir, env: env0 });
    shardSecrets = [creds.password, creds.rootPassword, creds.serviceRoleKey, creds.secretKey, creds.jwtSecret].filter(Boolean);
    const values = placeholders(shard, creds, { runId, total }, provider, config);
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
    const problems = [
      ...passEnvProblems(config.safety.passEnv, config.env, config.safety),
      ...envProblems(effectiveEnv, config.safety, shardContext),
      ...commandProblems(preCommands, config.safety, shardContext),
      ...serviceProblems,
      ...dotEnvProblems(pwSearchDirs, config.env, config.safety, shardContext, config.root),
    ];
    if (problems.length) throw new Error(`unsafe shard env: ${problems.join('; ')}`);
    const env = { ...env0, ...shardEnv };

    if (needsInternalNetwork(config) || Object.keys(config.services ?? {}).length) {
      await step('services_starting', 'services up', () => startShardServices(shard, {
        config, values, fill, fillEnv, env: env0, isAborted, secrets: shardSecrets,
      }));
    }

    if (config.migrate) {
      await step('migrating', 'migrated', async () => {
        const code = await exited(track(startTree(preCommands.migrate, { cwd: config.root, env, logPath: log('migrate') })));
        if (code !== 0) throw new Error(`migrate command failed (exit ${code}), see ${log('migrate')}`);
      });
    }
    if (config.seed) {
      await step('seeding', 'seeded', async () => {
        const code = await exited(track(startTree(preCommands.seed, { cwd: config.root, env, logPath: log('seed') })));
        if (code !== 0) throw new Error(`seed command failed (exit ${code}), see ${log('seed')}`);
      });
    }

    let buildDir = null;
    let commandValues = values;
    if (config.app.build !== null) {
      buildDir = createBuildDir(config.paths.app, runId, shard);
      commandValues = { ...values, buildDir };
      const filledBuild = fill(config.app.build, commandValues);
      const buildProblems = commandProblems({ 'app.build': filledBuild }, config.safety, shardContext);
      if (buildProblems.length) throw new Error(`unsafe build command: ${buildProblems.join('; ')}`);
      await coolDown(config.temperatureGuard.maxC, shard.index, isAborted);
      await step('building', 'app built', async () => {
        const child = track(startTree(filledBuild, { cwd: config.paths.app, env: { ...env, [BUILD_DIR_ENV]: buildDir }, logPath: log('build') }));
        const code = await exited(child);
        if (code !== 0) throw new Error(`app build failed (exit ${code}), see ${log('build')}`);
      });
    }

    if (config.app.start !== null) {
      const filledStart = fill(config.app.start, commandValues);
      const startProblems = commandProblems({ 'app.start': filledStart }, config.safety, shardContext);
      if (startProblems.length) throw new Error(`unsafe start command: ${startProblems.join('; ')}`);
      await checkPortFree(shard.web, '127.0.0.1');
      server = track(startApp({ command: filledStart, appDir: config.paths.app, env, buildDir, logPath: log('app') }), 'app');
      await step('app_starting', 'app up', () => waitForApp(`${appUrl}${config.app.readyPath}`, { child: server, timeoutSec: config.app.readyTimeoutSec }));
    }
    const outcome = await step('testing', 'tests done', () => runShardTests(config, {
      shard, total, runId, runDir, shardDir: dir, files, appUrl, env, pwSearchDirs, values: commandValues, shardContext, track: (child) => track(child, 'runner'), log, secrets: shardSecrets,
    }));
    result.exitCode = outcome.exitCode;
    result.report = outcome.report;
    if (outcome.setupError) result.setupError = outcome.setupError;
  } catch (error) {
    if (isAborted()) {
      result.setupError = 'stopped with the run';
    } else {
      const safeMessage = redactSecrets(error.message, shardSecrets);
      result.setupError = safeMessage;
      shardLine(shard.index, red(safeMessage.split('\n')[0]));
      writeFileSync(log('error'), `${redactSecrets(error.stack ?? error.message, shardSecrets)}\n`, { mode: 0o600 });
    }
  } finally {
    const state = isAborted() ? 'aborted' : result.setupError ? 'setup_failed' : result.exitCode === 0 ? 'passed' : 'failed';
    const conflict = /EADDRINUSE|already in use|port is already allocated|address in use/i.test(result.setupError ?? '');
    update({ state, ended: Date.now(), conflict });
    if (server) await stopApp(server);
  }
  return result;
}

function pruneRuns(runsDir) {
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

function printVerdict(summary, runDir, root) {
  const { counts, failures, warnings } = summary;
  const rel = (p) => path.relative(root, p);
  const aborted = summary.problems.find((p) => p.code === 'RUN_ABORTED');
  // After a stop, every unfinished test is "not run"; the stop is the one thing to report.
  // After a shard fails to come up, its tests are "not run"; the failure is the thing to report.
  const setupFailed = summary.problems.some((p) => p.code === 'SHARD_SETUP_FAILED');
  const notRun = summary.problems.filter((p) => p.code === 'TEST_NOT_RUN').length;
  const problems = aborted ? [aborted, ...summary.problems.filter((p) => p.code === 'SHARD_SETUP_FAILED' && p.detail !== 'stopped with the run')]
    : setupFailed ? [...summary.problems.filter((p) => p.code !== 'TEST_NOT_RUN'), ...(notRun ? [{ code: 'TEST_NOT_RUN', detail: `${notRun} planned tests did not run because their shard did not come up` }] : [])]
    : summary.problems;
  const list = (items, show) => {
    for (const item of items.slice(0, LIST_LIMIT)) show(item);
    if (items.length > LIST_LIMIT) say(dim(`  … and ${items.length - LIST_LIMIT} more (see summary.json)`));
  };
  say('');
  list(failures, (f) => say(`${MARK.fail} ${f.key} ${dim(`(shard ${f.shard})`)}${f.error ? `\n    ${plain(f.error).split('\n')[0]}` : ''}`));
  // Cleanup guidance must stay visible even when the issue list is truncated.
  if (summary.cleanupFailed.length) say(yellow(`CLEANUP_INCOMPLETE on shards ${summary.cleanupFailed.join(', ')}. Inspect resources and run "npx shardstack clean" before reuse.`));
  list(problems.filter(p => p.code !== 'CLEANUP_INCOMPLETE'), (p) => say(`${MARK.fail} ${bold(p.code)}${p.key ? ` ${p.key}` : ''}${p.shard ? dim(` (shard ${p.shard})`) : ''}${p.detail ? `: ${plain(p.detail)}` : ''}`));
  list(warnings.filter(w => w.code !== 'CLEANUP_INCOMPLETE'), (w) => say(`${MARK.warn} ${w.code} ${w.key ?? ''}${w.detail ? dim(`: ${w.detail}`) : ''}`));
  list(summary.skippedTests, t => say(dim(`  ${t.status}: ${t.key}${t.reason ? ': ' + t.reason : ''}`)));
  const line = `${counts.passed} passed, ${counts.failed} failed, ${counts.flaky} flaky, ${counts.skipped} skipped` + (counts.todo ? `, ${counts.todo} todo` : '') +
    `${counts.missing ? `, ${counts.missing} not run` : ''}${counts.unplanned ? `, ${counts.unplanned} unplanned` : ''} in ${seconds(summary.durationMs)}`;
  say('');
  if (summary.exitCode === 0) say(green(`✓ Green: ${line}`));
  else if (aborted) say(red(`✗ Stopped: ${line}`));
  else if (summary.exitCode === 1) say(red(`✗ Tests failed: ${line}`));
  else say(red(`✗ Run not trustworthy: ${line}`));
  say(dim(`Logs: ${rel(runDir)}${summary.htmlReport ? `  Report: ${rel(summary.htmlReport)}` : ''}`));
}
