// Per-shard internal (air-gapped) Docker network and declarative sidecar services.
// Every sidecar runs least-privilege (--init, no-new-privileges, --cap-drop ALL), binds any
// published port strictly to 127.0.0.1, passes env values via child-process env (never CLI argv),
// and carries ShardStack ownership labels for atomic teardown and crash recovery.
import { execFileSync } from 'node:child_process';
import { existsSync, realpathSync } from 'node:fs';
import path from 'node:path';
import { redactSecrets } from './env.mjs';
import { OWN_PROJECT_ID } from './plan.mjs';
import { checkPortFree } from './platform.mjs';
import { run } from './proc.mjs';
import { MANAGED_LABEL, OWNER_LABEL, PROJECT_LABEL, ROOT_LABEL } from './providers/mysql.mjs';
import { ownerId } from './state.mjs';

export const SERVICE_LABEL = 'dev.shardstack.service';
export const INTERNAL_NET_LABEL = 'dev.shardstack.internal';
export const SERVICE_NAME_RE = /^[a-z0-9][a-z0-9_-]{0,31}$/;
export const CAP_NAME_RE = /^[A-Z][A-Z0-9_]{1,31}$/;
export const ALIAS_RE = /^[a-zA-Z0-9](?:[a-zA-Z0-9.-]{0,251}[a-zA-Z0-9])?$/;

const dockerSync = (args) => execFileSync('docker', args, { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] });
const tail = (text, n = 20) => String(text).trim().split('\n').slice(-n).join('\n');

export const internalNetworkOf = (shard) => `${shard.projectId}_int`;
export const serviceContainerOf = (shard, name) => `${shard.projectId}_svc_${name}`;

/** True when the config requires an air-gapped `--internal` Docker network per shard. */
export function needsInternalNetwork(config) {
  if (config?.network?.internal === true) return true;
  for (const svc of Object.values(config?.services ?? {})) {
    if (svc?.network === 'internal' || svc?.network === 'both') return true;
  }
  return false;
}

/** Names of sidecars that publish a container port on host loopback, in deterministic order. */
export function publishedServiceNames(services) {
  return Object.entries(services ?? {})
    .filter(([, svc]) => Number.isInteger(svc?.port) && svc.port > 0)
    .map(([name]) => name)
    .sort();
}

/** Allocates loopback host ports for published sidecars of one shard. */
export function layoutServicePorts(index, ports, services) {
  const names = publishedServiceNames(services);
  if (!names.length) return {};
  const base = ports.services ?? 38000;
  const stride = names.length;
  const start = base + (index - 1) * stride + 1;
  return Object.fromEntries(names.map((name, offset) => [name, start + offset]));
}

/** Inclusive [lo, hi] port range reserved for published sidecars across `maxShards`, or null. */
export function servicePortRange(ports, services, maxShards) {
  const names = publishedServiceNames(services);
  if (!names.length) return null;
  const base = ports.services ?? 38000;
  return [base + 1, base + maxShards * names.length];
}

