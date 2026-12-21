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
 * Finds stale resources across every registered provider for runs that are no longer alive.
 * If `liveRunIds` is null (unreadable registry), fails safe and returns no targets to delete.
 */
export function findAllStale(liveRunIds) {
  if (!liveRunIds) {
    return { containers: [], volumes: [], networks: [], perProvider: [], errors: ['run registry unreadable; skipping automatic stale resource discovery'] };
  }
  const perProvider = [];
  const containers = [];
  const volumes = [];
  const networks = [];
  const errors = [];
  for (const provider of cleanupProviders()) {
    const stale = provider.findStale(liveRunIds);
    perProvider.push({ provider, stale });
    containers.push(...stale.containers);
    volumes.push(...stale.volumes);
    networks.push(...stale.networks);
    if (stale.errors?.length) errors.push(...stale.errors);
  }
  return { containers, volumes, networks, perProvider, errors };
}

/** Removes stale resources found by findAllStale(), returning counts and any errors. */
export function removeAllStale(found) {
  let containers = 0;
  let volumes = 0;
  let networks = 0;
  const errors = [...(found.errors ?? [])];
  for (const { provider, stale } of found.perProvider ?? []) {
    const r = provider.removeStale(stale);
    containers += r.containers;
    volumes += r.volumes;
    networks += r.networks;
    if (r.errors?.length) errors.push(...r.errors);
  }
  return { containers, volumes, networks, errors };
}
