// How a run is laid out: the ports and names of every shard, how many shards the machine can carry,
// and which spec files each shard runs.

import { layoutServicePorts } from './services.mjs';

/** Supabase services and their offset inside a shard's port block. */
export const SUPABASE_PORTS = Object.freeze({ inspector: 0, api: 1, db: 2, shadow: 3, pooler: 4, studio: 5, inbucket: 6, smtp: 7, pop3: 8, analytics: 9 });

/**
 * Ports and project id of each shard. Shard k (1-based) owns the app port `ports.app + k`
 * and whatever database port(s) the active provider allocates via `provider.layoutPorts(k, ports)`.
 * When `provider` is omitted, defaults to the Supabase port block layout for backwards compatibility.
 * @param {number} count
 * @param {string} runId
 * @param {{ app: number, database?: number, supabase?: number, step: number }} ports
 * @param {{ layoutPorts: (index: number, ports: any) => Record<string, any> } | null} [provider]
 */
export function layoutShards(count, runId, ports, provider = null, services = null) {
  if (!/^[a-z0-9]{8}$/.test(runId)) throw new Error(`invalid run id: ${runId}`);
  return Array.from({ length: count }, (_, i) => {
    const index = i + 1;
    const extra = provider
      ? provider.layoutPorts(index, ports)
      : defaultSupabaseLayout(index, ports);
    const svcPorts = layoutServicePorts(index, ports, services);
    const withServices = Object.keys(svcPorts).length ? { services: svcPorts } : {};
    return { index, projectId: `ss_${runId}_${index}`, web: ports.app + index, ...extra, ...withServices };
  });
}

function defaultSupabaseLayout(index, ports) {
  const basePort = ports.database ?? ports.supabase;
  const base = basePort + index * ports.step;
  const supabase = Object.fromEntries(Object.entries(SUPABASE_PORTS).map(([name, offset]) => [name, base + offset]));
  return { supabase, db: { host: '127.0.0.1', port: supabase.db } };
}

/** The project ids this package creates; anything else on the machine is never touched. */
export const OWN_PROJECT_ID = /^ss_[a-z0-9]{8}_\d{1,2}$/;
export const runIdOfProject = (projectId) => projectId.split('_')[1];

/**
 * The largest shard count the machine carries: bounded by CPU threads, free memory, free disk and
 * free file-watch instances; never below one and never above `max`.
 */
export function autoShardCount({ cpuThreads, availableGiB, freeGiB, freeWatches = Infinity }, shards) {
  const per = shards.perShard;
  const reserve = shards.reserve;
  const limits = [
    shards.max,
    Math.floor(cpuThreads / per.cpuThreads),
    Math.floor((availableGiB - reserve.ramGiB) / per.ramGiB),
    Math.floor((freeGiB - reserve.diskGiB) / per.diskGiB),
    Math.floor((freeWatches - WATCH_RESERVE) / WATCHES_PER_SHARD),
  ];
  return Math.max(1, Math.min(...limits));
}

/** inotify instances a shard holds (its app server and Playwright) and those always left to the developer. */
export const WATCHES_PER_SHARD = 3;
export const WATCH_RESERVE = 6;

/** Estimated duration of a test that has no recorded timing yet. */
export const DEFAULT_TEST_MS = 15000;

/**
 * Distributes the tests over `count` shards. Tests of one spec file in one Playwright project stay
 * together (they may share state through beforeAll or serial mode); groups go, longest first, to the
 * shard with the least planned time. Tests without a recorded duration count as the median of the
 * known ones, or DEFAULT_TEST_MS when none is known.
 * @param {Array<{ key: string, project: string, file: string }>} tests
 * @param {Record<string, number>} timings test key → milliseconds
 * @param {number} count
 */
export function planShards(tests, timings, count) {
  const known = tests.map((t) => timings[t.key]).filter((ms) => Number.isFinite(ms) && ms > 0).sort((a, b) => a - b);
  const estimate = known.length ? known[Math.floor(known.length / 2)] : DEFAULT_TEST_MS;
  const groups = new Map();
  for (const t of tests) {
    const id = `${t.project}\u0000${t.file}`;
    if (!groups.has(id)) groups.set(id, { project: t.project, file: t.file, tests: [], ms: 0, untimed: 0 });
    const group = groups.get(id);
    group.tests.push(t.key);
    const ms = timings[t.key];
    if (Number.isFinite(ms) && ms > 0) group.ms += ms;
    else { group.ms += estimate; group.untimed++; }
  }
  const shards = Array.from({ length: count }, (_, i) => ({ index: i + 1, ms: 0, groups: [], tests: [] }));
  const ordered = [...groups.values()].sort((a, b) => b.ms - a.ms || a.project.localeCompare(b.project) || a.file.localeCompare(b.file));
  for (const group of ordered) {
    const target = shards.reduce((best, s) => (s.ms < best.ms ? s : best), shards[0]);
    target.ms += group.ms;
    target.groups.push({ project: group.project, file: group.file });
    target.tests.push(...group.tests);
  }
  return { shards, untimed: [...groups.values()].reduce((n, g) => n + g.untimed, 0), estimateMs: estimate };
}

/** Spec files of one shard per Playwright project, the form the shard config reads. */
export function filesByProject(shard) {
  const out = {};
  for (const g of shard.groups) (out[g.project] ??= []).push(g.file);
  return out;
}

/** Keeps the tests of the named spec files (`login` or `login.spec.ts` or a path); unknown names are an error. */
export function selectFiles(tests, names) {
  if (!names?.length) return tests;
  const stem = (file) => file.split(/[\\/]/).pop().replace(/\.(spec|test)\.[cm]?[jt]sx?$/, '');
  const matches = (t, name) => t.file === name || t.file.endsWith(`/${name}`) || stem(t.file) === name || stem(t.file) === stem(name);
  const missing = names.filter((name) => !tests.some((t) => matches(t, name)));
  if (missing.length) throw new Error(`--files: no spec file matches ${missing.join(', ')}`);
  return tests.filter((t) => names.some((name) => matches(t, name)));
}