/** Validates `network` and `services` sections of a ShardStack config. */
export function validateNetworkAndServices(c, rawUser, problems) {
  const net = c.network;
  if (net !== undefined) {
    if (net === null || typeof net !== 'object' || Array.isArray(net)) {
      problems.push('network must be an object');
    } else {
      if (net.internal !== undefined && typeof net.internal !== 'boolean') {
        problems.push('network.internal must be a boolean');
      }
      if (net.dbAlias !== undefined && (typeof net.dbAlias !== 'string' || !ALIAS_RE.test(net.dbAlias))) {
        problems.push('network.dbAlias must be a valid DNS hostname/alias');
      }
    }
  }

  const services = c.services;
  if (services === undefined) return;
  if (services === null || typeof services !== 'object' || Array.isArray(services)) {
    problems.push('services must be an object mapping service names to definitions');
    return;
  }

  const explicitInternalFalse = rawUser?.network?.internal === false;
  for (const [name, svc] of Object.entries(services)) {
    const p = `services.${name}`;
    if (!SERVICE_NAME_RE.test(name)) {
      problems.push(`${p}: service name must match /^[a-z0-9][a-z0-9_-]{0,31}$/`);
    }
    if (!svc || typeof svc !== 'object' || Array.isArray(svc)) {
      problems.push(`${p} must be an object`);
      continue;
    }
    if (typeof svc.image !== 'string' || !svc.image.trim()) {
      problems.push(`${p}.image must be a non-empty string`);
    }
    if (svc.command !== undefined && (!Array.isArray(svc.command) || svc.command.some((a) => typeof a !== 'string'))) {
      problems.push(`${p}.command must be an array of strings`);
    }
    const mode = svc.network ?? 'bridge';
    if (!['bridge', 'internal', 'both'].includes(mode)) {
      problems.push(`${p}.network must be "bridge", "internal" or "both"`);
    }
    if ((mode === 'internal' || mode === 'both') && explicitInternalFalse) {
      problems.push(`${p}.network is "${mode}", which requires network.internal not to be false`);
    }
    if (mode === 'internal' && svc.port !== undefined && svc.port !== null) {
      problems.push(`${p}.port cannot be published when ${p}.network is "internal" (use "both" for a loopback reverse proxy)`);
    }
    if (svc.aliases !== undefined) {
      if (!Array.isArray(svc.aliases) || svc.aliases.some((a) => typeof a !== 'string' || !ALIAS_RE.test(a))) {
        problems.push(`${p}.aliases must be an array of valid hostnames`);
      }
    }
    if (svc.env !== undefined) {
      if (!svc.env || typeof svc.env !== 'object' || Array.isArray(svc.env) || Object.values(svc.env).some((v) => typeof v !== 'string')) {
        problems.push(`${p}.env must map variable names to strings`);
      }
    }
    if (svc.volumes !== undefined) {
      if (!Array.isArray(svc.volumes) || svc.volumes.some((v) => typeof v !== 'string' || !v.includes(':'))) {
        problems.push(`${p}.volumes must be an array of "hostPath:containerPath[:ro|rw]" strings`);
      }
    }
    if (svc.port !== undefined && svc.port !== null) {
      if (!Number.isInteger(svc.port) || svc.port < 1 || svc.port > 65535) {
        problems.push(`${p}.port must be an integer between 1 and 65535 (or null)`);
      }
    }
    if (svc.capAdd !== undefined) {
      if (!Array.isArray(svc.capAdd) || svc.capAdd.some((cap) => typeof cap !== 'string' || !CAP_NAME_RE.test(cap))) {
        problems.push(`${p}.capAdd must be an array of Linux capability names (e.g. "NET_BIND_SERVICE")`);
      }
    }
    if (svc.tmpfs !== undefined) {
      if (!Array.isArray(svc.tmpfs) || svc.tmpfs.some((t) => typeof t !== 'string' || !t.startsWith('/'))) {
        problems.push(`${p}.tmpfs must be an array of absolute container paths`);
      }
    }
    if (svc.readOnly !== undefined && typeof svc.readOnly !== 'boolean') {
      problems.push(`${p}.readOnly must be a boolean`);
    }
    if (svc.ready !== undefined && svc.ready !== null) {
      if (typeof svc.ready !== 'object' || Array.isArray(svc.ready)) {
        problems.push(`${p}.ready must be an object or null`);
      } else {
        if (svc.ready.path !== undefined && (typeof svc.ready.path !== 'string' || !svc.ready.path.startsWith('/'))) {
          problems.push(`${p}.ready.path must start with "/"`);
        }
        if (svc.ready.path !== undefined && !(Number.isInteger(svc.port) && svc.port > 0)) {
          problems.push(`${p}.ready.path requires ${p}.port to be set`);
        }
        if (svc.ready.exec !== undefined && (!Array.isArray(svc.ready.exec) || !svc.ready.exec.length || svc.ready.exec.some((a) => typeof a !== 'string'))) {
          problems.push(`${p}.ready.exec must be a non-empty array of strings`);
        }
        if (svc.ready.timeoutSec !== undefined && (!Number.isInteger(svc.ready.timeoutSec) || svc.ready.timeoutSec < 1 || svc.ready.timeoutSec > 300)) {
          problems.push(`${p}.ready.timeoutSec must be an integer between 1 and 300`);
        }
      }
    }
  }
}

/** Builds placeholders exposed for the internal network and configured sidecar services. */
export function servicePlaceholders(shard, config) {
  const out = {
    'network.internal': needsInternalNetwork(config) ? internalNetworkOf(shard) : '',
  };
  for (const [name, svc] of Object.entries(config?.services ?? {})) {
    out[`service.${name}.container`] = serviceContainerOf(shard, name);
    const hostPort = shard.services?.[name];
    if (hostPort && svc?.port) {
      out[`service.${name}.port`] = String(hostPort);
      out[`service.${name}.url`] = `http://127.0.0.1:${hostPort}`;
    }
  }
  return out;
}

