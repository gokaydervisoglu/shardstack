// `shardstack clean`: removes what runs that died left behind (stacks, containers, networks, build
// folders, a stale lock) across every registered database provider. Runs that are still going, in
// this repository or another, are never touched.
import { existsSync, readdirSync, readFileSync, rmSync } from 'node:fs';
import path from 'node:path';
import { buildRoot, removeBuilds } from '../build.mjs';
import { findConfigFile, loadConfig } from '../config.mjs';
import { isAlive } from '../platform.mjs';
import { findAllStale, removeAllStale } from '../providers/index.mjs';
import { liveRunIds } from '../state.mjs';
import { dim, green, red, say, yellow } from '../ui.mjs';

export async function cleanCommand({ root }) {
  const live = liveRunIds();
  const removed = removeAllStale(findAllStale(live));
  say(`Docker: ${removed.containers} containers, ${removed.volumes} volumes, ${removed.networks} networks removed.`);
  for (const err of removed.errors) say(yellow(`  ! ${err}`));
  if (!findConfigFile(root)) {
    say(dim('No shardstack config here; only Docker leftovers were checked.'));
    return removed.errors.length ? 1 : 0;
  }
  const config = await loadConfig(root);
  let builds = 0;
  if (live) {
    try {
      for (const runId of readdirSync(buildRoot(config.paths.app))) if (!live.has(runId)) { removeBuilds(config.paths.app, runId); builds++; }
    } catch { /* no build folder */ }
  }
  say(`Build folders: ${builds} removed.`);
  const lock = path.join(config.paths.out, 'lock.json');
  if (existsSync(lock)) {
    let held = null;
    try { held = JSON.parse(readFileSync(lock, 'utf8')); } catch { /* broken lock */ }
    if (!held || !isAlive(held.pid)) { rmSync(lock, { force: true }); say('Lock of a stopped run removed.'); }
  }
  if (removed.errors.length) {
    say(red('Cleanup completed with warnings/errors.'));
    return 1;
  }
  say(green('Clean.'));
  return 0;
}
