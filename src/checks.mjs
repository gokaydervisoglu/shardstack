// Checks made before a run and by `shardstack doctor`. Each returns { name, level, detail, fix? } with
// level 'pass', 'warn' or 'fail'; a run refuses to start while any check fails.
import { existsSync, readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import path from 'node:path';
import { envProblems, dryPlaceholders, fillEnv } from './env.mjs';
import { autoShardCount } from './plan.mjs';
import { availableMemoryGiB, cpuTemperatureC, cpuThreads, freeDiskGiB, freeWatchInstances, platform } from './platform.mjs';
import { run } from './proc.mjs';
import { supabaseConfigFile } from './supabase.mjs';

export const MIN_NODE = '22.18.0';
/** Oldest Supabase CLI known to take `start --network-id` and `status -o env`. */
export const MIN_SUPABASE_CLI = '2.0.0';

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

export async function checkDocker(env) {
  const r = await run('docker', ['info', '--format', '{{.ServerVersion}}'], { env, timeoutMs: 20000 });
  if (r.code === 0) return pass('Docker', `engine ${r.out.trim()}`);
  if (r.code === -1) return fail('Docker', 'docker command not found', 'install Docker (Docker Desktop, OrbStack or Docker Engine)');
  return fail('Docker', 'the Docker engine does not answer', 'start Docker and try again');
}

export async function checkSupabaseCli(env, cwd) {
  const r = await run('supabase', ['--version'], { env, cwd, timeoutMs: 20000 });
  if (r.code !== 0) return fail('Supabase CLI', 'supabase command not found', 'npm install --save-dev supabase (or install the CLI globally)');
  const version = r.out.trim().split('\n')[0];
  if (compareVersions(version, MIN_SUPABASE_CLI) < 0) return fail('Supabase CLI', `${version} is older than ${MIN_SUPABASE_CLI}`, 'update the Supabase CLI');
  return pass('Supabase CLI', version);
}

export function checkFiles(config) {
  const out = [];
  const rel = (p) => path.relative(config.root, p) || '.';
  try {
    const file = supabaseConfigFile(config.paths.supabase);
    out.push(file ? pass('Supabase project', rel(file))
      : fail('Supabase project', `no config.toml or config.jsonc in ${rel(config.paths.supabase)}`, 'set supabase.dir in the shardstack config, or run "supabase init"'));
  } catch (error) { out.push(fail('Supabase project', error.message)); }
  out.push(existsSync(config.paths.playwrightConfig) ? pass('Playwright config', rel(config.paths.playwrightConfig))
    : fail('Playwright config', `${rel(config.paths.playwrightConfig)} not found`, 'set playwright.config in the shardstack config'));
  const shard = config.paths.playwrightShardConfig;
  if (!existsSync(shard)) out.push(fail('Shard config', `${rel(shard)} not found`, 'run "npx shardstack init"'));
  else if (!readFileSync(shard, 'utf8').includes('shardConfig')) out.push(fail('Shard config', `${rel(shard)} does not call shardConfig()`, 'run "npx shardstack init --force"'));
  else out.push(pass('Shard config', rel(shard)));
  try {
    const require = createRequire(path.join(config.paths.app, 'package.json'));
    const version = JSON.parse(readFileSync(require.resolve('@playwright/test/package.json'), 'utf8')).version;
    out.push(pass('Playwright', version));
  } catch { out.push(fail('Playwright', '@playwright/test is not installed in the app', 'npm install --save-dev @playwright/test')); }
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

export function checkEnv(config) {
  let filled;
  try { filled = fillEnv(config.env, dryPlaceholders(config.ports)); } catch (error) { return fail('Shard env', error.message, 'fix the placeholder in the env section'); }
  const problems = envProblems(filled, config.safety);
  if (problems.length) return fail('Shard env', problems.join('; '), 'shard values must point to this machine; use {supabase.url} and {app.url}');
  return pass('Shard env', `${Object.keys(filled).length} variables, all local`);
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