/** Resolves a volume spec `"hostPath:containerPath[:mode]"` relative to `root`. */
export function resolveVolumeMount(spec, root) {
  const parts = spec.split(':');
  if (parts.length < 2) throw new Error(`invalid volume spec: ${spec}`);
  let mode = '';
  let containerPath;
  let hostPart;
  if (parts.length >= 3 && (parts.at(-1) === 'ro' || parts.at(-1) === 'rw')) {
    mode = `:${parts.pop()}`;
  }
  containerPath = parts.pop();
  hostPart = parts.join(':');
  const resolvedHost = path.resolve(root, hostPart);
  const canonicalHost = existsSync(resolvedHost) ? realpathSync(resolvedHost) : resolvedHost;
  return `${canonicalHost}:${containerPath}${mode}`;
}

/**
 * Builds the `docker create` + optional `docker network connect` specification for a sidecar.
 * Environment values are returned separately in `envValues` so secrets never appear in CLI argv.
 */
export function buildSidecarSpec(name, svc, shard, { root, bridgeNetwork, internalNetwork, envValues = {}, owner = ownerId() }) {
  if (!OWN_PROJECT_ID.test(shard.projectId)) throw new Error(`refusing to start sidecar with foreign project id: ${shard.projectId}`);
  const containerName = serviceContainerOf(shard, name);
  const mode = svc.network ?? 'bridge';
  const primaryNetwork = mode === 'internal' ? internalNetwork : bridgeNetwork;
  const secondaryNetwork = mode === 'both' ? internalNetwork : null;
  if (!primaryNetwork) throw new Error(`sidecar "${name}" requires a Docker network (enable database.isolateNetwork or network.internal)`);

  const args = [
    'create', '--init',
    '--name', containerName,
    '--security-opt', 'no-new-privileges:true',
    '--cap-drop', 'ALL',
    ...(svc.capAdd ?? []).flatMap((cap) => ['--cap-add', cap]),
    ...(svc.readOnly ? ['--read-only'] : []),
    '--label', `${MANAGED_LABEL}=true`,
    '--label', `${OWNER_LABEL}=${owner}`,
    '--label', `${PROJECT_LABEL}=${shard.projectId}`,
    '--label', `${SERVICE_LABEL}=${name}`,
    '--label', `${ROOT_LABEL}=${root}`,
    '--network', primaryNetwork,
  ];

  // Attach DNS aliases on the primary network (for 'both', aliases also apply on the internal network below).
  const aliases = [...new Set([name, ...(svc.aliases ?? [])])];
  if (mode !== 'both') {
    for (const alias of aliases) args.push('--network-alias', alias);
  }

  const hostPort = shard.services?.[name] ?? null;
  if (svc.port && hostPort) {
    args.push('-p', `127.0.0.1:${hostPort}:${svc.port}`);
  }
  for (const tmp of svc.tmpfs ?? []) args.push('--tmpfs', tmp);
  for (const vol of svc.volumes ?? []) args.push('-v', resolveVolumeMount(vol, root));
  for (const key of Object.keys(envValues)) args.push('-e', key);

  args.push(svc.image);
  if (Array.isArray(svc.command) && svc.command.length) args.push(...svc.command);

  const connectArgs = secondaryNetwork
    ? ['network', 'connect', ...aliases.flatMap((alias) => ['--alias', alias]), secondaryNetwork, containerName]
    : null;

  return { containerName, mode, primaryNetwork, secondaryNetwork, hostPort, containerPort: svc.port ?? null, args, connectArgs, envValues };
}

