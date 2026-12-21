// Registry of database providers. Adding a new database engine means implementing the provider
// contract and registering it here; the runner, planner and cleaner stay provider-agnostic.
import { mariadbProvider, mysqlProvider } from './mysql.mjs';
import { supabaseProvider } from './supabase.mjs';

const REGISTRY = new Map([
  [supabaseProvider.name, supabaseProvider],
  [mariadbProvider.name, mariadbProvider],
  [mysqlProvider.name, mysqlProvider],
]);

export const PROVIDER_NAMES = Object.freeze([...REGISTRY.keys()]);

/** Returns the provider implementation for `name`, or null when unknown. */
export function getProvider(name) {
  return REGISTRY.get(name) ?? null;
}

/** Unique provider cleanup handlers (providers that share Docker labels are deduplicated). */
export function cleanupProviders() {
  const seen = new Set();
  const out = [];
  for (const provider of REGISTRY.values()) {
    const key = provider.cleanupKey ?? provider.name;
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(provider);
  }
  return out;
}

/**
 * Deduplicates stale Docker resource identifiers across providers so a resource matched by more
 * than one provider is only scheduled for removal once.
 */
export function deduplicateStale(entries) {
  const seenC = new Set();
  const seenV = new Set();
  const seenN = new Set();
  const perProvider = [];
  const containers = [];
  const volumes = [];
  const networks = [];
  const errors = [];
  const takeUnique = (items, seen, bucket) => {
    const out = [];
    for (const item of items ?? []) {
      if (!item || seen.has(item)) continue;
      seen.add(item);
      out.push(item);
      bucket.push(item);
    }
    return out;
  };
  for (const { provider, stale } of entries) {
    const uniqueStale = {
      containers: takeUnique(stale?.containers, seenC, containers),
      volumes: takeUnique(stale?.volumes, seenV, volumes),
      networks: takeUnique(stale?.networks, seenN, networks),
      errors: [...(stale?.errors ?? [])],
    };
    if (uniqueStale.errors.length) errors.push(...uniqueStale.errors);
    perProvider.push({ provider, stale: uniqueStale });
  }
  return { containers, volumes, networks, perProvider, errors };
}

/**
 * Finds stale resources across every registered provider for runs that are no longer alive.
 * If `liveRunIds` is null (unreadable registry), fails safe and returns no targets to delete.
 */
export function findAllStale(liveRunIds) {
  if (!liveRunIds) {
    return { containers: [], volumes: [], networks: [], perProvider: [], errors: ['run registry unreadable; skipping automatic stale resource discovery'] };
  }
  const entries = cleanupProviders().map((provider) => ({ provider, stale: provider.findStale(liveRunIds) }));
  return deduplicateStale(entries);
}

/**
 * Removes stale resources found by findAllStale() in three global phases across all providers:
 * 1. containers, 2. volumes, 3. networks.
 * Removing all containers across every provider before any network ensures cross-provider sidecars
 * (e.g. a managed sidecar on a Supabase bridge network) never block network removal in one pass.
 */
export function removeAllStale(found) {
  let containers = 0;
  let volumes = 0;
  let networks = 0;
  const errors = [...(found.errors ?? [])];
  const entries = found.perProvider ?? [];

  for (const { provider, stale } of entries) {
    if (!stale.containers.length) continue;
    const r = provider.removeStale({ containers: stale.containers, volumes: [], networks: [], errors: [] });
    containers += r.containers;
    if (r.errors?.length) errors.push(...r.errors);
  }
  for (const { provider, stale } of entries) {
    if (!stale.volumes.length) continue;
    const r = provider.removeStale({ containers: [], volumes: stale.volumes, networks: [], errors: [] });
    volumes += r.volumes;
    if (r.errors?.length) errors.push(...r.errors);
  }
  for (const { provider, stale } of entries) {
    if (!stale.networks.length) continue;
    const r = provider.removeStale({ containers: [], volumes: [], networks: stale.networks, errors: [] });
    networks += r.networks;
    if (r.errors?.length) errors.push(...r.errors);
  }
  return { containers, volumes, networks, errors };
}
