// Per-shard internal (air-gapped) Docker network and declarative sidecar services.
// Every sidecar runs least-privilege (--init, no-new-privileges, --cap-drop ALL, safe cap allow-list),
// binds any published port strictly to 127.0.0.1, delivers env via a short-lived 0600 --env-file
// (never polluting host docker CLI env or CLI argv), enforces repo-bounded volumes, and carries
// ShardStack ownership labels for atomic teardown and crash recovery.
import { execFileSync } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { existsSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { redactSecrets } from './env.mjs';
import { createInternalNetwork } from './networks.mjs';
import { OWN_PROJECT_ID } from './plan.mjs';
import { abortableSleep, checkPortFree } from './platform.mjs';
import { run } from './proc.mjs';
import { MANAGED_LABEL, OWNER_LABEL, PROJECT_LABEL, ROOT_LABEL } from './providers/mysql.mjs';
import { ownerId } from './state.mjs';

export const SERVICE_LABEL = 'dev.shardstack.service';
export const INTERNAL_NET_LABEL = 'dev.shardstack.internal';
export const SERVICE_NAME_RE = /^[a-z0-9][a-z0-9_-]{0,31}$/;
export const ENV_NAME_RE = /^[A-Za-z_][A-Za-z0-9_]*$/;
export const IMAGE_REF_RE = /^[a-z0-9][a-z0-9._/:@-]{0,255}$/i;
export const ALIAS_RE = /^[a-zA-Z0-9](?:[a-zA-Z0-9.-]{0,251}[a-zA-Z0-9])?$/;
const IPV4_RE = /^\d{1,3}(?:\.\d{1,3}){3}$/;

/** Explicit allow-list of non-privileged Linux capabilities a sidecar may request via `capAdd`. */
export const SAFE_SIDECAR_CAPS = Object.freeze(new Set([
  'NET_BIND_SERVICE', 'CHOWN', 'DAC_OVERRIDE', 'FOWNER', 'SETGID', 'SETUID', 'KILL', 'AUDIT_WRITE',
]));

const dockerSync = (args, timeout = 15000) => execFileSync('docker', args, { encoding: 'utf8', timeout, stdio: ['ignore', 'pipe', 'pipe'] });
const tail = (text, n = 20) => String(text).trim().split('\n').slice(-n).join('\n');

export const internalNetworkOf = (shard) => `${shard.projectId}_int`;
export const serviceContainerOf = (shard, name) => `${shard.projectId}_svc_${name}`;

function canonical(p) {
  try { return realpathSync(p); } catch { return path.resolve(p); }
}

function isContainedIn(childPath, parentPath) {
  const rel = path.relative(canonical(parentPath), canonical(childPath));
  return rel === '' || (!rel.startsWith(`..${path.sep}`) && rel !== '..' && !path.isAbsolute(rel));
}

function isLoopbackOrIp(alias) {
  const low = String(alias).trim().toLowerCase();
  if (!low || low === 'localhost' || low.endsWith('.localhost') || low === 'broadcasthost') return true;
  return IPV4_RE.test(low) || low.includes(':');
}

function isForbiddenDbAlias(alias, allowHosts = []) {
  if (isLoopbackOrIp(alias)) return true;
  const low = String(alias).trim().toLowerCase();
  const normalizedAllowed = new Set((allowHosts ?? []).map((h) => String(h).trim().toLowerCase().replace(/^\[|\]$/g, '')));
  return normalizedAllowed.has(low);
}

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

/** Parses and validates a volume spec `"hostPath:containerPath[:ro|rw]"` structurally. */
export function parseVolumeSpec(spec) {
  if (typeof spec !== 'string' || !spec.includes(':')) throw new Error(`invalid volume spec: ${spec}`);
  const parts = spec.split(':');
  let mode = null;
  if (parts.length >= 3) {
    const maybeMode = parts.at(-1);
    if (maybeMode === 'ro' || maybeMode === 'rw') {
      mode = parts.pop();
    } else if (!maybeMode.startsWith('/')) {
      throw new Error(`unsupported volume mount mode "${maybeMode}" (only "ro" and "rw" are allowed)`);
    }
  }
  const containerPath = parts.pop();
  const hostPath = parts.join(':');
  if (!hostPath || !containerPath || !containerPath.startsWith('/')) {
    throw new Error(`volume spec "${spec}" must use "hostPath:/absoluteContainerPath[:ro|rw]"`);
  }
  if (/docker\.sock/i.test(hostPath) || /docker\.sock/i.test(containerPath)) {
    throw new Error(`mounting Docker sockets (${spec}) into a shard sidecar is forbidden`);
  }
  return { hostPath, containerPath, mode };
}

/** Resolves a volume spec relative to `root`, enforcing repository-root containment. */
export function resolveVolumeMount(spec, root) {
  const { hostPath, containerPath, mode } = parseVolumeSpec(spec);
  const resolvedHost = path.resolve(root, hostPath);
  const canonicalHost = existsSync(resolvedHost) ? realpathSync(resolvedHost) : resolvedHost;
  if (!isContainedIn(canonicalHost, root)) {
    throw new Error(`volume host path "${hostPath}" escapes repository root`);
  }
  return `${canonicalHost}:${containerPath}${mode ? `:${mode}` : ''}`;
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
      if (net.dbAlias !== undefined) {
        if (typeof net.dbAlias !== 'string' || !ALIAS_RE.test(net.dbAlias) || isForbiddenDbAlias(net.dbAlias, c.safety?.allowHosts)) {
          problems.push('network.dbAlias must be a non-loopback DNS alias (IP literals and localhost are forbidden)');
        }
      }
      if (net.poolCapacity !== undefined && net.poolCapacity !== null) {
        if (!Number.isInteger(net.poolCapacity) || net.poolCapacity < 1 || net.poolCapacity > 4096) {
          problems.push('network.poolCapacity must be an integer between 1 and 4096 (or null)');
        }
      }
      if (net.reuse !== undefined && typeof net.reuse !== 'boolean') {
        problems.push('network.reuse must be a boolean');
      }
      if (net.subnetPool !== undefined && net.subnetPool !== null) {
        if (typeof net.subnetPool !== 'object' || Array.isArray(net.subnetPool)) {
          problems.push('network.subnetPool must be an object with { base, size? } or null');
        } else {
          const m = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})\/(\d{1,2})$/.exec(String(net.subnetPool.base ?? '').trim());
          const octets = m ? m.slice(1, 5).map(Number) : null;
          const prefix = m ? Number(m[5]) : -1;
          const size = net.subnetPool.size === undefined ? 24 : Number(net.subnetPool.size);
          if (!m || octets.some((o) => o > 255) || prefix < 0 || prefix > 30) {
            problems.push('network.subnetPool.base must be a valid IPv4 CIDR block (e.g. "10.220.0.0/16")');
          } else if (!Number.isInteger(size) || size < prefix || size > 30 || size - prefix > 16) {
            problems.push('network.subnetPool.size must be an integer between the base prefix and 30');
          }
        }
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
    if (typeof svc.image !== 'string' || !IMAGE_REF_RE.test(svc.image.trim()) || svc.image.trim().startsWith('-')) {
      problems.push(`${p}.image must be a valid Docker image reference`);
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
      if (!Array.isArray(svc.aliases) || svc.aliases.some((a) => typeof a !== 'string' || !ALIAS_RE.test(a) || isLoopbackOrIp(a))) {
        problems.push(`${p}.aliases must be an array of valid non-loopback hostnames`);
      }
    }
    if (svc.env !== undefined) {
      if (!svc.env || typeof svc.env !== 'object' || Array.isArray(svc.env)) {
        problems.push(`${p}.env must map variable names to strings`);
      } else {
        for (const [k, v] of Object.entries(svc.env)) {
          if (!ENV_NAME_RE.test(k)) problems.push(`${p}.env key "${k}" is not a valid environment variable name`);
          if (typeof v !== 'string') problems.push(`${p}.env.${k} must be a string`);
          else if (/[\r\n\0]/.test(v)) problems.push(`${p}.env.${k} must not contain newlines or NUL bytes`);
        }
      }
    }
    if (svc.volumes !== undefined) {
      if (!Array.isArray(svc.volumes)) {
        problems.push(`${p}.volumes must be an array of "hostPath:containerPath[:ro|rw]" strings`);
      } else {
        for (const vol of svc.volumes) {
          try { parseVolumeSpec(vol); }
          catch (err) { problems.push(`${p}.volumes: ${err.message}`); }
        }
      }
    }
    if (svc.port !== undefined && svc.port !== null) {
      if (!Number.isInteger(svc.port) || svc.port < 1 || svc.port > 65535) {
        problems.push(`${p}.port must be an integer between 1 and 65535 (or null)`);
      }
    }
    if (svc.capAdd !== undefined) {
      if (!Array.isArray(svc.capAdd) || svc.capAdd.some((cap) => typeof cap !== 'string' || !SAFE_SIDECAR_CAPS.has(cap))) {
        problems.push(`${p}.capAdd may only include allowed capabilities: ${[...SAFE_SIDECAR_CAPS].join(', ')}`);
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

/**
 * Builds the `docker create` + optional `docker network connect` specification for a sidecar.
 * Environment values are delivered via a short-lived `0600` `--env-file` so values never appear
 * in CLI argv AND can never override host Docker CLI variables (`DOCKER_HOST`, `PATH`, `LD_PRELOAD`).
 */
export function buildSidecarSpec(name, svc, shard, { root, bridgeNetwork, internalNetwork, envFile = null, owner = ownerId() }) {
  if (!OWN_PROJECT_ID.test(shard.projectId)) throw new Error(`refusing to start sidecar with foreign project id: ${shard.projectId}`);
  const image = String(svc.image ?? '').trim();
  if (!IMAGE_REF_RE.test(image) || image.startsWith('-')) throw new Error(`invalid sidecar image reference: ${image}`);
  const containerName = serviceContainerOf(shard, name);
  const mode = svc.network ?? 'bridge';
  const primaryNetwork = mode === 'internal' ? internalNetwork : bridgeNetwork;
  const secondaryNetwork = mode === 'both' ? internalNetwork : null;
  if (!primaryNetwork) throw new Error(`sidecar "${name}" requires a Docker network (enable database.isolateNetwork or network.internal)`);

  for (const cap of svc.capAdd ?? []) {
    if (!SAFE_SIDECAR_CAPS.has(cap)) throw new Error(`disallowed capability "${cap}" on sidecar "${name}"`);
  }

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
  if (envFile) args.push('--env-file', envFile);

  args.push(image);
  if (Array.isArray(svc.command) && svc.command.length) args.push(...svc.command);

  const connectArgs = secondaryNetwork
    ? ['network', 'connect', ...aliases.flatMap((alias) => ['--alias', alias]), secondaryNetwork, containerName]
    : null;

  return { containerName, mode, primaryNetwork, secondaryNetwork, hostPort, containerPort: svc.port ?? null, args, connectArgs };
}

/**
 * Verifies container security settings (no privileged mode, CapDrop ALL, allowed CapAdd,
 * no-new-privileges), exact network membership, actual `Internal: true` property of the internal
 * network, and strict `127.0.0.1:<hostPort>` port publishing.
 */
export function verifySidecarBinding(inspectObj, spec, shard, { owner = ownerId(), requireRunning = true, internalNetworkInspect = null } = {}) {
  const labels = inspectObj?.Config?.Labels ?? {};
  if (labels[MANAGED_LABEL] !== 'true' || labels[OWNER_LABEL] !== owner || labels[PROJECT_LABEL] !== shard.projectId) {
    throw new Error(`sidecar ${spec.containerName} has unexpected ownership labels`);
  }
  if (requireRunning && inspectObj?.State?.Running !== true) {
    throw new Error(`sidecar ${spec.containerName} is not running`);
  }
  const hostCfg = inspectObj?.HostConfig ?? {};
  if (hostCfg.Privileged === true) {
    throw new Error(`sidecar ${spec.containerName} must not run in privileged mode`);
  }
  const secOpts = hostCfg.SecurityOpt ?? [];
  if (!secOpts.some((opt) => String(opt).includes('no-new-privileges'))) {
    throw new Error(`sidecar ${spec.containerName} is missing no-new-privileges`);
  }
  const capDrop = hostCfg.CapDrop ?? [];
  if (!capDrop.some((c) => String(c).toUpperCase() === 'ALL')) {
    throw new Error(`sidecar ${spec.containerName} must drop ALL capabilities`);
  }
  for (const cap of hostCfg.CapAdd ?? []) {
    if (!SAFE_SIDECAR_CAPS.has(String(cap).toUpperCase())) {
      throw new Error(`sidecar ${spec.containerName} has disallowed capability ${cap}`);
    }
  }

  const nets = Object.keys(inspectObj?.NetworkSettings?.Networks ?? {});
  const expectedNets = spec.mode === 'both'
    ? [spec.primaryNetwork, spec.secondaryNetwork].filter(Boolean).sort()
    : [spec.primaryNetwork];
  const actualNets = [...nets].sort();
  if (actualNets.length !== expectedNets.length || actualNets.some((n, i) => n !== expectedNets[i])) {
    throw new Error(`sidecar ${spec.containerName} networks mismatch: expected [${expectedNets.join(', ')}], got [${actualNets.join(', ')}]`);
  }
  if ((spec.mode === 'internal' || spec.mode === 'both') && internalNetworkInspect && internalNetworkInspect.Internal !== true) {
    throw new Error(`network ${internalNetworkInspect.Name ?? spec.secondaryNetwork ?? spec.primaryNetwork} is not an internal air-gapped Docker network`);
  }

  if (requireRunning) {
    const ports = inspectObj?.NetworkSettings?.Ports ?? {};
    const expectedKey = spec.hostPort ? `${spec.containerPort}/tcp` : null;
    if (expectedKey) {
      const bindings = ports[expectedKey];
      if (!Array.isArray(bindings) || !bindings.length) {
        throw new Error(`sidecar ${spec.containerName} is missing expected loopback binding for ${expectedKey}`);
      }
    }
    for (const [containerPort, entries] of Object.entries(ports)) {
      if (!Array.isArray(entries) || !entries.length) continue;
      for (const b of entries) {
        if (!expectedKey || containerPort !== expectedKey || b?.HostIp !== '127.0.0.1' || String(b?.HostPort) !== String(spec.hostPort)) {
          throw new Error(`unsafe port binding on sidecar ${spec.containerName} (${containerPort}): got ${b?.HostIp ?? ''}:${b?.HostPort ?? ''}`);
        }
      }
    }
  }
}

async function waitForSidecarReady(spec, ready, { env, isAborted, signal = null, secrets = [] }) {
  if (!ready) return;
  const timeoutSec = ready.timeoutSec ?? 30;
  const deadline = Date.now() + timeoutSec * 1000;
  let last = 'not ready';

  while (Date.now() < deadline) {
    if (signal?.aborted || isAborted?.()) throw new Error('run stopped');
    const state = await run('docker', ['inspect', '--format', '{{.State.Running}} {{.State.ExitCode}}', spec.containerName], { env, timeoutMs: 10000, signal });
    if (state.aborted || signal?.aborted || isAborted?.()) throw new Error('run stopped');
    const [running, exitCode] = (state.out || '').trim().split(/\s+/);
    if (running !== 'true') {
      const logs = await run('docker', ['logs', '--tail', '25', spec.containerName], { env, timeoutMs: 10000 });
      throw new Error(`sidecar ${spec.containerName} exited (code ${exitCode}) before ready:\n${redactSecrets(tail(logs.err || logs.out, 15), secrets)}`);
    }
    if (ready.exec) {
      const probe = await run('docker', ['exec', spec.containerName, ...ready.exec], { env, timeoutMs: 10000, signal });
      if (probe.aborted || signal?.aborted || isAborted?.()) throw new Error('run stopped');
      if (probe.code === 0) return;
      last = redactSecrets(tail(probe.err || probe.out, 2), secrets) || `exec exit ${probe.code}`;
    } else if (ready.path && spec.hostPort) {
      try {
        const fetchSignal = signal ? AbortSignal.any([signal, AbortSignal.timeout(3000)]) : AbortSignal.timeout(3000);
        const res = await fetch(`http://127.0.0.1:${spec.hostPort}${ready.path}`, { redirect: 'manual', signal: fetchSignal });
        if (signal?.aborted || isAborted?.()) throw new Error('run stopped');
        if (res.status < 500) return;
        last = `HTTP ${res.status}`;
      } catch (error) {
        if (signal?.aborted || isAborted?.()) throw new Error('run stopped');
        last = error.cause?.code ?? error.message;
      }
    } else {
      return;
    }
    if (!(await abortableSleep(300, signal))) throw new Error('run stopped');
  }
  const logs = await run('docker', ['logs', '--tail', '25', spec.containerName], { env, timeoutMs: 10000 });
  throw new Error(`sidecar ${spec.containerName} did not become ready within ${timeoutSec}s (${last}):\n${redactSecrets(tail(logs.err || logs.out, 15), secrets)}`);
}

function writeTempEnvFile(envValues) {
  const keys = Object.keys(envValues ?? {});
  if (!keys.length) return null;
  const lines = [];
  for (const k of keys) {
    if (!ENV_NAME_RE.test(k)) throw new Error(`invalid sidecar env name: ${k}`);
    const v = String(envValues[k]);
    if (/[\r\n\0]/.test(v)) throw new Error(`sidecar env value for ${k} must not contain newlines or NUL bytes`);
    lines.push(`${k}=${v}`);
  }
  const file = path.join(os.tmpdir(), `shardstack-env-${process.pid}-${randomBytes(6).toString('hex')}.env`);
  writeFileSync(file, `${lines.join('\n')}\n`, { mode: 0o600 });
  return file;
}

/** Creates the optional `--internal` shard network, attaches the shard DB container, and starts all configured sidecars. */
export async function startShardServices(shard, { config, values, fill, fillEnv, env, isAborted, signal = null, secrets = [], preallocatedNetworks = null }) {
  const internalNeeded = needsInternalNetwork(config);
  const serviceEntries = Object.entries(config.services ?? {});
  if (!internalNeeded && !serviceEntries.length) return;

  const checkAbort = () => { if (signal?.aborted || isAborted?.()) throw new Error('run stopped'); };
  const owner = ownerId();
  const internalNet = internalNeeded ? internalNetworkOf(shard) : null;
  const bridgeNet = values['db.network'] || null;
  const dbContainer = values['db.container'] || null;
  const dbAlias = config.network?.dbAlias || 'db';
  let internalNetworkInspect = null;

  try {
    checkAbort();
    if (internalNet) {
      if (!preallocatedNetworks?.has(internalNet)) {
        let dockerVersion = null;
        try {
          const ver = await run('docker', ['info', '--format', '{{.ServerVersion}}'], { env, timeoutMs: 10000, signal });
          if (ver.code === 0) dockerVersion = ver.out.trim();
        } catch { /* unknown version -> isolated gateway with automatic fallback */ }
        await createInternalNetwork(internalNet, shard, {
          root: config.root,
          env,
          owner,
          dockerVersion,
          signal,
        });
      }

      const netCheck = await run('docker', ['network', 'inspect', internalNet], { env, timeoutMs: 10000, signal });
      if (netCheck.aborted) throw new Error('run stopped');
      if (netCheck.code !== 0) throw new Error(`docker network inspect (${internalNet}) failed`);
      internalNetworkInspect = JSON.parse(netCheck.out)[0];
      if (internalNetworkInspect?.Internal !== true) {
        throw new Error(`created network ${internalNet} does not have Internal=true`);
      }

      if (dbContainer) {
        const connected = await run('docker', ['network', 'connect', '--alias', dbAlias, internalNet, dbContainer], { env, timeoutMs: 20000, signal });
        if (connected.aborted) throw new Error('run stopped');
        if (connected.code !== 0) throw new Error(`docker network connect (${dbContainer} -> ${internalNet}) failed: ${tail(connected.err || connected.out, 5)}`);
      }
    }

    for (const [name, svc] of serviceEntries) {
      checkAbort();
      const hostPort = shard.services?.[name] ?? null;
      if (hostPort) await checkPortFree(hostPort, '127.0.0.1');
      checkAbort();

      const filledService = {
        ...svc,
        command: Array.isArray(svc.command) ? svc.command.map((arg) => fill(arg, values)) : undefined,
        volumes: Array.isArray(svc.volumes) ? svc.volumes.map((v) => fill(v, values)) : undefined,
      };
      const envValues = svc.env ? fillEnv(svc.env, values) : {};
      const envFile = writeTempEnvFile(envValues);
      let spec;
      try {
        spec = buildSidecarSpec(name, filledService, shard, {
          root: config.root,
          bridgeNetwork: bridgeNet,
          internalNetwork: internalNet,
          envFile,
          owner,
        });

        const created = await run('docker', spec.args, { env, timeoutMs: 5 * 60000, signal });
        if (created.aborted) throw new Error('run stopped');
        if (created.code !== 0) throw new Error(`docker create sidecar "${name}" (${svc.image}) failed: ${redactSecrets(tail(created.err || created.out, 10), secrets)}`);
      } finally {
        if (envFile) rmSync(envFile, { force: true });
      }

      if (spec.connectArgs) {
        const connected = await run('docker', spec.connectArgs, { env, timeoutMs: 20000, signal });
        if (connected.aborted) throw new Error('run stopped');
        if (connected.code !== 0) throw new Error(`docker network connect sidecar "${name}" failed: ${tail(connected.err || connected.out, 5)}`);
      }

      // Verify effective security settings and network attachments BEFORE starting the container.
      const preInspect = await run('docker', ['inspect', spec.containerName], { env, timeoutMs: 10000, signal });
      if (preInspect.aborted) throw new Error('run stopped');
      if (preInspect.code !== 0) throw new Error(`docker inspect sidecar "${name}" failed: ${tail(preInspect.err || preInspect.out, 5)}`);
      verifySidecarBinding(JSON.parse(preInspect.out)[0], spec, shard, { owner, requireRunning: false, internalNetworkInspect });

      const started = await run('docker', ['start', spec.containerName], { env, timeoutMs: 30000, signal });
      if (started.aborted) throw new Error('run stopped');
      if (started.code !== 0) throw new Error(`docker start sidecar "${name}" failed: ${redactSecrets(tail(started.err || started.out, 10), secrets)}`);

      const postInspect = await run('docker', ['inspect', spec.containerName], { env, timeoutMs: 10000, signal });
      if (postInspect.aborted) throw new Error('run stopped');
      if (postInspect.code !== 0) throw new Error(`docker inspect sidecar "${name}" failed: ${tail(postInspect.err || postInspect.out, 5)}`);
      verifySidecarBinding(JSON.parse(postInspect.out)[0], spec, shard, { owner, requireRunning: true, internalNetworkInspect });

      await waitForSidecarReady(spec, svc.ready ?? null, { env, isAborted, signal, secrets });
    }
  } catch (error) {
    stopShardServices(shard, owner);
    throw new Error(redactSecrets(error.message, secrets));
  }
}

/** Removes all sidecar containers and internal networks created for one shard; returns any real errors. */
export function stopShardServices(shard, owner = ownerId()) {
  const errors = [];
  if (!OWN_PROJECT_ID.test(shard.projectId)) return errors;
  const ignoreNotFound = (msg) => /not found|no such/i.test(msg);

  const svcFilters = [
    '--filter', `label=${MANAGED_LABEL}=true`,
    '--filter', `label=${OWNER_LABEL}=${owner}`,
    '--filter', `label=${PROJECT_LABEL}=${shard.projectId}`,
    '--filter', `label=${SERVICE_LABEL}`,
  ];
  try {
    const ids = dockerSync(['ps', '-aq', ...svcFilters]).split(/\s+/).filter(Boolean);
    for (const id of ids) {
      try { dockerSync(['rm', '-f', '-v', id]); }
      catch (error) {
        const msg = tail(error.stderr ?? error.message, 2);
        if (!ignoreNotFound(msg)) errors.push(`sidecar rm ${id}: ${msg}`);
      }
    }
  } catch (error) {
    errors.push(`sidecar ps: ${tail(error.stderr ?? error.message, 2)}`);
  }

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
      try {
        const info = JSON.parse(dockerSync(['network', 'inspect', intNet]))[0];
        for (const cid of Object.keys(info?.Containers ?? {})) {
          // Only disconnect containers owned by this exact shard project.
          try {
            const c = JSON.parse(dockerSync(['inspect', cid]))[0];
            const labels = c?.Config?.Labels ?? {};
            const ownedByShard = labels[PROJECT_LABEL] === shard.projectId || labels['com.supabase.cli.project'] === shard.projectId;
            if (ownedByShard) dockerSync(['network', 'disconnect', '-f', intNet, cid]);
          } catch (error) {
            const msg = tail(error.stderr ?? error.message, 2);
            if (!ignoreNotFound(msg)) errors.push(`network disconnect ${cid}: ${msg}`);
          }
        }
      } catch (error) {
        const msg = tail(error.stderr ?? error.message, 2);
        if (!ignoreNotFound(msg)) errors.push(`network inspect ${intNet}: ${msg}`);
      }
      for (const n of nets) {
        try { dockerSync(['network', 'rm', n]); }
        catch (error) {
          const msg = tail(error.stderr ?? error.message, 2);
          if (!ignoreNotFound(msg)) errors.push(`network rm ${n}: ${msg}`);
        }
      }
    }
  } catch (error) {
    errors.push(`internal network ls: ${tail(error.stderr ?? error.message, 2)}`);
  }
  return errors;
}
