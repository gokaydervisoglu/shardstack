// `shardstack clean`: removes what runs that died left behind (stacks, containers, networks, build
// folders, a stale lock) across every registered database provider. Runs that are still going, in
// this repository or another, are never touched.
import { readdirSync } from 'node:fs';
import { buildRoot, removeBuilds } from '../build.mjs';
import { findConfigFile, loadConfig } from '../config.mjs';
import { cleanupStaleTracked } from '../docker-tracking.mjs';
import { findReusableNetworks, removeReusableNetworks } from '../networks.mjs';
import { findAllStale, removeAllStale } from '../providers/index.mjs';
import { cleanStaleLock, liveRunIds } from '../state.mjs';
import { dim, green, red, say, yellow } from '../ui.mjs';

export async function cleanCommand({ root, networks: cleanNetworks = false }) {
  const live = liveRunIds();
  const removed = removeAllStale(findAllStale(live));
  const tracked = cleanupStaleTracked(live);
  removed.containers += tracked.containers;
  removed.volumes += tracked.volumes;
  removed.networks += tracked.networks;
  removed.errors.push(...tracked.errors);
  if (cleanNetworks) {
    const reusable = removeReusableNetworks();
    removed.networks += reusable.removed;
    removed.errors.push(...reusable.errors);
    if (reusable.total || reusable.removed) {
      say(`Reusable networks: ${reusable.removed} removed${reusable.skipped ? `, ${reusable.skipped} skipped (active)` : ''}.`);
    }
  } else {
    const kept = findReusableNetworks();
    if (kept.length) {
      say(dim(`Reusable networks kept: ${kept.length} (run "npx shardstack clean --networks" to remove idle ones).`));
    }
  }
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
  const lockResult = cleanStaleLock(config.paths.out);
  if (lockResult.removed) say('Lock of a stopped run removed.');
  if (removed.errors.length) {
    say(red('Cleanup completed with warnings/errors.'));
    return 1;
  }
  say(green('Clean.'));
  return 0;
}