/** Verifies runtime container security, strict 127.0.0.1 port publishing, and internal-only isolation. */
export function verifySidecarBinding(inspectObj, spec, shard, { owner = ownerId() } = {}) {
  const labels = inspectObj?.Config?.Labels ?? {};
  if (labels[MANAGED_LABEL] !== 'true' || labels[OWNER_LABEL] !== owner || labels[PROJECT_LABEL] !== shard.projectId) {
    throw new Error(`sidecar ${spec.containerName} has unexpected ownership labels`);
  }
  if (inspectObj?.State?.Running !== true) {
    throw new Error(`sidecar ${spec.containerName} is not running`);
  }
  const secOpts = inspectObj?.HostConfig?.SecurityOpt ?? [];
  if (!secOpts.some((opt) => String(opt).includes('no-new-privileges'))) {
    throw new Error(`sidecar ${spec.containerName} is missing no-new-privileges`);
  }
  const nets = Object.keys(inspectObj?.NetworkSettings?.Networks ?? {});
  if (spec.mode === 'internal' && (nets.length !== 1 || nets[0] !== spec.primaryNetwork)) {
    throw new Error(`internal sidecar ${spec.containerName} must be attached only to ${spec.primaryNetwork} (got: ${nets.join(', ')})`);
  }
  const ports = inspectObj?.NetworkSettings?.Ports ?? {};
  for (const [containerPort, entries] of Object.entries(ports)) {
    if (!Array.isArray(entries) || !entries.length) continue;
    for (const b of entries) {
      if (!spec.hostPort || containerPort !== `${spec.containerPort}/tcp` || b?.HostIp !== '127.0.0.1' || String(b?.HostPort) !== String(spec.hostPort)) {
        throw new Error(`unsafe port binding on sidecar ${spec.containerName} (${containerPort}): got ${b?.HostIp ?? ''}:${b?.HostPort ?? ''}`);
      }
    }
  }
}

async function waitForSidecarReady(spec, ready, { env, isAborted, secrets = [] }) {
  if (!ready) return;
  const timeoutSec = ready.timeoutSec ?? 30;
  const deadline = Date.now() + timeoutSec * 1000;
  let last = 'not ready';

  while (Date.now() < deadline) {
    if (isAborted?.()) throw new Error('run stopped');
    const state = await run('docker', ['inspect', '--format', '{{.State.Running}} {{.State.ExitCode}}', spec.containerName], { env, timeoutMs: 10000 });
    const [running, exitCode] = (state.out || '').trim().split(/\s+/);
    if (running !== 'true') {
      const logs = await run('docker', ['logs', '--tail', '25', spec.containerName], { env, timeoutMs: 10000 });
      throw new Error(`sidecar ${spec.containerName} exited (code ${exitCode}) before ready:\n${redactSecrets(tail(logs.err || logs.out, 15), secrets)}`);
    }
    if (ready.exec) {
      const probe = await run('docker', ['exec', spec.containerName, ...ready.exec], { env, timeoutMs: 10000 });
      if (probe.code === 0) return;
      last = redactSecrets(tail(probe.err || probe.out, 2), secrets) || `exec exit ${probe.code}`;
    } else if (ready.path && spec.hostPort) {
      try {
        const res = await fetch(`http://127.0.0.1:${spec.hostPort}${ready.path}`, { redirect: 'manual', signal: AbortSignal.timeout(3000) });
        if (res.status < 500) return;
        last = `HTTP ${res.status}`;
      } catch (error) {
        last = error.cause?.code ?? error.message;
      }
    } else {
      return;
    }
    await new Promise((r) => setTimeout(r, 300));
  }
  const logs = await run('docker', ['logs', '--tail', '25', spec.containerName], { env, timeoutMs: 10000 });
  throw new Error(`sidecar ${spec.containerName} did not become ready within ${timeoutSec}s (${last}):\n${redactSecrets(tail(logs.err || logs.out, 15), secrets)}`);
}

