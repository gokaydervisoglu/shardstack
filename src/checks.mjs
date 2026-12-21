// Checks made before a run and by `shardstack doctor`. Each returns { name, level, detail, fix? } with
// level 'pass', 'warn' or 'fail'; a run refuses to start while any check fails.
import { existsSync, readFileSync, statSync } from 'node:fs';
import path from 'node:path';
import { commandProblems, dotEnvProblems, dryPlaceholders, envProblems, fill, fillEnv, passEnvProblems, userPassEnvValues } from './env.mjs';
import { autoShardCount, layoutShards } from './plan.mjs';
import { availableMemoryGiB, cpuTemperatureC, cpuThreads, freeDiskGiB, freeWatchInstances, platform } from './platform.mjs';
import { resolvePlaywrightPackage } from './playwright.mjs';
import { run } from './proc.mjs';
import { getProvider } from './providers/index.mjs';
import { MIN_SUPABASE_CLI, supabaseProvider } from './providers/supabase.mjs';
import { needsInternalNetwork } from './services.mjs';

export const MIN_NODE = '22.18.0';
export { MIN_SUPABASE_CLI };

/** Compares dotted versions; returns <0, 0 or >0. */
export function compareVersions(a, b) {
  const pa = String(a).replace(/^v/, '').split(/[.-]/).map((n) => parseInt(n, 10) || 0);
  const pb = String(b).replace(/^v/, '').split(/[.-]/).map((n) => parseInt(n, 10) || 0);
  for (let i = 0; i < 3; i++) if ((pa[i] ?? 0) !== (pb[i] ?? 0)) return (pa[i] ?? 0) - (pb[i] ?? 0);
  return 0;
}

const pass = (name, detail) => ({ name, level: 'pass', detail });
const warn = (name, detail, fix) => ({ name, level: 'warn', detail, fix });
const fail = (name, detail, fix) => ({ name, level: 'fail', detail, fix });

export function checkNode(version = process.versions.node) {
  return compareVersions(version, MIN_NODE) >= 0 ? pass('Node.js', version) : fail('Node.js', `${version} is older than ${MIN_NODE}`, `install Node.js ${MIN_NODE} or newer`);
}

export function checkPlatform(p = platform) {
  if (p === 'linux' || p === 'darwin') return pass('Platform', p === 'darwin' ? 'macOS' : 'Linux');
  if (p === 'win32') return warn('Platform', 'native Windows is not tested yet', 'run shardstack inside WSL2 for now');
  return warn('Platform', `${p} is not tested`);
}

