import { readFileSync } from 'node:fs';
import path from 'node:path';
import { isLocalDockerEndpoint } from './checks.mjs';
import { readTrackedResources } from './docker-tracking.mjs';
import { OWN_PROJECT_ID } from './plan.mjs';
import { isWindows, platform } from './platform.mjs';
import { run } from './proc.mjs';
import { ownerId } from './state.mjs';

async function lines(bin, args, timeoutMs = 1500) {
  const { code, out } = await run(bin, args, { timeoutMs, env: { ...process.env, LC_ALL: 'C' } });
  return code === 0 ? out.split(/\r?\n/).filter(Boolean) : null;
}

// ps gives a useful first sample. Linux then reports CPU consumed since the previous frame.
export function cpuSampler() {
  let previous = new Map();
  let hz;
  return async (rows, roots) => {
    if (platform !== 'linux' || !rows || !roots.length) return;
    hz ??= Number((await lines('getconf', ['CLK_TCK']))?.[0]);
    if (!hz) return;
    const now = performance.now();
    const current = new Map();
    for (const row of tree(rows, roots)) {
      try {
        const raw = readFileSync(`/proc/${row.pid}/stat`, 'utf8');
        const fields = raw.slice(raw.lastIndexOf(')') + 2).split(' ');
        const ticks = Number(fields[11]) + Number(fields[12]);
        const id = row.pid + '/' + fields[19];
        const last = previous.get(id);
        if (last && now > last.now) row.cpu = 100000 * (ticks - last.ticks) / hz / (now - last.now);
        current.set(id, { now, ticks });
      } catch { /* Process exited between samples. */ }
    }
    previous = current;
  };
}

export async function processes() {
  if (isWindows) return null;
  const rows = await lines('ps', ['-axo', 'pid=,ppid=,pgid=,pcpu=,rss=']);
  return rows?.map(row => {
    const [pid, parent, group, cpu, rss] = row.trim().split(/\s+/).map(Number);
    return { pid, parent, group, cpu, ram: rss / 1024 };
  }) ?? null;
}

export function tree(rows, roots) {
  const ids = new Set(roots);
  let size;
  do {
    size = ids.size;
    for (const row of rows) if (ids.has(row.parent) || roots.includes(row.group)) ids.add(row.pid);
  } while (size !== ids.size);
  return rows.filter(row => ids.has(row.pid));
}

export async function listeners() {
  const ports = new Map();
  if (platform === 'darwin') {
    const rows = await lines('lsof', ['-nP', '-iTCP', '-sTCP:LISTEN', '-Fpcn']);
    if (!rows) return null;
    let pid;
    let docker;
    for (const row of rows) {
      if (row.startsWith('p')) pid = Number(row.slice(1));
      if (row.startsWith('c')) docker = /docker|vpnkit|orb(stack)?|colima/i.test(row);
      if (/^n(127\.0\.0\.1|\*|\[::1?\]):/.test(row)) {
        const port = Number(row.split(':').pop());
        if (!ports.has(port) || row.startsWith('n127.0.0.1:')) ports.set(port, { pid, docker });
      }
    }
    return ports;
  }
  if (platform !== 'linux') return null;
  const rows = await lines('ss', ['-Htlpn']);
  if (rows) {
    for (const row of rows) {
      const address = row.trim().split(/\s+/)[3];
      if (/^(127\.0\.0\.1|0\.0\.0\.0|\*|\[::1?\]):/.test(address)) {
        const pid = Number(/pid=(\d+)/.exec(row)?.[1]) || null;
        const port = Number(address.split(':').pop());
        if (!ports.has(port) || address.startsWith('127.0.0.1:')) {
          ports.set(port, { pid, docker: /docker|rootlesskit|slirp4netns|podman/i.test(row) });
        }
      }
    }
    return ports;
  }
  try {
    for (const row of readFileSync('/proc/net/tcp', 'utf8').split('\n')) {
      const [, address, , state] = row.trim().split(/\s+/);
      if (state === '0A' && /^(0100007F|00000000):/.test(address)) ports.set(parseInt(address.split(':')[1], 16), null);
    }
    return ports;
  } catch { return null; }
}

