// Pluggable test runner abstraction: defaults to Playwright (100% backwards-compatible) and also
// supports Node's built-in test runner (`node-test`) and generic shell commands (`command`).
import { existsSync, readdirSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { commandProblems, fill } from '../env.mjs';
import { listTests } from '../inventory.mjs';
import { exited, startTree } from '../platform.mjs';
import { ENV, playwrightCli } from '../playwright.mjs';
import { run as runProcess } from '../proc.mjs';

export const RUNNER_TYPES = Object.freeze(['playwright', 'node-test', 'command']);
const SKIP_DIRS = new Set(['node_modules', '.git', '.shardstack', '.shardstack-build', '.next', 'dist', 'coverage']);
const REPORTER_PATH = fileURLToPath(new URL('./node-test-reporter.mjs', import.meta.url));

const quote = (arg) => (/^[\w@%+=:,./-]+$/.test(arg) ? arg : `"${arg.replace(/(["\\$`])/g, '\\$1')}"`);

/** Converts a simple filename glob (e.g. `*.test.*`, `*.spec.mjs`) into a RegExp. */
export function globToRegExp(pattern) {
  const escaped = String(pattern).replace(/[.+^${}()|[\]\\]/g, '\\$&').replace(/\*/g, '.*').replace(/\?/g, '.');
  return new RegExp(`^${escaped}$`);
}

/** Recursively discovers test files matching `pattern` under `dir`, returning sorted POSIX relative paths. */
export function discoverFiles(dir, pattern = '*.test.*') {
  if (!existsSync(dir) || !statSync(dir).isDirectory()) return [];
  const matcher = globToRegExp(pattern);
  const out = [];
  const walk = (current) => {
    for (const entry of readdirSync(current, { withFileTypes: true })) {
      if (entry.isDirectory()) {
        if (SKIP_DIRS.has(entry.name) || entry.name.startsWith('.')) continue;
        walk(path.join(current, entry.name));
      } else if (entry.isFile() && matcher.test(entry.name)) {
        out.push(path.relative(dir, path.join(current, entry.name)).replace(/\\/g, '/'));
      }
    }
  };
  walk(dir);
  return out.sort();
}

/** Normalizes the `runner` config section without changing legacy Playwright defaults. */
export function normalizeRunner(runner) {
  if (!runner || typeof runner !== 'object') return { type: 'playwright' };
  const type = runner.type ?? 'playwright';
  if (type === 'node-test') {
    return {
      type: 'node-test',
      dir: runner.dir ?? 'test',
      pattern: runner.pattern ?? '*.test.*',
      concurrency: runner.concurrency ?? 1,
      args: Array.isArray(runner.args) ? runner.args : [],
    };
  }
  if (type === 'command') {
    return {
      type: 'command',
      command: runner.command ?? '',
      dir: runner.dir ?? null,
      pattern: runner.pattern ?? '*.test.*',
    };
  }
  return { type };
}

/** Validates the `runner` config section. */
export function validateRunner(runner, problems) {
  if (runner === undefined) return;
  if (runner === null || typeof runner !== 'object' || Array.isArray(runner)) {
    problems.push('runner must be an object');
    return;
  }
  const type = runner.type ?? 'playwright';
  if (!RUNNER_TYPES.includes(type)) {
    problems.push(`runner.type "${type}" is not supported (supported: ${RUNNER_TYPES.join(', ')})`);
    return;
  }
  if (type === 'node-test') {
    if (runner.dir !== undefined && (typeof runner.dir !== 'string' || !runner.dir.trim())) {
      problems.push('runner.dir must be a non-empty string');
    }
    if (runner.pattern !== undefined && (typeof runner.pattern !== 'string' || !runner.pattern.trim())) {
      problems.push('runner.pattern must be a non-empty string');
    }
    if (runner.concurrency !== undefined && runner.concurrency !== null && (!Number.isInteger(runner.concurrency) || runner.concurrency < 1 || runner.concurrency > 64)) {
      problems.push('runner.concurrency must be an integer between 1 and 64 (or null)');
    }
    if (runner.args !== undefined && (!Array.isArray(runner.args) || runner.args.some((a) => typeof a !== 'string'))) {
      problems.push('runner.args must be an array of strings');
    }
  } else if (type === 'command') {
    if (typeof runner.command !== 'string' || !runner.command.trim()) {
      problems.push('runner.command must be a non-empty string');
    }
    if (runner.dir !== undefined && runner.dir !== null && (typeof runner.dir !== 'string' || !runner.dir.trim())) {
      problems.push('runner.dir must be a non-empty string or null');
    }
    if (runner.pattern !== undefined && (typeof runner.pattern !== 'string' || !runner.pattern.trim())) {
      problems.push('runner.pattern must be a non-empty string');
    }
  }
}

