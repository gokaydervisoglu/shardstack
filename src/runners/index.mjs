// Pluggable test runner abstraction: defaults to Playwright (100% backwards-compatible) and also
// supports Node's built-in test runner (`node-test`, invoked directly via argument array without a
// shell) and generic shell commands (`command`).
import { copyFileSync, existsSync, mkdirSync, readdirSync, readFileSync, realpathSync, rmSync, statSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { commandProblems, fill, redactSecrets } from '../env.mjs';
import { TRACK_CLEANUP_ENV, TRACK_FILE_ENV, TRACK_OWNER_FILE_ENV, TRACK_PROJECT_ENV, trackedOwnerFile } from '../docker-tracking.mjs';
import { listTests } from '../inventory.mjs';
import { exited, startProcess, startTree } from '../platform.mjs';
import { ENV, playwrightCli } from '../playwright.mjs';
import { run as runProcess } from '../proc.mjs';

export const RUNNER_TYPES = Object.freeze(['playwright', 'node-test', 'command']);
const SKIP_DIRS = new Set(['node_modules', '.git', '.shardstack', '.shardstack-build', '.next', 'dist', 'coverage']);
const REPORTER_PATH = fileURLToPath(new URL('./node-test-reporter.mjs', import.meta.url));
const RESERVED_NODE_TEST_FLAGS = /^--(?:test-reporter|test-reporter-destination|test-only)(?:=|$)/;

const quote = (arg) => (/^[\w@%+=:,./-]+$/.test(arg) ? arg : `"${arg.replace(/(["\\$`])/g, '\\$1')}"`);

function canonical(p) {
  try { return realpathSync(p); } catch { return path.resolve(p); }
}

function isContainedIn(childPath, parentPath) {
  const rel = path.relative(canonical(parentPath), canonical(childPath));
  return rel === '' || (!rel.startsWith(`..${path.sep}`) && rel !== '..' && !path.isAbsolute(rel));
}

/** Converts a simple filename glob (e.g. `*.test.*`, `*.spec.mjs`) into a RegExp. */
export function globToRegExp(pattern) {
  const escaped = String(pattern).replace(/[.+^${}()|[\]\\]/g, '\\$&').replace(/\*/g, '.*').replace(/\?/g, '.');
  return new RegExp(`^${escaped}$`);
}

/** Recursively discovers test files matching `pattern` under `dir`, enforcing canonical containment. */
export function discoverFiles(dir, pattern = '*.test.*') {
  if (!existsSync(dir) || !statSync(dir).isDirectory()) return [];
  const rootCanonical = canonical(dir);
  const matcher = globToRegExp(pattern);
  const out = [];
  const walk = (current) => {
    for (const entry of readdirSync(current, { withFileTypes: true })) {
      const full = path.join(current, entry.name);
      if (entry.isDirectory()) {
        if (SKIP_DIRS.has(entry.name) || entry.name.startsWith('.')) continue;
        if (!isContainedIn(full, rootCanonical)) continue;
        walk(full);
      } else if (entry.isFile() && matcher.test(entry.name)) {
        if (!isContainedIn(full, rootCanonical)) continue;
        const rel = path.relative(rootCanonical, canonical(full));
        if (!rel || rel === '..' || rel.startsWith(`..${path.sep}`) || path.isAbsolute(rel)) continue;
        out.push(rel.split(path.sep).join('/'));
      }
    }
  };
  walk(rootCanonical);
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
      concurrency: runner.concurrency === undefined ? 1 : runner.concurrency,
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
    if (runner.args !== undefined) {
      if (!Array.isArray(runner.args) || runner.args.some((a) => typeof a !== 'string')) {
        problems.push('runner.args must be an array of strings');
      } else {
        for (const arg of runner.args) {
          if (RESERVED_NODE_TEST_FLAGS.test(arg)) {
            problems.push(`runner.args cannot override harness-controlled flag "${arg}"`);
          }
        }
      }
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
      rootDir: testDir,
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
      rootDir: testDir,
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
    rootDir: null,
    testDirs: {},
  };
}