export function memoryMiB(value) {
  const match = /^([\d.]+)\s*(B|KiB|MiB|GiB|TiB)\b/.exec(value);
  return match ? Number(match[1]) * 1024 ** (['B', 'KiB', 'MiB', 'GiB', 'TiB'].indexOf(match[2]) - 2) : null;
}

// Read only ownership labels and resource counters, never container environments.
// Optionally incorporates explicitly registered test-created resources (`trackedByProject`)
// while deduplicating against provider-labeled resources so nothing is ever double-counted.
export async function dockerSample(trackedByProject = null) {
  if (isWindows) return null;
  const docker = (...args) => lines('docker', args, 4500);
  const host = process.env.DOCKER_HOST && !process.env.DOCKER_CONTEXT
    ? process.env.DOCKER_HOST : (await docker('context', 'inspect', '--format', '{{.Endpoints.docker.Host}}'))?.[0];
  if (!host || !isLocalDockerEndpoint(host)) return null;
  const labels = '{{.Label "dev.shardstack.project"}}\t{{.Label "dev.shardstack.owner"}}\t{{.Label "com.supabase.cli.project"}}';
  const [containers, volumes, networks] = await Promise.all([
    docker('ps', '-a', '--no-trunc', '--format', '{{.ID}}\t' + labels + '\t{{.State}}\t{{.Ports}}\t{{.Names}}'),
    docker('volume', 'ls', '--format', '{{.Name}}\t' + labels),
    docker('network', 'ls', '--no-trunc', '--format', '{{.ID}}\t' + labels + '\t{{.Label "dev.shardstack.provider"}}\t{{.Name}}'),
  ]);
  if (!containers || !volumes || !networks) return null;
  return assembleDockerSample({ containers, volumes, networks }, {
    trackedByProject,
    sampleStats: (ids) => docker('stats', '--no-stream', '--no-trunc', '--format', '{{json .}}', ...ids),
  });
}

/**
 * Pure assembly + deduplication of provider-labeled and test-tracked Docker resources.
 * Extracted for deterministic unit testing of deduplication, observe-only tracking, and sampling failure.
 */
