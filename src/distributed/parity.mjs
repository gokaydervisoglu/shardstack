// Source parity, lockfile parity, effective config hash, and host identity verification (#11).
// Ensures every participating Linux worker runs the exact same clean Git commit, dependency locks,
// ShardStack version, runner version, provider, and path-independent execution config.
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync, lstatSync, readFileSync, realpathSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { resolvePlaywrightPackage } from '../playwright.mjs';
import { run } from '../proc.mjs';

const LOCKFILES = ['package-lock.json', 'npm-shrinkwrap.json', 'pnpm-lock.yaml', 'yarn.lock', 'bun.lock', 'bun.lockb'];
const PACKAGE_VERSION = JSON.parse(readFileSync(new URL('../../package.json', import.meta.url), 'utf8')).version;

function normalizeRelPosix(filePath) {
  return String(filePath ?? '').replace(/\\/g, '/').replace(/^\.\//, '').replace(/\/+$/, '');
}

/**
 * Parses `git status --porcelain=v1 -z --untracked-files=all` into `{ code, path }` entries,
 * accurately handling rename/copy records (`R`/`C`) that emit two NUL-separated path entries.
 */
export function parsePorcelainEntries(statusText) {
  const tokens = String(statusText ?? '').split('\0');
  const entries = [];
  for (let i = 0; i < tokens.length; i++) {
    const entry = tokens[i];
    if (!entry) continue;
    const code = entry.slice(0, 2);
    const firstPath = entry.slice(3);
    if (firstPath) entries.push({ code, path: normalizeRelPosix(firstPath) });
    if ((code.includes('R') || code.includes('C')) && i + 1 < tokens.length) {
      const origPath = tokens[++i];
      if (origPath) entries.push({ code, path: normalizeRelPosix(origPath) });
    }
  }
  return entries;
}

/**
 * Parses `git status --porcelain=v1 -z --untracked-files=all` accurately, handling rename/copy
 * records (`R`/`C`) that emit two NUL-separated path entries instead of one.
 */
export function parsePorcelainZ(statusText) {
  return parsePorcelainEntries(statusText).map((e) => e.path);
}

function isUnderDir(relPath, dirRel) {
  const norm = normalizeRelPosix(relPath);
  const d = normalizeRelPosix(dirRel);
  if (!d || d === '.') return false;
  return norm === d || norm.startsWith(`${d}/`);
}

function relFromBase(base, target) {
  if (!target) return null;
  const rel = normalizeRelPosix(path.relative(path.resolve(base), path.resolve(base, target)));
  return rel || '.';
}

function canonicalDir(p) {
  try { return realpathSync(p); } catch { return path.resolve(p); }
}

/**
 * Captures the repository's Git HEAD and cleanliness (respecting configured `outDir` relative to
 * the Git worktree root). Only UNTRACKED entries (`??`) under the workspace's `outDir`,
 * `.shardstack`, or `.shardstack-build` are excluded; tracked modifications are ALWAYS dirty.
 * Never returns `null` silently on failure: reports `{ isGit: false, clean: false, error }`.
 */
export function captureGitState(root, { outDir = '.shardstack' } = {}) {
  const git = (args) => execFileSync('git', args, {
    cwd: root,
    encoding: 'utf8',
    maxBuffer: 64 * 2 ** 20,
    stdio: ['ignore', 'pipe', 'pipe'],
  });

  const rootReal = canonicalDir(root);
  let gitRoot = rootReal;
  try {
    const top = git(['rev-parse', '--show-toplevel']).trim();
    if (top) gitRoot = canonicalDir(top);
  } catch (error) {
    return { isGit: false, head: null, clean: false, dirtyFiles: [], hash: null, error: `git root unavailable: ${error.message.split('\n')[0]}` };
  }

  const excludedUntrackedDirs = [];
  for (const candidate of [outDir, '.shardstack', '.shardstack-build']) {
    try {
      const abs = path.resolve(rootReal, candidate);
      const rel = path.relative(gitRoot, abs);
      if (rel && !rel.startsWith('..') && !path.isAbsolute(rel)) {
        excludedUntrackedDirs.push(normalizeRelPosix(rel));
      }
    } catch { /* ignore */ }
  }

  let head = null;
  try {
    head = git(['rev-parse', '--verify', 'HEAD']).trim() || null;
  } catch (error) {
    return { isGit: false, head: null, clean: false, dirtyFiles: [], hash: null, error: `git HEAD unavailable: ${error.message.split('\n')[0]}` };
  }
  let statusRaw = '';
  try {
    statusRaw = git(['status', '--porcelain=v1', '-z', '--untracked-files=all']);
  } catch (error) {
    return { isGit: true, head, clean: false, dirtyFiles: [], hash: null, error: `git status failed: ${error.message.split('\n')[0]}` };
  }
  const entries = parsePorcelainEntries(statusRaw);
  const dirtyList = [];
  for (const entry of entries) {
    const isExcluded = entry.code === '??' && excludedUntrackedDirs.some((dir) => isUnderDir(entry.path, dir));
    if (!isExcluded) dirtyList.push(entry.path);
  }
  const dirtyFiles = [...new Set(dirtyList)].sort();
  const hash = createHash('sha256');
  hash.update(`head:${head}\n`);
  for (const file of dirtyFiles) {
    hash.update(`file:${file}\n`);
    const abs = path.join(gitRoot, file);
    try {
      const st = lstatSync(abs);
      if (st.isSymbolicLink()) hash.update('<symlink>');
      else if (st.isFile()) hash.update(readFileSync(abs));
      else hash.update('<other>');
    } catch {
      hash.update('<gone>');
    }
  }
  const workspaceRel = normalizeRelPosix(path.relative(gitRoot, rootReal)) || '.';
  return {
    isGit: true,
    head,
    workspaceRel,
    clean: dirtyFiles.length === 0,
    dirtyFiles,
    hash: hash.digest('hex'),
    error: null,
  };
}

function hashLockfiles(root, appDir) {
  const dirs = [...new Set([path.resolve(root), path.resolve(appDir)])].sort();
  const hash = createHash('sha256');
  let found = 0;
  for (const dir of dirs) {
    const label = dir === path.resolve(root) ? 'root' : normalizeRelPosix(path.relative(root, dir)) || 'app';
    for (const name of LOCKFILES) {
      const full = path.join(dir, name);
      if (!existsSync(full)) continue;
      try {
        const st = lstatSync(full);
        if (!st.isFile()) continue;
        hash.update(`${label}/${name}\0`);
        hash.update(readFileSync(full));
        hash.update('\0');
        found++;
      } catch { /* ignore unreadable */ }
    }
  }
  return found ? hash.digest('hex') : null;
}

function canonicalJson(value) {
  if (value === null || value === undefined || typeof value !== 'object') return JSON.stringify(value ?? null);
  if (Array.isArray(value)) return `[${value.map(canonicalJson).join(',')}]`;
  const keys = Object.keys(value).sort();
  return `{${keys.map((k) => `${JSON.stringify(k)}:${canonicalJson(value[k])}`).join(',')}}`;
}

/** Computes a path-independent hash of execution-relevant config across machines (no local secrets). */
export function computeEffectiveConfigHash(config, provider) {
  const root = config.root ?? process.cwd();
  const sortStrings = (arr) => (Array.isArray(arr) ? [...arr].map(String).sort() : []);
  const sortRecord = (rec) => {
    if (!rec || typeof rec !== 'object') return {};
    return Object.fromEntries(Object.keys(rec).sort().map((k) => [k, rec[k]]));
  };
  const normalizeVolume = (spec) => {
    if (typeof spec !== 'string') return String(spec ?? '');
    const parts = spec.split(':');
    if (parts.length < 2) return spec;
    const hostPart = parts[0];
    if (path.isAbsolute(hostPart)) {
      return [relFromBase(root, hostPart), ...parts.slice(1)].join(':');
    }
    return spec;
  };
  const serviceSummary = {};
  for (const name of Object.keys(config.services ?? {}).sort()) {
    const svc = config.services[name];
    serviceSummary[name] = {
      image: svc.image ?? null,
      port: svc.port ?? null,
      network: svc.network ?? null,
      aliases: sortStrings(svc.aliases),
      command: svc.command ?? null,
      readOnly: Boolean(svc.readOnly),
      capAdd: sortStrings(svc.capAdd),
      tmpfs: sortStrings(svc.tmpfs),
      ready: svc.ready ?? null,
      volumes: Array.isArray(svc.volumes) ? svc.volumes.map(normalizeVolume).sort() : [],
      env: sortRecord(svc.env),
    };
  }
  const dbCfg = config.database ?? {};
  const runnerNorm = config.runner && typeof config.runner === 'object'
    ? {
      ...config.runner,
      ...(config.paths?.runnerDir ? { dir: relFromBase(root, config.paths.runnerDir) } : {}),
    }
    : config.runner;
  const relevant = {
    provider: provider?.name ?? dbCfg.provider ?? null,
    database: {
      provider: dbCfg.provider ?? null,
      image: dbCfg.image ?? null,
      database: dbCfg.database ?? null,
      user: dbCfg.user ?? null,
      tmpfs: dbCfg.tmpfs ?? null,
      initDir: dbCfg.initDir ? relFromBase(root, dbCfg.initDir) : null,
      charset: dbCfg.charset ?? null,
      collation: dbCfg.collation ?? null,
      timezone: dbCfg.timezone ?? null,
      args: Array.isArray(dbCfg.args) ? dbCfg.args : [],
      exclude: sortStrings(dbCfg.exclude),
      isolateNetwork: Boolean(dbCfg.isolateNetwork),
      readyTimeoutSec: dbCfg.readyTimeoutSec ?? null,
      dir: dbCfg.dir ? relFromBase(root, dbCfg.dir) : null,
      auth: dbCfg.auth
        ? {
          redirectMode: dbCfg.auth.redirectMode ?? 'preserve',
          adaptEmailTemplates: dbCfg.auth.adaptEmailTemplates !== false,
          originMap: sortRecord(dbCfg.auth.originMap),
        }
        : null,
    },
    network: {
      internal: Boolean(config.network?.internal),
      dbAlias: config.network?.dbAlias ?? 'db',
      reuse: Boolean(config.network?.reuse),
      subnetPool: config.network?.subnetPool ?? null,
    },
    app: {
      dir: config.paths?.app ? relFromBase(root, config.paths.app) : (config.app?.dir ?? '.'),
      framework: config.app?.framework ?? null,
      build: config.app?.build ?? null,
      start: config.app?.start ?? null,
      readyPath: config.app?.readyPath ?? '/',
      readyTimeoutSec: config.app?.readyTimeoutSec ?? null,
    },
    playwright: {
      config: config.paths?.playwrightConfig ? relFromBase(root, config.paths.playwrightConfig) : null,
      shardConfig: config.paths?.playwrightShardConfig ? relFromBase(root, config.paths.playwrightShardConfig) : null,
    },
    runner: runnerNorm,
    env: sortRecord(config.env),
    preflight: config.preflight ?? null,
    migrate: config.migrate ?? null,
    seed: config.seed ?? null,
    skips: config.skips ?? 'reason',
    failFastSetup: config.failFastSetup !== false,
    dockerTracking: { allowCleanup: Boolean(config.dockerTracking?.allowCleanup) },
    safety: {
      allowHosts: sortStrings(config.safety?.allowHosts),
      passEnv: sortStrings(config.safety?.passEnv),
      forbidEnv: sortStrings(config.safety?.forbidEnv),
    },
    services: serviceSummary,
  };
  return createHash('sha256').update(canonicalJson(relevant)).digest('hex');
}

function readRunnerVersion(config, pwSearchDirs) {
  if (config.runner?.type === 'playwright') {
    try {
      const pkgFile = resolvePlaywrightPackage(pwSearchDirs);
      return JSON.parse(readFileSync(pkgFile, 'utf8')).version ?? null;
    } catch {
      return null;
    }
  }
  if (config.runner?.type === 'node-test') {
    return process.version;
  }
  return null;
}

/** Collects host identity using Docker Engine ID (falling back to hostname + endpoint). */
export async function probeHostIdentity(env = process.env, runCmd = run) {
  const hostname = os.hostname();
  const info = await runCmd('docker', ['info', '--format', '{{.ID}}'], { env, timeoutMs: 5000 });
  const rawId = info.code === 0 ? info.out.trim().split('\n')[0] : '';
  const dockerEngineId = rawId && rawId !== '<no value>' ? rawId : null;
  return { hostname, dockerEngineId };
}

/** Captures the complete parity snapshot sent in `HELLO_ACK`. */
export async function captureWorkerParity({ root, config, provider, pwSearchDirs, env = process.env, runCmd = run }) {
  const git = captureGitState(root, { outDir: config.outDir ?? '.shardstack' });
  const hostIdentity = await probeHostIdentity(env, runCmd);
  return {
    platform: process.platform,
    arch: process.arch,
    nodeVersion: process.version,
    shardstackVersion: PACKAGE_VERSION,
    git,
    lockfileHash: hashLockfiles(root, config.paths.app),
    runnerType: config.runner.type,
    runnerVersion: readRunnerVersion(config, pwSearchDirs),
    providerName: provider.name,
    effectiveConfigHash: computeEffectiveConfigHash(config, provider),
    hostIdentity,
  };
}

/**
 * Verifies strict MVP parity between coordinator and one worker (Linux ↔ Linux, clean matching
 * Git commit, matching lockfile/ShardStack/runner/provider/config hashes, supported runner).
 */
export function verifyParityMatch(coord, worker, workerId) {
  const problems = [];
  if (coord.platform !== 'linux') {
    problems.push(`coordinator must run on Linux for distributed MVP (got ${coord.platform})`);
  }
  if (worker.platform !== 'linux') {
    problems.push(`worker "${workerId}" must run on Linux for distributed MVP (got ${worker.platform})`);
  }
  if (coord.runnerType === 'command' || worker.runnerType === 'command') {
    problems.push('runner.type "command" is not supported in distributed mode (cannot verify per-file execution)');
  }
  if (!coord.git?.isGit || !coord.git?.head) {
    problems.push(coord.git?.error || 'coordinator repository must be a valid Git checkout');
  } else if (!coord.git.clean) {
    problems.push(`coordinator checkout is dirty (${coord.git.dirtyFiles.slice(0, 5).join(', ')}); commit or clean before distributed run`);
  }
  if (!worker.git?.isGit || !worker.git?.head) {
    problems.push(`worker "${workerId}": ${worker.git?.error || 'workspace must be a valid Git checkout'}`);
  } else if (!worker.git.clean) {
    problems.push(`worker "${workerId}" checkout is dirty (${worker.git.dirtyFiles.slice(0, 5).join(', ')})`);
  }
  if (coord.git?.head && worker.git?.head && coord.git.head !== worker.git.head) {
    problems.push(`worker "${workerId}" HEAD mismatch (coordinator ${coord.git.head.slice(0, 12)}, worker ${worker.git.head.slice(0, 12)})`);
  }
  const coordWs = typeof coord.git?.workspaceRel === 'string' ? coord.git.workspaceRel : '';
  const workerWs = typeof worker.git?.workspaceRel === 'string' ? worker.git.workspaceRel : '';
  if (!coordWs.trim() || !workerWs.trim() || coordWs !== workerWs) {
    problems.push(`worker "${workerId}" workspace subproject mismatch (coordinator "${coordWs || '(missing)'}", worker "${workerWs || '(missing)'}")`);
  }
  if (coord.lockfileHash !== worker.lockfileHash) {
    problems.push(`worker "${workerId}" dependency lockfile hash mismatch`);
  }
  if (coord.shardstackVersion !== worker.shardstackVersion) {
    problems.push(`worker "${workerId}" shardstack version mismatch (coordinator ${coord.shardstackVersion}, worker ${worker.shardstackVersion})`);
  }
  if (coord.providerName !== worker.providerName) {
    problems.push(`worker "${workerId}" database provider mismatch (coordinator ${coord.providerName}, worker ${worker.providerName})`);
  }
  if (coord.runnerType !== worker.runnerType) {
    problems.push(`worker "${workerId}" runner type mismatch (coordinator ${coord.runnerType}, worker ${worker.runnerType})`);
  } else if (coord.runnerType === 'playwright' && coord.runnerVersion !== worker.runnerVersion) {
    problems.push(`worker "${workerId}" @playwright/test version mismatch (coordinator ${coord.runnerVersion}, worker ${worker.runnerVersion})`);
  } else if (coord.runnerType === 'node-test') {
    if (coord.runnerVersion !== worker.runnerVersion) {
      problems.push(`worker "${workerId}" Node.js version mismatch for node-test (coordinator ${coord.runnerVersion}, worker ${worker.runnerVersion})`);
    }
  }
  if (coord.effectiveConfigHash !== worker.effectiveConfigHash) {
    problems.push(`worker "${workerId}" effective shardstack configuration differs from coordinator`);
  }
  return { ok: problems.length === 0, problems };
}
