#!/usr/bin/env node
// shardstack command line.
import { parseArgs } from 'node:util';
import { ConfigError } from '../src/config.mjs';
import { LockedError } from '../src/state.mjs';

const HELP = `shardstack: run Playwright E2E tests in parallel, each shard on its own database and app server.

Usage: shardstack <command> [options]

Commands:
  run       run the suite in shards (default)
  monitor   watch registered runs without controlling them
  doctor    check the machine and the repository
  clean     remove what stopped runs left behind
  init      set up this repository

Options for run:
  --shards <n>         number of shards (default: as many as the machine carries)
  --files <a,b>        only these spec files (name, file name or path)
  --workers <file>     run across local/remote SSH workers defined in workers.json
  --scheduler <mode>   host coordination: independent, exclusive or shared
  --wait-timeout <sec> max seconds to wait for host scheduler admission
  --dry-run            list the suite and show the plan; start nothing

Options for monitor:
  --all             all runs for this OS user (default)
  --run <id>        filter by run id
  --cwd <dir>       filter by repository
  --interval <ms>   refresh every 1000 ms by default (minimum 250)
  --once            print a single table (default outside a terminal)
  --json            print one JSON snapshot
  --jsonl           stream newline-delimited JSON
  --no-docker       skip Docker queries

Options for clean:
  --networks           also remove idle reusable slot networks owned by this user

Options for init:
  --provider <name> database provider: supabase, mariadb or mysql
  --yes             apply changes to existing files without asking
  --dry-run         show the changes only
  --force           rewrite shardstack.config and the shard config if they exist
  --no-next-wrap    leave next.config alone

  --cwd <dir>       repository root (default: current folder)
  -h, --help        this help
  -v, --version     version

Exit codes: 0 green, 1 test failures (or a problem doctor/init found), 2 the run could not be trusted.`;

async function main() {
  const { values, positionals } = parseArgs({
    allowPositionals: true,
    options: {
      all: { type: 'boolean' }, run: { type: 'string' }, interval: { type: 'string' },
      once: { type: 'boolean' }, json: { type: 'boolean' }, jsonl: { type: 'boolean' }, 'no-docker': { type: 'boolean' },
      shards: { type: 'string' }, files: { type: 'string' }, workers: { type: 'string' }, provider: { type: 'string' },
      scheduler: { type: 'string' }, 'wait-timeout': { type: 'string' },
      'dry-run': { type: 'boolean' }, yes: { type: 'boolean', short: 'y' },
      force: { type: 'boolean' }, 'no-next-wrap': { type: 'boolean' }, networks: { type: 'boolean' }, cwd: { type: 'string' },
      help: { type: 'boolean', short: 'h' }, version: { type: 'boolean', short: 'v' },
    },
  });
  if (values.help) { console.log(HELP); return 0; }
  if (values.version) {
    const { readFileSync } = await import('node:fs');
    console.log(JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8')).version);
    return 0;
  }
  const root = values.cwd ? (await import('node:path')).resolve(values.cwd) : process.cwd();
  const command = positionals[0] ?? 'run';
  if (command !== 'monitor' && ['all', 'run', 'interval', 'once', 'json', 'jsonl', 'no-docker'].some(k => k in values)) {
    throw new ConfigError('monitor options require the monitor command');
  }
  switch (command) {
    case 'run': {
      const shards = values.shards === undefined ? undefined : Number(values.shards);
      const maxShardsAllowed = values.workers ? 99 : 32;
      if (shards !== undefined && (!Number.isInteger(shards) || shards < 1 || shards > maxShardsAllowed)) {
        throw new ConfigError(`--shards must be a whole number from 1 to ${maxShardsAllowed}`);
      }
      const schedulerMode = values.scheduler;
      if (schedulerMode !== undefined && !['independent', 'exclusive', 'shared'].includes(schedulerMode)) {
        throw new ConfigError('--scheduler must be "independent", "exclusive" or "shared"');
      }
      const waitTimeoutSec = values['wait-timeout'] === undefined ? undefined : Number(values['wait-timeout']);
      if (waitTimeoutSec !== undefined && (!Number.isInteger(waitTimeoutSec) || waitTimeoutSec < 0 || waitTimeoutSec > 24 * 3600)) {
        throw new ConfigError('--wait-timeout must be a whole number of seconds from 0 to 86400');
      }
      const files = values.files?.split(',').map((f) => f.trim()).filter(Boolean);
      if (values.workers) {
        const { runDistributedCommand } = await import('../src/distributed/coordinator.mjs');
        return runDistributedCommand({ root, workersFile: values.workers, shards, files, dryRun: values['dry-run'], schedulerMode, waitTimeoutSec });
      }
      const { runCommand } = await import('../src/commands/run.mjs');
      return runCommand({ root, shards, files, dryRun: values['dry-run'], schedulerMode, waitTimeoutSec });
    }
    case '_worker': return (await import('../src/distributed/worker.mjs')).runWorkerSession({ root });
    case 'monitor': return (await import('../src/commands/monitor.mjs')).monitorCommand({ ...values, root: values.cwd ? root : undefined });
    case 'doctor': return (await import('../src/commands/doctor.mjs')).doctorCommand({ root });
    case 'clean': return (await import('../src/commands/clean.mjs')).cleanCommand({ root, networks: values.networks });
    case 'init': return (await import('../src/commands/init.mjs')).initCommand({ root, provider: values.provider, yes: values.yes, dryRun: values['dry-run'], force: values.force, nextWrap: !values['no-next-wrap'] });
    default: console.error(`unknown command "${command}"\n\n${HELP}`); return 2;
  }
}

main().then((code) => { process.exitCode = code ?? 0; }, (error) => {
  if (error instanceof ConfigError || error instanceof LockedError || error.code === 'ERR_PARSE_ARGS_UNKNOWN_OPTION') console.error(`shardstack: ${error.message}`);
  else console.error(error);
  process.exitCode = 2;
});