/** Creates the optional `--internal` shard network, attaches the shard DB container, and starts all configured sidecars. */
export async function startShardServices(shard, { config, values, fill, fillEnv, env, isAborted, secrets = [] }) {
  const internalNeeded = needsInternalNetwork(config);
  const serviceEntries = Object.entries(config.services ?? {});
  if (!internalNeeded && !serviceEntries.length) return;

  const owner = ownerId();
  const internalNet = internalNeeded ? internalNetworkOf(shard) : null;
  const bridgeNet = values['db.network'] || null;
  const dbContainer = values['db.container'] || null;
  const dbAlias = config.network?.dbAlias || 'db';

  try {
    if (internalNet) {
      const created = await run('docker', [
        'network', 'create', '--driver', 'bridge', '--internal',
        '--label', `${MANAGED_LABEL}=true`,
        '--label', `${OWNER_LABEL}=${owner}`,
        '--label', `${PROJECT_LABEL}=${shard.projectId}`,
        '--label', `${INTERNAL_NET_LABEL}=true`,
        '--label', `${ROOT_LABEL}=${config.root}`,
        internalNet,
      ], { env, timeoutMs: 20000 });
      if (created.code !== 0) throw new Error(`docker network create (${internalNet}) failed: ${tail(created.err || created.out, 5)}`);

      if (dbContainer) {
        const connected = await run('docker', ['network', 'connect', '--alias', dbAlias, internalNet, dbContainer], { env, timeoutMs: 20000 });
        if (connected.code !== 0) throw new Error(`docker network connect (${dbContainer} -> ${internalNet}) failed: ${tail(connected.err || connected.out, 5)}`);
      }
    }

    for (const [name, svc] of serviceEntries) {
      if (isAborted?.()) throw new Error('run stopped');
      const hostPort = shard.services?.[name] ?? null;
      if (hostPort) await checkPortFree(hostPort, '127.0.0.1');

      const filledService = {
        ...svc,
        command: Array.isArray(svc.command) ? svc.command.map((arg) => fill(arg, values)) : undefined,
        volumes: Array.isArray(svc.volumes) ? svc.volumes.map((v) => fill(v, values)) : undefined,
      };
      const envValues = svc.env ? fillEnv(svc.env, values) : {};
      const spec = buildSidecarSpec(name, filledService, shard, {
        root: config.root,
        bridgeNetwork: bridgeNet,
        internalNetwork: internalNet,
        envValues,
        owner,
      });

      const created = await run('docker', spec.args, { env: { ...env, ...spec.envValues }, timeoutMs: 5 * 60000 });
      if (created.code !== 0) throw new Error(`docker create sidecar "${name}" (${svc.image}) failed: ${tail(created.err || created.out, 10)}`);

      if (spec.connectArgs) {
        const connected = await run('docker', spec.connectArgs, { env, timeoutMs: 20000 });
        if (connected.code !== 0) throw new Error(`docker network connect sidecar "${name}" failed: ${tail(connected.err || connected.out, 5)}`);
      }

      const started = await run('docker', ['start', spec.containerName], { env, timeoutMs: 30000 });
      if (started.code !== 0) throw new Error(`docker start sidecar "${name}" failed: ${tail(started.err || started.out, 10)}`);

      const inspected = await run('docker', ['inspect', spec.containerName], { env, timeoutMs: 10000 });
      if (inspected.code !== 0) throw new Error(`docker inspect sidecar "${name}" failed: ${tail(inspected.err || inspected.out, 5)}`);
      verifySidecarBinding(JSON.parse(inspected.out)[0], spec, shard, { owner });

      await waitForSidecarReady(spec, svc.ready ?? null, { env, isAborted, secrets });
    }
  } catch (error) {
    stopShardServices(shard, owner);
    throw error;
  }
}

/** Removes all sidecar containers and internal networks created for one shard. */
export function stopShardServices(shard, owner = ownerId()) {
  if (!OWN_PROJECT_ID.test(shard.projectId)) return;
  const svcFilters = [
    '--filter', `label=${MANAGED_LABEL}=true`,
    '--filter', `label=${OWNER_LABEL}=${owner}`,
    '--filter', `label=${PROJECT_LABEL}=${shard.projectId}`,
    '--filter', `label=${SERVICE_LABEL}`,
  ];
  try {
    const ids = dockerSync(['ps', '-aq', ...svcFilters]).split(/\s+/).filter(Boolean);
    if (ids.length) dockerSync(['rm', '-f', '-v', ...ids]);
  } catch { /* best-effort */ }

  const intNet = internalNetworkOf(shard);
  try {
    const nets = dockerSync([
      'network', 'ls', '-q',
      '--filter', `label=${MANAGED_LABEL}=true`,
      '--filter', `label=${OWNER_LABEL}=${owner}`,
      '--filter', `label=${PROJECT_LABEL}=${shard.projectId}`,
      '--filter', `label=${INTERNAL_NET_LABEL}=true`,
    ]).split(/\s+/).filter(Boolean);
    if (nets.length) {
      // Disconnect any attached containers (e.g. shard DB) before removing the internal network.
      try {
        const info = JSON.parse(dockerSync(['network', 'inspect', intNet]))[0];
        for (const cid of Object.keys(info?.Containers ?? {})) {
          try { dockerSync(['network', 'disconnect', '-f', intNet, cid]); } catch { /* ignore */ }
        }
      } catch { /* ignore */ }
      dockerSync(['network', 'rm', ...nets]);
    }
  } catch { /* best-effort */ }
}
