// `shardstack doctor`: every check a run makes, plus the machine's capacity and leftovers of earlier
// runs, with what to do about each problem.
import { checkDocker, checkEnv, checkFiles, checkNode, checkPlatform, checkPorts, checkProviderTools, checkResources, failed } from '../checks.mjs';
import { loadConfig } from '../config.mjs';
import { baseEnv, dryPlaceholders, fillEnv, hardcodedAddresses } from '../env.mjs';
import { findAllStale, getProvider } from '../providers/index.mjs';
import { listSuite } from '../runners/index.mjs';
import { liveRunIds, readSkips } from '../state.mjs';
import { MARK, bold, dim, green, red, say } from '../ui.mjs';
import { readFileSync } from 'node:fs';
import path from 'node:path';

export async function doctorCommand({ root }) {
  const checks = [checkNode(), checkPlatform()];
  let config;
  try {
    config = await loadConfig(root);
    if (config.skips === 'file') readSkips(root);
    checks.push({ name: 'Config', level: 'pass', detail: `${path.relative(root, config.file)} (${config.database.provider}, ${config.runner.type})` });
  } catch (error) {
    checks.push({ name: 'Config', level: 'fail', detail: error.message });
    return report(checks);
  }
  const provider = getProvider(config.database.provider);
  const pwDir = path.dirname(config.paths.playwrightConfig);
  const env = baseEnv(process.env, { root, appDir: config.paths.app, passEnv: config.safety.passEnv, extraBinDirs: [pwDir] });
  const dockerCheck = await checkDocker(env);
  const dockerOk = dockerCheck.level === 'pass';
  checks.push(dockerCheck, ...(await checkProviderTools(config, env, root)), ...checkFiles(config), checkEnv(config));
  if (!failed(checks).length) checks.push(...await suiteChecks(config, provider, env));
  const resources = await checkResources(config, root, { env, docker: dockerOk });
  checks.push(...resources.checks);
  checks.push(...await checkPorts(config, provider, resources.count));
  const stale = findAllStale(liveRunIds());
  const leftovers = stale.containers.length + stale.networks.length + stale.volumes.length;
  if (stale.errors?.length) {
    checks.push({ name: 'Leftovers', level: 'warn', detail: stale.errors.join('; '), fix: 'check Docker access and run "npx shardstack clean"' });
  } else {
    checks.push(leftovers
      ? { name: 'Leftovers', level: 'warn', detail: `${stale.containers.length} containers, ${stale.volumes.length} volumes, ${stale.networks.length} networks of earlier runs`, fix: 'npx shardstack clean' }
      : { name: 'Leftovers', level: 'pass', detail: 'none' });
  }
  return report(checks);
}

/** Lists the suite and looks for local addresses written into the specs. */
export async function suiteChecks(config, provider, env) {
  try {
    const pwDir = path.dirname(config.paths.playwrightConfig);
    const { tests, support, rootDir, testDirs = {} } = await listSuite(config, {
      pwSearchDirs: [pwDir, config.paths.app, config.root],
      env: { ...env, ...fillEnv(config.env, dryPlaceholders(config, provider)) },
    });
    const files = [...new Set(tests.map((t) => t.file))];
    if (!tests.length) {
      return [{ name: 'Suite', level: 'fail', detail: 'no test files found', fix: 'check runner.dir / runner.pattern or playwright.config testDir' }];
    }
    const defaultDir = config.paths.runnerDir ?? pwDir;
    const where = new Map(tests.map((t) => [t.file, path.resolve(rootDir ?? testDirs[t.project] ?? defaultDir, ...t.file.split('/'))]));
    const out = [{ name: 'Suite', level: 'pass', detail: config.runner.type === 'node-test' ? `${files.length} files` : `${tests.length} tests in ${files.length} files${support.length ? `, support projects: ${support.join(', ')}` : ''}` }];
    const sources = {};
    for (const file of files) {
      try { sources[file] = readFileSync(where.get(file), 'utf8'); } catch { /* unreadable: skip */ }
    }
    const found = hardcodedAddresses(sources);
    if (found.length) {
      out.push({ name: 'Spec addresses', level: 'warn', detail: found.slice(0, 5).map((f) => `${f.file}:${f.line} ${f.literal}`).join('; ') + (found.length > 5 ? ` and ${found.length - 5} more` : ''),
        fix: 'use baseURL (page.goto("/path")) and env values instead of fixed local addresses' });
    } else out.push({ name: 'Spec addresses', level: 'pass', detail: 'no fixed local addresses in the specs' });
    return out;
  } catch (error) {
    return [{ name: 'Suite', level: 'fail', detail: error.message.split('\n').slice(0, 6).join('\n    ') }];
  }
}

function report(checks) {
  say(bold('shardstack doctor\n'));
  for (const c of checks) {
    say(`${MARK[c.level]} ${c.name}: ${c.detail}`);
    if (c.fix && c.level !== 'pass') say(dim(`    → ${c.fix}`));
  }
  const bad = failed(checks).length;
  say('');
  say(bad ? red(`${bad} problem${bad === 1 ? '' : 's'} to fix before a run.`) : green('Ready to run.'));
  return bad ? 1 : 0;
}
