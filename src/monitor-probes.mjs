import { readFileSync } from 'node:fs';
import { isLocalDockerEndpoint } from './checks.mjs';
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
export async function dockerSample() {
  if (isWindows) return null;
  const docker = (...args) => lines('docker', args, 4500);
  const host = process.env.DOCKER_HOST && !process.env.DOCKER_CONTEXT
    ? process.env.DOCKER_HOST : (await docker('context', 'inspect', '--format', '{{.Endpoints.docker.Host}}'))?.[0];
  if (!host || !isLocalDockerEndpoint(host)) return null;
  const labels = '{{.Label "dev.shardstack.project"}}\t{{.Label "dev.shardstack.owner"}}\t{{.Label "com.supabase.cli.project"}}';
  const [containers, volumes, networks] = await Promise.all([
    docker('ps', '-a', '--format', '{{.ID}}\t' + labels + '\t{{.State}}\t{{.Ports}}'),
    docker('volume', 'ls', '--format', '{{.Name}}\t' + labels),
    docker('network', 'ls', '--format', '{{.Name}}\t' + labels + '\t{{.Label "dev.shardstack.provider"}}'),
  ]);
  if (!containers || !volumes || !networks) return null;
  const projects = new Map();
  const running = new Map();
  for (const [kind, rows] of Object.entries({ containers, volumes, networks })) {
    for (const row of rows) {
      const [id, project, owner, supabase, state, ports] = row.split('\t');
      const key = owner === ownerId() ? project : supabase || (kind === 'networks' && state === 'supabase' ? id.replace(/_net$/, '') : '');
      if (!OWN_PROJECT_ID.test(key)) continue;
      if (!projects.has(key)) projects.set(key, { containers: 0, volumes: 0, networks: 0, stats: [], ports: new Set() });
      const item = projects.get(key);
      item[kind]++;
      if (kind === 'containers' && state === 'running') {
        running.set(id, item);
        for (const match of ports.matchAll(/:(\d+)->/g)) item.ports.add(Number(match[1]));
      }
    }
  }
  if (running.size) {
    const rows = await docker('stats', '--no-stream', '--format', '{{json .}}', ...running.keys());
    for (const row of rows ?? []) {
      const { ID, CPUPerc, MemUsage } = JSON.parse(row);
      const cpu = parseFloat(CPUPerc);
      const ram = memoryMiB(MemUsage);
      if (Number.isFinite(cpu) && ram !== null) running.get(ID)?.stats.push({ cpu, ram });
    }
    for (const item of running.values()) item.expected = (item.expected ?? 0) + 1;
  }
  return projects;
}