/** Executes the active runner's tests for one shard and returns `{ exitCode, report, setupError }`. */
export async function runShardTests(config, { shard, total, runId, runDir, shardDir, files, appUrl, env, pwSearchDirs, rootDir = null, values, shardContext, track, log, secrets = [] }) {
  const runner = config.runner;
  const reportJson = path.join(shardDir, 'report.json');
  const projectId = shard.projectId ?? (runId && shard.index ? `ss_${runId}_${shard.index}` : '');
  const trackingEnv = {
    [TRACK_FILE_ENV]: path.join(shardDir, 'docker-resources.jsonl'),
    [TRACK_CLEANUP_ENV]: config.dockerTracking?.allowCleanup ? '1' : '0',
    ...(projectId ? { [TRACK_PROJECT_ENV]: projectId, [TRACK_OWNER_FILE_ENV]: trackedOwnerFile(projectId) } : {}),
  };

  if (runner.type === 'playwright') {
    const blobDir = path.join(shardDir, 'blob');
    mkdirSync(blobDir, { recursive: true, mode: 0o700 });
    const pwEnv = {
      ...env, ...trackingEnv, SHARDSTACK_PROGRESS_FILE: path.join(shardDir, 'progress.json'),
      [ENV.files]: JSON.stringify(files), [ENV.appUrl]: appUrl, [ENV.outputDir]: path.join(shardDir, 'test-results'),
      [ENV.reportJson]: reportJson, [ENV.blobDir]: blobDir, [ENV.runId]: runId,
      [ENV.index]: String(shard.index), [ENV.total]: String(total), PLAYWRIGHT_HTML_OPEN: 'never',
      ...(rootDir ? { [ENV.rootDir]: rootDir } : {}),
    };
    const cli = playwrightCli(config.paths.app, pwSearchDirs);
    const exitCode = await exited(track(startProcess(process.execPath, [cli, 'test', '-c', config.paths.playwrightShardConfig], {
      cwd: config.paths.app, env: pwEnv, logPath: log('playwright'),
    })));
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
    const absFiles = relFiles.map((f) => path.join(testDir, ...f.split('/')));
    const argProblems = commandProblems({ 'runner.args': (runner.args ?? []).join(' ') }, config.safety, shardContext);
    if (argProblems.length) throw new Error(`unsafe runner.args: ${argProblems.join('; ')}`);
    const args = [
      '--test',
      ...(runner.concurrency ? [`--test-concurrency=${runner.concurrency}`] : []),
      '--test-reporter=spec', '--test-reporter-destination=stdout',
      `--test-reporter=${REPORTER_PATH}`, `--test-reporter-destination=${reportJson}`,
      ...(runner.args ?? []),
      ...absFiles,
    ];
    const runnerEnv = {
      ...env,
      ...trackingEnv,
      [ENV.appUrl]: appUrl,
      [ENV.runId]: runId,
      [ENV.index]: String(shard.index),
      [ENV.total]: String(total),
      SHARDSTACK_PROGRESS_FILE: path.join(shardDir, 'progress.json'),
      SHARDSTACK_TEST_DIR: testDir,
      SHARDSTACK_TEST_FILES: JSON.stringify(relFiles),
    };
    delete runnerEnv.NODE_TEST_CONTEXT;
    const exitCode = await exited(track(startProcess(process.execPath, args, {
      cwd: config.root, env: runnerEnv, logPath: log('node-test'),
    })));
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
  const absFiles = testDir ? relFiles.map((f) => path.join(testDir, ...f.split('/'))) : [];
  const manifestFile = path.join(shardDir, 'shard-files.txt');
  writeFileSync(manifestFile, absFiles.length ? `${absFiles.join('\n')}\n` : '', { mode: 0o600 });
  const quotedFiles = absFiles.map(quote).join(' ');
  const filledCommand = fill(runner.command, { ...values, files: quotedFiles });
  const problems = commandProblems({ 'runner.command': filledCommand }, config.safety, shardContext);
  if (problems.length) throw new Error(`unsafe runner.command: ${problems.join('; ')}`);
  const t0 = Date.now();
  const logFile = log('command');
  const runnerEnv = {
    ...env,
    ...trackingEnv,
    [ENV.appUrl]: appUrl,
    [ENV.runId]: runId,
    [ENV.index]: String(shard.index),
    [ENV.total]: String(total),
    SHARDSTACK_FILES: JSON.stringify(relFiles),
    SHARDSTACK_FILES_FILE: manifestFile,
  };
  const exitCode = await exited(track(startTree(filledCommand, { cwd: config.root, env: runnerEnv, logPath: logFile })));
  const durationMs = Date.now() - t0;
  const rawTail = exitCode !== 0 && existsSync(logFile)
    ? readFileSync(logFile, 'utf8').trim().split('\n').slice(-5).join('\n') || `command exited ${exitCode}`
    : (exitCode !== 0 ? `command exited ${exitCode}` : null);
  const errTail = rawTail ? redactSecrets(rawTail, secrets) : null;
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
  const sources = [];
  const legacyBlobDir = path.join(runDir, 'blob');
  if (existsSync(legacyBlobDir)) {
    for (const f of readdirSync(legacyBlobDir)) if (f.endsWith('.zip')) sources.push(path.join(legacyBlobDir, f));
  }
  if (existsSync(runDir)) {
    for (const entry of readdirSync(runDir, { withFileTypes: true })) {
      if (!entry.isDirectory() || !/^shard-\d+$/.test(entry.name)) continue;
      const shardBlob = path.join(runDir, entry.name, 'blob');
      if (!existsSync(shardBlob)) continue;
      for (const f of readdirSync(shardBlob)) if (f.endsWith('.zip')) sources.push(path.join(shardBlob, f));
    }
  }
  if (!sources.length) return null;
  const mergeDir = path.join(runDir, 'blob-merged');
  rmSync(mergeDir, { recursive: true, force: true });
  mkdirSync(mergeDir, { recursive: true, mode: 0o700 });
  const usedNames = new Set();
  for (const src of sources) {
    let base = path.basename(src);
    if (usedNames.has(base)) base = `${path.basename(path.dirname(path.dirname(src)))}-${base}`;
    usedNames.add(base);
    copyFileSync(src, path.join(mergeDir, base));
  }
  const out = path.join(runDir, 'html-report');
  const r = await runProcess(process.execPath, [playwrightCli(appDir, pwSearchDirs), 'merge-reports', '--reporter', 'html', mergeDir], {
    cwd: appDir, env: { ...env, PLAYWRIGHT_HTML_OUTPUT_DIR: out, PLAYWRIGHT_HTML_REPORT: out, PLAYWRIGHT_HTML_OPEN: 'never' }, timeoutMs: 5 * 60000,
  });
  return r.code === 0 && existsSync(path.join(out, 'index.html')) ? path.join(out, 'index.html') : null;
}