export async function assembleDockerSample(
  { containers, volumes, networks },
  { trackedByProject = null, owner = ownerId(), sampleStats = null } = {},
) {
  const projects = new Map();
  const ensureProject = (key) => {
    if (!projects.has(key)) {
      projects.set(key, {
        containers: 0,
        volumes: 0,
        networks: 0,
        stats: [],
        ports: new Set(),
        seen: { containers: new Set(), volumes: new Set(), networks: new Set() },
        tracking: null,
      });
    }
    return projects.get(key);
  };

  const running = new Map(); // containerId -> Set<item>
  const containerIndex = new Map(); // id or name -> { id, state, ports }
  const volumeIndex = new Set();
  const networkIndex = new Map(); // id or name -> { id, name }

  for (const row of containers ?? []) {
    const [id, project, rowOwner, supabase, state, ports = '', name = ''] = row.split('\t');
    containerIndex.set(id, { id, state, ports, name });
    if (name) containerIndex.set(name, { id, state, ports, name });
    if (id.length >= 12) containerIndex.set(id.slice(0, 12), { id, state, ports, name });
    const key = rowOwner === owner ? project : supabase || '';
    if (!OWN_PROJECT_ID.test(key)) continue;
    const item = ensureProject(key);
    if (item.seen.containers.has(id)) continue;
    item.seen.containers.add(id);
    item.containers++;
    if (state === 'running') {
      if (!running.has(id)) running.set(id, new Set());
      running.get(id).add(item);
      for (const match of ports.matchAll(/:(\d+)->/g)) item.ports.add(Number(match[1]));
    }
  }

  for (const row of volumes ?? []) {
    const [volName, project, rowOwner, supabase] = row.split('\t');
    volumeIndex.add(volName);
    const key = rowOwner === owner ? project : supabase || '';
    if (!OWN_PROJECT_ID.test(key)) continue;
    const item = ensureProject(key);
    if (item.seen.volumes.has(volName)) continue;
    item.seen.volumes.add(volName);
    item.volumes++;
  }

  for (const row of networks ?? []) {
    const [id, project, rowOwner, supabase, provider = '', netName = ''] = row.split('\t');
    const resolvedName = netName || id;
    networkIndex.set(id, { id, name: resolvedName });
    networkIndex.set(resolvedName, { id, name: resolvedName });
    if (id.length >= 12) networkIndex.set(id.slice(0, 12), { id, name: resolvedName });
    const key = rowOwner === owner ? project : supabase || (provider === 'supabase' ? resolvedName.replace(/_net$/, '') : '');
    if (!OWN_PROJECT_ID.test(key)) continue;
    const item = ensureProject(key);
    if (item.seen.networks.has(id)) continue;
    item.seen.networks.add(id);
    item.networks++;
  }

  // Merge explicit test-created registrations per shard, deduplicating against provider-labeled resources.
  if (trackedByProject) {
    for (const [projectId, records] of trackedByProject.entries()) {
      if (!OWN_PROJECT_ID.test(projectId) || !records?.length) continue;
      const item = ensureProject(projectId);
      let matched = 0;
      let observed = 0;
      let cleanupEligible = 0;
      for (const rec of records) {
        if (rec.mode === 'cleanup') cleanupEligible++;
        else observed++;
        if (rec.kind === 'container') {
          const found = containerIndex.get(rec.id) ?? containerIndex.get(rec.name);
          if (!found) continue;
          matched++;
          if (item.seen.containers.has(found.id)) continue; // Deduplicate against provider!
          item.seen.containers.add(found.id);
          item.containers++;
          if (found.state === 'running') {
            if (!running.has(found.id)) running.set(found.id, new Set());
            running.get(found.id).add(item);
            for (const match of found.ports.matchAll(/:(\d+)->/g)) item.ports.add(Number(match[1]));
          }
        } else if (rec.kind === 'volume') {
          if (!volumeIndex.has(rec.name)) continue;
          matched++;
          if (item.seen.volumes.has(rec.name)) continue;
          item.seen.volumes.add(rec.name);
          item.volumes++;
        } else if (rec.kind === 'network') {
          const found = networkIndex.get(rec.id) ?? networkIndex.get(rec.name);
          if (!found) continue;
          matched++;
          if (item.seen.networks.has(found.id)) continue;
          item.seen.networks.add(found.id);
          item.networks++;
        }
      }
      item.tracking = {
        registered: records.length,
        observed,
        cleanupEligible,
        matched,
        coverage: matched === records.length ? 'complete' : 'partial',
      };
    }
  }

  if (running.size && sampleStats) {
    const rows = await sampleStats([...running.keys()]);
    for (const row of rows ?? []) {
      let parsed;
      try { parsed = JSON.parse(row); } catch { continue; }
      const { ID, CPUPerc, MemUsage } = parsed;
      const cpu = parseFloat(CPUPerc);
      const ram = memoryMiB(MemUsage);
      if (!Number.isFinite(cpu) || ram === null) continue;
      const targets = running.get(ID) ?? [...running.entries()].find(([k]) => k.startsWith(ID) || ID.startsWith(k))?.[1];
      if (!targets) continue;
      for (const item of targets) item.stats.push({ cpu, ram });
    }
    for (const targets of running.values()) {
      for (const item of targets) item.expected = (item.expected ?? 0) + 1;
    }
  }
  return projects;
}

/** Collects read-only test-created Docker resource registrations for all active runs' shards. */
export function collectTrackedResources(entries) {
  const map = new Map();
  for (const entry of entries ?? []) {
    if (!entry.runDir || !entry.data?.shards) continue;
    for (const shard of entry.data.shards) {
      if (!shard?.projectId || !Number.isInteger(shard?.index)) continue;
      const file = path.join(entry.runDir, `shard-${shard.index}`, 'docker-resources.jsonl');
      const recs = readTrackedResources(file);
      if (recs.length) map.set(shard.projectId, recs);
    }
  }
  return map;
}