/** Lists planned test entries for the active runner. */
export async function listSuite(config, { pwSearchDirs, env }) {
  const runner = config.runner;
  if (runner.type === 'playwright') {
    return listTests({
      appDir: config.paths.app,
      shardConfig: config.paths.playwrightShardConfig,
      searchDirs: pwSearchDirs,
      env,
    });
  }
  if (runner.type === 'node-test') {
    const testDir = config.paths.runnerDir;
    const files = discoverFiles(testDir, runner.pattern);
    return {
      tests: files.map((file) => ({
        key: `node-test|${file}|${file}`,
        project: 'node-test',
        file,
        title: file,
        status: 'listed',
        durationMs: 0,
        lastStatus: null,
        skipReason: null,
        error: null,
      })),
      support: [],
      testDirs: { 'node-test': testDir },
    };
  }
  // runner.type === 'command'
  if (config.paths.runnerDir) {
    const testDir = config.paths.runnerDir;
    const files = discoverFiles(testDir, runner.pattern);
    return {
      tests: files.map((file) => ({
        key: `command|${file}|${file}`,
        project: 'command',
        file,
        title: file,
        status: 'listed',
        durationMs: 0,
        lastStatus: null,
        skipReason: null,
        error: null,
      })),
      support: [],
      testDirs: { command: testDir },
    };
  }
  return {
    tests: [{
      key: 'command|suite|suite',
      project: 'command',
      file: 'suite',
      title: 'suite',
      status: 'listed',
      durationMs: 0,
      lastStatus: null,
      skipReason: null,
      error: null,
    }],
    support: [],
    testDirs: {},
  };
}

