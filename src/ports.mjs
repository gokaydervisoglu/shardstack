// Effective port plan shared between `doctor`, `run` and the host scheduler.
// Computes only active ports (respecting DB-only mode and excluded/disabled Supabase services),
// detects host-specific ephemeral/reserved range overlaps without assuming universal thresholds,
// probes live listeners before expensive setup, and replans ONLY automatic (unpinned) port groups
// consistently when replanning is enabled.
import { readFileSync } from 'node:fs';
import { layoutShards } from './plan.mjs';
import { checkPortFree, ephemeralPortRange, reservedPortRanges } from './platform.mjs';
import { publishedServiceNames, servicePortRange } from './services.mjs';
import { stripJsonComments, supabaseConfigFile } from './supabase.mjs';

/** Reads feature flags from the repository's Supabase config when available so disabled services are not probed. */
function inspectSupabaseFeatureFlags(config) {
  const defaults = {
    poolerEnabled: false,
    inbucketEnabled: true,
    pop3Enabled: false,
    studioEnabled: true,
    analyticsEnabled: true,
    edgeRuntimeEnabled: true,
  };
  const supabaseDir = config?.paths?.supabase;
  if (!supabaseDir) return defaults;
  let file = null;
  try { file = supabaseConfigFile(supabaseDir); } catch { return defaults; }
  if (!file) return defaults;
  let text;
  try { text = readFileSync(file, 'utf8'); } catch { return defaults; }

  if (file.endsWith('.json') || file.endsWith('.jsonc')) {
    try {
      const parsed = JSON.parse(stripJsonComments(text));
      return {
        poolerEnabled: parsed?.db?.pooler?.enabled === true,
        inbucketEnabled: (parsed?.inbucket?.enabled ?? parsed?.local_smtp?.enabled) !== false,
        pop3Enabled: parsed?.inbucket?.pop3_port !== undefined || parsed?.local_smtp?.pop3_port !== undefined,
        studioEnabled: parsed?.studio?.enabled !== false,
        analyticsEnabled: parsed?.analytics?.enabled !== false,
        edgeRuntimeEnabled: parsed?.edge_runtime?.enabled !== false,
      };
    } catch { return defaults; }
  }

  let section = '';
  const flags = { ...defaults };
  for (const rawLine of text.split(/\r?\n/)) {
    const line = rawLine.replace(/#.*$/, '').trim();
    if (!line) continue;
    const header = /^\[\s*([\w.-]+)\s*\]$/.exec(line);
    if (header) { section = header[1]; continue; }
    const kv = /^([\w-]+)\s*=\s*(.+)$/.exec(line);
    if (!kv) continue;
    const [, key, val] = kv;
    const boolVal = val.trim() === 'true' ? true : val.trim() === 'false' ? false : null;
    if (section === 'db.pooler' && key === 'enabled' && boolVal !== null) flags.poolerEnabled = boolVal;
    if ((section === 'inbucket' || section === 'local_smtp') && key === 'enabled' && boolVal !== null) flags.inbucketEnabled = boolVal;
    if ((section === 'inbucket' || section === 'local_smtp') && key === 'pop3_port') flags.pop3Enabled = true;
    if (section === 'studio' && key === 'enabled' && boolVal !== null) flags.studioEnabled = boolVal;
    if (section === 'analytics' && key === 'enabled' && boolVal !== null) flags.analyticsEnabled = boolVal;
    if (section === 'edge_runtime' && key === 'enabled' && boolVal !== null) flags.edgeRuntimeEnabled = boolVal;
  }
  return flags;
}

/**
 * Returns the Supabase port keys that will actually bind host loopback ports during `supabase start`,
 * accounting for `database.exclude` and disabled sections in the Supabase project config.
 */
export function activeSupabasePortKeys(config) {
  const excluded = new Set((config?.database?.exclude ?? []).map((s) => String(s).trim().toLowerCase()));
  const flags = inspectSupabaseFeatureFlags(config);
  const keys = ['api', 'db'];
  if (flags.poolerEnabled && !excluded.has('pooler') && !excluded.has('supavisor')) keys.push('pooler');
  if (flags.studioEnabled && !excluded.has('studio')) keys.push('studio');
  if (flags.inbucketEnabled && !excluded.has('inbucket') && !excluded.has('mailpit') && !excluded.has('local_smtp')) {
    keys.push('inbucket', 'smtp');
    if (flags.pop3Enabled) keys.push('pop3');
  }
  if (flags.analyticsEnabled && !excluded.has('analytics') && !excluded.has('logflare')) keys.push('analytics');
  if (flags.edgeRuntimeEnabled && !excluded.has('edge-runtime') && !excluded.has('edge_runtime')) keys.push('inspector');
  return keys;
}

/**
 * Active host loopback ports required by one shard, excluding the app listener in DB-only mode
 * (`app.start === null`) and excluding inactive/excluded Supabase services.
 * @returns {Array<{ shard: number, group: 'app' | 'database' | 'services', name: string, port: number, pinned: boolean }>}
 */
export function activeShardPorts(shard, config, provider) {
  const pinned = config?.portPinned ?? { app: false, database: false, services: false };
  const entries = [];
  if (config?.app?.start !== null) {
    entries.push({ shard: shard.index, group: 'app', name: 'app', port: shard.web, pinned: Boolean(pinned.app) });
  }
  if (provider.name === 'supabase') {
    for (const key of activeSupabasePortKeys(config)) {
      const port = shard.supabase?.[key];
      if (Number.isInteger(port)) {
        entries.push({ shard: shard.index, group: 'database', name: `supabase.${key}`, port, pinned: Boolean(pinned.database) });
      }
    }
  } else if (Number.isInteger(shard.db?.port)) {
    entries.push({ shard: shard.index, group: 'database', name: 'db', port: shard.db.port, pinned: Boolean(pinned.database) });
  }
  for (const svcName of publishedServiceNames(config?.services)) {
    const port = shard.services?.[svcName];
    if (Number.isInteger(port)) {
      entries.push({ shard: shard.index, group: 'services', name: `services.${svcName}`, port, pinned: Boolean(pinned.services) });
    }
  }
  return entries;
}

/** Computes the shard layout and active port entries for `countOrSpecs` under `ports`. */
export function effectivePortPlan(countOrSpecs, runId, config, provider, ports = config.ports) {
  const layout = layoutShards(countOrSpecs, runId, ports, provider, config.services);
  const entries = layout.flatMap((shard) => activeShardPorts(shard, config, provider));
  return { layout, entries, ports };
}

/**
 * Checks whether any active planned ports fall inside the host's probed dynamic/ephemeral or
 * OS-reserved port ranges. Never assumes a universal threshold; gracefully reports `available: false`
 * when OS probes are unavailable.
 */
export function detectRangeOverlaps(entries, probe = {}) {
  const ephemeralRange = probe.ephemeralRange !== undefined ? probe.ephemeralRange : ephemeralPortRange(probe);
  const reservedRanges = probe.reservedRanges !== undefined ? probe.reservedRanges : reservedPortRanges(probe);
  const available = ephemeralRange !== null || reservedRanges.length > 0;
  if (!available) return { available: false, ephemeralRange: null, reservedRanges: [], overlaps: [] };

  const overlaps = [];
  for (const entry of entries) {
    if (ephemeralRange && entry.port >= ephemeralRange[0] && entry.port <= ephemeralRange[1]) {
      overlaps.push({ ...entry, kind: 'ephemeral', range: ephemeralRange });
    }
    for (const range of reservedRanges) {
      if (entry.port >= range[0] && entry.port <= range[1]) {
        overlaps.push({ ...entry, kind: 'reserved', range });
      }
    }
  }
  return { available: true, ephemeralRange, reservedRanges, overlaps };
}

/**
 * Probes every active port against live loopback listeners and optional host-scheduler reservations.
 * @returns {Promise<{ conflicts: Array<{ shard: number, group: string, name: string, port: number, pinned: boolean, reason: 'reserved' | 'occupied', detail: string }> }>}
 */
export async function probeActivePorts(entries, { checkFree = checkPortFree, reservedPorts = new Set() } = {}) {
  const checked = await Promise.all(entries.map(async (entry) => {
    if (reservedPorts.has(entry.port)) {
      return { ...entry, reason: 'reserved', detail: `port ${entry.port} is reserved by another active ShardStack run` };
    }
    try {
      await checkFree(entry.port, '127.0.0.1');
      return null;
    } catch (error) {
      return { ...entry, reason: 'occupied', detail: error.message };
    }
  }));
  return { conflicts: checked.filter(Boolean) };
}

function inRanges(lo, hi, ephemeralRange, reservedRanges) {
  if (ephemeralRange && hi >= ephemeralRange[0] && lo <= ephemeralRange[1]) return true;
  for (const [rLo, rHi] of reservedRanges) {
    if (hi >= rLo && lo <= rHi) return true;
  }
  return false;
}

function groupBounds(group, ports, count, config, provider) {
  if (group === 'app') {
    if (config.app?.start === null) return null;
    return [ports.app + 1, ports.app + count];
  }
  if (group === 'database') {
    return provider.portRange(ports, count);
  }
  if (group === 'services') {
    return servicePortRange(ports, config.services, count);
  }
  return null;
}

function rangesOverlap(a, b) {
  return Boolean(a && b && a[1] >= b[0] && a[0] <= b[1]);
}

function applyBase(group, ports, base, provider) {
  const next = { ...ports };
  if (group === 'app') next.app = base;
  else if (group === 'database') {
    next.database = base;
    if (provider.name === 'supabase') next.supabase = base;
  } else if (group === 'services') {
    next.services = base;
  }
  return next;
}

function groupStride(group, ports, count, config) {
  if (group === 'app') return Math.max(10, count);
  if (group === 'database') return Math.max(ports.step * count, ports.step);
  if (group === 'services') return Math.max(10, publishedServiceNames(config.services).length * count);
  return 10;
}

function candidateBases(group, currentBase, ports, count, config, provider, ephemeralRange, reservedRanges) {
  const stride = groupStride(group, ports, count, config);
  const maxBase = 64000;
  const minBase = 1024;
  const preferred = [];
  const fallback = [];
  const seen = new Set([currentBase]);

  const consider = (base) => {
    if (!Number.isInteger(base) || base < minBase || base > maxBase || seen.has(base)) return;
    const candidatePorts = applyBase(group, ports, base, provider);
    const bounds = groupBounds(group, candidatePorts, count, config, provider);
    if (!bounds || bounds[0] < 1024 || bounds[1] > 65535) return;
    seen.add(base);
    if (!inRanges(bounds[0], bounds[1], ephemeralRange, reservedRanges)) preferred.push(base);
    else fallback.push(base);
  };

  // First try nearby blocks above the current base, then safe non-ephemeral ranges (12000..31000, 4000..11999).
  for (let i = 1; i <= 40; i++) consider(currentBase + i * stride);
  const safeAnchor = group === 'app' ? 4100 : group === 'database' ? 14000 : 18000;
  for (let base = safeAnchor; base <= 31500; base += stride) consider(base);
  for (let base = 10000; base <= 31500; base += stride) consider(base);
  for (let base = 4000; base < 10000; base += stride) consider(base);
  for (let base = 61000; base <= maxBase; base += stride) consider(base);
  return [...preferred, ...fallback];
}

/**
 * Preflights all active shard ports and optionally replans ONLY automatic (unpinned) port groups
 * when conflicts are found and `allowReplan` is true. Pinned port groups are strictly honored and
 * never moved.
 */
export async function resolvePortPlan({
  count,
  shardSpecs = null,
  runId,
  config,
  provider,
  allowReplan = false,
  reservedPorts = new Set(),
  checkFree = checkPortFree,
  rangeProbe = {},
}) {
  const planTarget = Array.isArray(shardSpecs) && shardSpecs.length ? shardSpecs : count;
  const maxSlot = Array.isArray(shardSpecs) && shardSpecs.length
    ? Math.max(...shardSpecs.map((s) => s.slotIndex ?? s.index))
    : count;
  let effectivePorts = { ...config.ports };
  const initialPlan = effectivePortPlan(planTarget, runId, config, provider, effectivePorts);
  const initialOverlaps = detectRangeOverlaps(initialPlan.entries, rangeProbe);
  const initialProbe = await probeActivePorts(initialPlan.entries, { checkFree, reservedPorts });

  if (!initialProbe.conflicts.length) {
    return {
      ok: true,
      layout: initialPlan.layout,
      entries: initialPlan.entries,
      effectivePorts,
      conflicts: [],
      replanned: [],
      overlaps: initialOverlaps,
    };
  }

  const conflictingGroups = [...new Set(initialProbe.conflicts.map((c) => c.group))];
  const hasPinnedConflict = initialProbe.conflicts.some((c) => c.pinned);
  if (!allowReplan || hasPinnedConflict) {
    return {
      ok: false,
      layout: initialPlan.layout,
      entries: initialPlan.entries,
      effectivePorts,
      conflicts: initialProbe.conflicts,
      replanned: [],
      overlaps: initialOverlaps,
    };
  }

  const replanned = [];
  const allGroups = ['app', 'database', 'services'];
  for (const group of conflictingGroups) {
    const oldBase = group === 'app' ? effectivePorts.app : group === 'database' ? effectivePorts.database : effectivePorts.services;
    const candidates = candidateBases(
      group, oldBase, effectivePorts, maxSlot, config, provider,
      initialOverlaps.ephemeralRange, initialOverlaps.reservedRanges,
    );
    let chosen = null;
    for (const base of candidates) {
      const nextPorts = applyBase(group, effectivePorts, base, provider);
      const nextBounds = groupBounds(group, nextPorts, maxSlot, config, provider);
      const collidesSiblingGroup = allGroups
        .filter((other) => other !== group)
        .some((other) => rangesOverlap(nextBounds, groupBounds(other, nextPorts, maxSlot, config, provider)));
      if (collidesSiblingGroup) continue;

      const candidatePlan = effectivePortPlan(planTarget, runId, config, provider, nextPorts);
      const groupEntries = candidatePlan.entries.filter((e) => e.group === group);
      const { conflicts } = await probeActivePorts(groupEntries, { checkFree, reservedPorts });
      if (!conflicts.length) {
        chosen = { base, nextPorts };
        break;
      }
    }
    if (!chosen) {
      return {
        ok: false,
        layout: initialPlan.layout,
        entries: initialPlan.entries,
        effectivePorts: { ...config.ports },
        conflicts: initialProbe.conflicts,
        replanned: [],
        overlaps: initialOverlaps,
      };
    }
    effectivePorts = chosen.nextPorts;
    replanned.push({ group, from: oldBase, to: chosen.base });
  }

  const finalPlan = effectivePortPlan(planTarget, runId, config, provider, effectivePorts);
  const finalProbe = await probeActivePorts(finalPlan.entries, { checkFree, reservedPorts });
  const finalOverlaps = detectRangeOverlaps(finalPlan.entries, rangeProbe);
  if (finalProbe.conflicts.length) {
    return {
      ok: false,
      layout: finalPlan.layout,
      entries: finalPlan.entries,
      effectivePorts,
      conflicts: finalProbe.conflicts,
      replanned,
      overlaps: finalOverlaps,
    };
  }
  return {
    ok: true,
    layout: finalPlan.layout,
    entries: finalPlan.entries,
    effectivePorts,
    conflicts: [],
    replanned,
    overlaps: finalOverlaps,
  };
}

/** Summarizes range overlap warnings concisely for `doctor` and `run`. */
export function formatRangeOverlapWarning(overlapInfo) {
  if (!overlapInfo?.overlaps?.length) return null;
  const groups = new Map();
  for (const item of overlapInfo.overlaps) {
    const key = `${item.kind}:${item.range[0]}-${item.range[1]}`;
    if (!groups.has(key)) groups.set(key, { kind: item.kind, range: item.range, ports: [] });
    groups.get(key).ports.push(item.port);
  }
  const parts = [];
  for (const { kind, range, ports } of groups.values()) {
    const sorted = [...new Set(ports)].sort((a, b) => a - b);
    const label = sorted.length > 3 ? `${sorted[0]}..${sorted.at(-1)} (${sorted.length} ports)` : sorted.join(', ');
    parts.push(`${label} inside host ${kind} range ${range[0]}..${range[1]}`);
  }
  return parts.join('; ');
}