/** True when a Docker daemon endpoint string refers to this machine (unix socket, npipe or loopback TCP). */
export function isLocalDockerEndpoint(endpoint) {
  const value = String(endpoint ?? '').trim();
  if (!value) return true;
  if (/^(unix|npipe):\/\//i.test(value)) return true;
  if (/^tcp:\/\//i.test(value)) {
    try {
      const host = new URL(value).hostname.toLowerCase().replace(/^\[|\]$/g, '');
      return host === '127.0.0.1' || host === 'localhost' || host === '::1';
    } catch { return false; }
  }
  // ssh://, http://, https:// or unknown remote schemes are rejected.
  return false;
}

export async function checkDocker(env) {
  const explicitHost = env?.DOCKER_HOST?.trim();
  if (explicitHost && !isLocalDockerEndpoint(explicitHost)) {
    return fail('Docker', `DOCKER_HOST points to non-local endpoint (${explicitHost})`, 'unset DOCKER_HOST or switch to a local Docker engine');
  }
  if (!explicitHost) {
    const ctx = await run('docker', ['context', 'inspect', '--format', '{{.Endpoints.docker.Host}}'], { env, timeoutMs: 10000 });
    const endpoint = ctx.code === 0 ? ctx.out.trim().split('\n')[0] : '';
    if (endpoint && !isLocalDockerEndpoint(endpoint)) {
      return fail('Docker', `active Docker context points to non-local endpoint (${endpoint})`, 'run "docker context use default" to target a local Docker engine');
    }
  }
  const r = await run('docker', ['info', '--format', '{{.ServerVersion}}'], { env, timeoutMs: 20000 });
  if (r.code === 0) return pass('Docker', `engine ${r.out.trim()}`);
  if (r.code === -1) return fail('Docker', 'docker command not found', 'install Docker (Docker Desktop, OrbStack or Docker Engine)');
  return fail('Docker', 'the Docker engine does not answer', 'start Docker and try again');
}

export async function checkSupabaseCli(env, cwd) {
  return (await supabaseProvider.checkTools(env, cwd))[0];
}

export async function checkProviderTools(config, env, cwd) {
  const provider = getProvider(config.database.provider);
  const out = [...(await provider.checkTools(env, cwd, config))];
  for (const [name, svc] of Object.entries(config.services ?? {})) {
    const cached = await run('docker', ['image', 'inspect', svc.image], { env, timeoutMs: 10000 });
    out.push(pass(`Sidecar ${name}`, `${svc.image} (${svc.network ?? 'bridge'}${cached.code === 0 ? ', cached' : ', will pull on run'})`));
  }
  return out;
}

export function checkFiles(config) {
  const out = [];
  const rel = (p) => path.relative(config.root, p) || '.';
  const provider = getProvider(config.database.provider);
  out.push(...provider.checkFiles(config));
  if (config.runner.type === 'playwright') {
    out.push(existsSync(config.paths.playwrightConfig) ? pass('Playwright config', rel(config.paths.playwrightConfig))
      : fail('Playwright config', `${rel(config.paths.playwrightConfig)} not found`, 'set playwright.config in the shardstack config'));
    const shard = config.paths.playwrightShardConfig;
    if (!existsSync(shard)) out.push(fail('Shard config', `${rel(shard)} not found`, 'run "npx shardstack init"'));
    else if (!readFileSync(shard, 'utf8').includes('shardConfig')) out.push(fail('Shard config', `${rel(shard)} does not call shardConfig()`, 'run "npx shardstack init --force"'));
    else out.push(pass('Shard config', rel(shard)));
    try {
      const pkgPath = resolvePlaywrightPackage([path.dirname(config.paths.playwrightConfig), config.paths.app, config.root]);
      const version = JSON.parse(readFileSync(pkgPath, 'utf8')).version;
      out.push(pass('Playwright', version));
    } catch {
      out.push(fail('Playwright', '@playwright/test is not installed in the Playwright config folder, app or repository root', 'npm install --save-dev @playwright/test'));
    }
  } else {
    out.push(pass('Test runner', config.runner.type));
    if (config.paths.runnerDir) {
      const ok = existsSync(config.paths.runnerDir) && statSync(config.paths.runnerDir).isDirectory();
      out.push(ok ? pass('Test directory', rel(config.paths.runnerDir))
        : fail('Test directory', `${rel(config.paths.runnerDir)} not found`, 'set runner.dir to an existing directory'));
    }
  }
  if (config.app.framework === 'next') {
    const file = ['next.config.ts', 'next.config.mjs', 'next.config.js', 'next.config.cjs', 'next.config.mts'].map((n) => path.join(config.paths.app, n)).find(existsSync);
    if (!file) out.push(warn('Next config', 'no next.config file; each shard needs withShardBuild() to build into its own folder', 'run "npx shardstack init"'));
    else if (!readFileSync(file, 'utf8').includes('withShardBuild')) out.push(fail('Next config', `${rel(file)} does not use withShardBuild()`, 'wrap the exported config: export default withShardBuild(config)'));
    else out.push(pass('Next config', `${rel(file)} uses withShardBuild()`));
  }
  const gitignore = path.join(config.root, '.gitignore');
  const ignored = existsSync(gitignore) && /(^|\n)\/?\.shardstack\/?(\n|$)/.test(readFileSync(gitignore, 'utf8'));
  out.push(ignored ? pass('.gitignore', '.shardstack is ignored') : warn('.gitignore', '.shardstack is not in .gitignore', 'add ".shardstack/" and ".shardstack-build/" to .gitignore'));
  return out;
}

export function checkEnv(config, parentEnv = process.env) {
  const provider = getProvider(config.database.provider);
  const dryShard = layoutShards(1, 'dryrun00', config.ports, provider, config.services)[0];
  const values = dryPlaceholders(config, provider);
  const commandValues = config.app.build !== null ? { ...values, buildDir: path.join(config.paths.builds, 'dryrun00', 'shard-1') } : values;
  let filled;
  let filledCommands;
  const serviceEnvs = {};
  const serviceCommands = {};
  try {
    filled = fillEnv(config.env, values);
    filledCommands = {
      migrate: config.migrate ? fill(config.migrate, values) : null,
      seed: config.seed ? fill(config.seed, values) : null,
      'app.build': config.app.build !== null ? fill(config.app.build, commandValues) : null,
      'app.start': config.app.start !== null ? fill(config.app.start, commandValues) : null,
      'runner.command': config.runner.type === 'command' ? fill(config.runner.command, { ...values, files: '' }) : null,
      'runner.args': config.runner.type === 'node-test' && config.runner.args?.length ? config.runner.args.join(' ') : null,
    };
    for (const [name, svc] of Object.entries(config.services ?? {})) {
      if (svc.env) serviceEnvs[name] = fillEnv(svc.env, values);
      if (Array.isArray(svc.command) && svc.command.length) {
        serviceCommands[`services.${name}.command`] = svc.command.map((a) => fill(a, values)).join(' ');
      }
    }
  } catch (error) {
    return fail('Shard env', error.message, 'fix the placeholder in the shardstack config');
  }
  const dbContainers = [...(provider.shardDbContainers?.(dryShard) ?? [])];
  if (needsInternalNetwork(config) && dbContainers.length) {
    dbContainers.push({ host: config.network?.dbAlias || 'db', ports: dbContainers[0].ports });
  }
  const shardContext = {
    dbPorts: provider.allowedDbPorts(dryShard),
    dbContainers,
  };
  const effectiveEnv = { ...userPassEnvValues(parentEnv, config.safety.passEnv, filled), ...filled };
  const scanDirs = [config.root, config.paths.app, path.dirname(config.paths.playwrightConfig), ...(config.paths.runnerDir ? [config.paths.runnerDir] : [])];
  const problems = [
    ...passEnvProblems(config.safety.passEnv, config.env, config.safety),
    ...envProblems(effectiveEnv, config.safety, shardContext),
    ...commandProblems({ ...filledCommands, ...serviceCommands }, config.safety, shardContext),
    ...Object.entries(serviceEnvs).flatMap(([name, envMap]) =>
      envProblems(envMap, config.safety, shardContext).map((p) => `services.${name}.env: ${p}`)),
    ...dotEnvProblems(scanDirs, config.env, config.safety, shardContext, config.root),
  ];
  if (problems.length) return fail('Shard env', problems.join('; '), provider.envHint);
  return pass('Shard env', `${Object.keys(filled).length} variables, all bound to shard ports`);
}

/** Machine capacity and the shard count `run` would pick. */
export async function checkResources(config, dir) {
  const probe = { cpuThreads: cpuThreads(), availableGiB: availableMemoryGiB(), freeGiB: freeDiskGiB(dir), freeWatches: await freeWatchInstances() };
  const count = autoShardCount(probe, config.shards);
  const watches = Number.isFinite(probe.freeWatches) ? `, ${probe.freeWatches}${probe.freeWatches >= 64 ? '+' : ''} free file watches` : '';
  const detail = `${probe.cpuThreads} CPU threads, ${probe.availableGiB} GiB memory free, ${probe.freeGiB} GiB disk free${watches} → ${count} shard${count === 1 ? '' : 's'}`;
  const out = [count > 1 ? pass('Capacity', detail) : warn('Capacity', detail, 'close other programs or lower shards.perShard to run more shards')];
  const temp = cpuTemperatureC();
  if (temp === null) out.push(pass('CPU temperature', config.temperatureGuard.maxC ? 'no sensor readable here; the guard is off' : 'guard is off'));
  else if (config.temperatureGuard.maxC && temp >= config.temperatureGuard.maxC) out.push(warn('CPU temperature', `${temp} °C, at or above the ${config.temperatureGuard.maxC} °C limit`, 'let the machine cool down'));
  else out.push(pass('CPU temperature', `${temp} °C`));
  return { checks: out, probe, count };
}

export const failed = (checks) => checks.filter((c) => c.level === 'fail');