/** Executes the active runner's tests for one shard and returns `{ exitCode, report, setupError }`. */
export async function runShardTests(config, { shard, total, runId, runDir, shardDir, files, appUrl, env, pwSearchDirs, values, shardContext, track, log }) {
  const runner = config.runner;
  const reportJson = path.join(shardDir, 'report.json');

  if (runner.type === 'playwright') {
    const pwEnv = {
      ...env,
      [ENV.files]: JSON.stringify(files), [ENV.appUrl]: appUrl, [ENV.outputDir]: path.join(shardDir, 'test-results'),
      [ENV.reportJson]: reportJson, [ENV.blobDir]: path.join(runDir, 'blob'), [ENV.runId]: runId,
      [ENV.index]: String(shard.index), [ENV.total]: String(total), PLAYWRIGHT_HTML_OPEN: 'never',
    };
    const cli = playwrightCli(config.paths.app, pwSearchDirs);
    const command = [process.execPath, cli, 'test', '-c', config.paths.playwrightShardConfig].map(quote).join(' ');
    const exitCode = await exited(track(startTree(command, { cwd: config.paths.app, env: pwEnv, logPath: log('playwright') })));
    let report = null;
    let setupError = null;
    if (existsSync(reportJson)) {
      try { report = JSON.parse(readFileSync(reportJson, 'utf8')); }
      catch { setupError = `report.json of shard ${shard.index} is not valid JSON`; }
    }
    return { exitCode, report, setupError };
  }

  if (runner.type === 'node-test') {
    const testDir = config.paths.runnerDir;
    const relFiles = files['node-test'] ?? [];
    const absFiles = relFiles.map((f) => path.join(testDir, f));
    const args = [
      '--test',
      ...(runner.concurrency ? [`--test-concurrency=${runner.concurrency}`] : []),
      '--test-reporter=spec', '--test-reporter-destination=stdout',
      `--test-reporter=${REPORTER_PATH}`, `--test-reporter-destination=${reportJson}`,
      ...(runner.args ?? []),
      ...absFiles,
    ];
    const command = [process.execPath, ...args].map(quote).join(' ');
    const runnerEnv = {
      ...env,
      [ENV.appUrl]: appUrl,
      [ENV.runId]: runId,
      [ENV.index]: String(shard.index),
      [ENV.total]: String(total),
      SHARDSTACK_TEST_DIR: testDir,
      SHARDSTACK_TEST_FILES: JSON.stringify(relFiles),
    };
    const exitCode = await exited(track(startTree(command, { cwd: config.root, env: runnerEnv, logPath: log('node-test') })));
    let report = null;
    let setupError = null;
    if (existsSync(reportJson)) {
      try { report = JSON.parse(readFileSync(reportJson, 'utf8')); }
      catch { setupError = `report.json of shard ${shard.index} is not valid JSON`; }
    }
    return { exitCode, report, setupError };
  }

  // runner.type === 'command'
  const testDir = config.paths.runnerDir;
  const relFiles = files.command ?? ['suite'];
  const quotedFiles = testDir ? relFiles.map((f) => quote(path.join(testDir, f))).join(' ') : '';
  const filledCommand = fill(runner.command, { ...values, files: quotedFiles });
  const problems = commandProblems({ 'runner.command': filledCommand }, config.safety, shardContext);
  if (problems.length) throw new Error(`unsafe runner.command: ${problems.join('; ')}`);
  const t0 = Date.now();
  const logFile = log('command');
  const runnerEnv = {
    ...env,
    [ENV.appUrl]: appUrl,
    [ENV.runId]: runId,
    [ENV.index]: String(shard.index),
    [ENV.total]: String(total),
    SHARDSTACK_FILES: JSON.stringify(relFiles),
  };
  const exitCode = await exited(track(startTree(filledCommand, { cwd: config.root, env: runnerEnv, logPath: logFile })));
  const durationMs = Date.now() - t0;
  const errTail = exitCode !== 0 && existsSync(logFile)
    ? readFileSync(logFile, 'utf8').trim().split('\n').slice(-5).join('\n') || `command exited ${exitCode}`
    : (exitCode !== 0 ? `command exited ${exitCode}` : null);
  const perFileMs = Math.max(1, Math.round(durationMs / Math.max(1, relFiles.length)));
  const report = {
    config: { metadata: { shardstack: { mode: 'run', runId, shard: shard.index } } },
    suites: relFiles.map((file) => ({
      title: file,
      file,
      specs: [{
        title: file,
        file,
        tests: [{
          projectName: 'command',
          status: exitCode === 0 ? 'expected' : 'unexpected',
          annotations: [],
          results: [{
            duration: perFileMs,
            status: exitCode === 0 ? 'passed' : 'failed',
            annotations: [],
            ...(errTail ? { error: { message: errTail } } : {}),
          }],
        }],
      }],
    })),
  };
  writeFileSync(reportJson, `${JSON.stringify(report, null, 2)}\n`, { mode: 0o600 });
  return { exitCode, report, setupError: null };
}

/** Merges Playwright HTML blob reports when using the Playwright runner; returns null for other runners. */
export async function mergeRunnerReports(config, { appDir, pwSearchDirs, runDir, env }) {
  if (config.runner.type !== 'playwright') return null;
  const blobDir = path.join(runDir, 'blob');
  if (!existsSync(blobDir) || !readdirSync(blobDir).length) return null;
  const out = path.join(runDir, 'html-report');
  const r = await runProcess(process.execPath, [playwrightCli(appDir, pwSearchDirs), 'merge-reports', '--reporter', 'html', blobDir], {
    cwd: appDir, env: { ...env, PLAYWRIGHT_HTML_OUTPUT_DIR: out, PLAYWRIGHT_HTML_REPORT: out, PLAYWRIGHT_HTML_OPEN: 'never' }, timeoutMs: 5 * 60000,
  });
  return r.code === 0 && existsSync(path.join(out, 'index.html')) ? path.join(out, 'index.html') : null;
}
