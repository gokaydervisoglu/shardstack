// `shardstack clean`: removes what runs that died left behind (stacks, networks, build folders, a stale
// lock). Runs that are still going, in this repository or another, are never touched.
import { existsSync, readdirSync, readFileSync, rmSync } from 'node:fs';
import path from 'node:path';
import { buildRoot, removeBuilds } from '../build.mjs';
import { findConfigFile, loadConfig } from '../config.mjs';
import { isAlive } from '../platform.mjs';
import { liveRunIds } from '../state.mjs';
import { findStale, removeStale } from '../supabase.mjs';
import { dim, green, say } from '../ui.mjs';

export async function cleanCommand({ root }) {
  const live = liveRunIds();
  const removed = removeStale(findStale(live));
  say(`Docker: ${removed.containers} containers, ${removed.volumes} volumes, ${removed.networks} networks removed.`);
  if (!findConfigFile(root)) { say(dim('No shardstack config here; only Docker leftovers were checked.')); return 0; }
  const config = await loadConfig(root);
  let builds = 0;
  try {
    for (const runId of readdirSync(buildRoot(config.paths.app))) if (!live.has(runId)) { removeBuilds(config.paths.app, runId); builds++; }
  } catch { /* no build folder */ }
  say(`Build folders: ${builds} removed.`);
  const lock = path.join(config.paths.out, 'lock.json');
  if (existsSync(lock)) {
    let held = null;
    try { held = JSON.parse(readFileSync(lock, 'utf8')); } catch { /* broken lock */ }
    if (!held || !isAlive(held.pid)) { rmSync(lock, { force: true }); say('Lock of a stopped run removed.'); }
  }
  say(green('Clean.'));
  return 0;
}
