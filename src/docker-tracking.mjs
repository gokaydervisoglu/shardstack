// Explicit tracking of test-created Docker resources with strict observe-only vs opt-in cleanup
// boundaries (#30). Builds on #16 (private owner + engine proof) and #18 (strict cleanup reporting):
//   - Observe-only registrations contribute to monitor metrics and are NEVER deleted.
//   - Unregistered and foreign resources are NEVER touched.
//   - Opt-in cleanup requires BOTH `dockerTracking.allowCleanup: true` in config AND `mode: 'cleanup'`
//     on the registration, plus live `docker inspect` verification of immutable ID/timestamp or
//     ShardStack ownership labels before removal. Shared networks with foreign containers are never deleted.
import { execFileSync } from 'node:child_process';
import { appendFileSync, existsSync, lstatSync, mkdirSync, readdirSync, readFileSync, rmSync } from 'node:fs';
import path from 'node:path';
import { OWN_PROJECT_ID, runIdOfProject } from './plan.mjs';
import { isProcessAlive, processStartTime } from './platform.mjs';
import { MANAGED_LABEL, OWNER_LABEL, PROJECT_LABEL } from './providers/mysql.mjs';
import { ownerId, registryDir } from './state.mjs';

export const TRACK_FILE_ENV = 'SHARDSTACK_DOCKER_TRACK_FILE';
export const TRACK_CLEANUP_ENV = 'SHARDSTACK_DOCKER_TRACK_CLEANUP';
export const TRACK_PROJECT_ENV = 'SHARDSTACK_PROJECT_ID';
export const TRACK_OWNER_FILE_ENV = 'SHARDSTACK_DOCKER_TRACK_OWNER_FILE';

const VALID_KINDS = new Set(['container', 'network', 'volume']);
const VALID_MODES = new Set(['observe', 'cleanup']);
const SAFE_ID_RE = /^[a-zA-Z0-9][a-zA-Z0-9_.:/-]{0,255}$/;
const tail = (text, n = 2) => String(text ?? '').trim().split('\n').slice(-n).join('\n');

const defaultDockerExec = (args, timeout = 15000) => execFileSync('docker', args, { encoding: 'utf8', timeout, stdio: ['ignore', 'pipe', 'pipe'] });

function currentEngineId(exec = defaultDockerExec) {
  try {
    const id = exec(['info', '--format', '{{.ID}}']).trim();
    return id && id !== '<no value>' ? id : null;
  } catch {
    return null;
  }
}

function privatePath(file, isDir) {
  try {
    const st = lstatSync(file);
    return (isDir ? st.isDirectory() : st.isFile()) &&
      (typeof process.getuid !== 'function' || (st.uid === process.getuid() && !(st.mode & 0o077)));
  } catch {
    return false;
  }
}

/** Private per-user directory holding durable crash-recovery claims for opt-in tracked cleanup. */
export const trackedRegistryDir = (baseDir = registryDir()) => path.join(baseDir, 'tracked');
export const trackedOwnerFile = (projectId, baseDir = registryDir()) => path.join(trackedRegistryDir(baseDir), `${projectId}.jsonl`);

/**
 * Inspects a live Docker resource (`container`, `network`, or `volume`) to capture its immutable
 * ID and creation timestamp at registration time so later name reuse cannot fool cleanup.
 */
export function inspectDockerIdentity(kind, target, dockerExec = defaultDockerExec) {
  if (!VALID_KINDS.has(kind) || !SAFE_ID_RE.test(String(target ?? ''))) return null;
  try {
    const typeFlag = kind === 'container' ? 'container' : kind === 'network' ? 'network' : 'volume';
    const raw = dockerExec(['inspect', '--type', typeFlag, target]);
    const list = JSON.parse(raw);
    const obj = Array.isArray(list) ? list[0] : list;
    if (!obj || typeof obj !== 'object') return null;
    if (kind === 'volume') {
      return {
        id: obj.Name ?? target,
        name: obj.Name ?? target,
        createdAt: obj.CreatedAt ?? null,
        labels: obj.Labels ?? {},
      };
    }
    return {
      id: obj.Id ?? target,
      name: String(obj.Name ?? target).replace(/^\//, ''),
      createdAt: obj.Created ?? null,
      labels: obj.Config?.Labels ?? obj.Labels ?? {},
    };
  } catch {
    return null;
  }
}

/**
 * Registers a test-created Docker resource (`container`, `network`, or `volume`) with the active
 * shard so ShardStack Monitor includes it in metrics and (only when opted in) teardown/clean can
 * safely remove it. Never records credentials or container environment variables.
 */
export function trackDockerResource(resource, {
  file = process.env[TRACK_FILE_ENV],
  ownerFile = process.env[TRACK_OWNER_FILE_ENV],
  allowCleanup = process.env[TRACK_CLEANUP_ENV] === '1',
  runId = process.env.SHARDSTACK_RUN_ID ?? null,
  shard = Number(process.env.SHARDSTACK_SHARD_INDEX) || null,
  projectId = process.env[TRACK_PROJECT_ENV] ?? (runId && shard ? `ss_${runId}_${shard}` : null),
  owner = ownerId(),
  dockerExec = defaultDockerExec,
  captureIdentity = true,
} = {}) {
  const kind = resource?.kind;
  const target = String(resource?.id ?? resource?.name ?? '').trim();
  const mode = resource?.mode ?? 'observe';
  if (!VALID_KINDS.has(kind)) throw new Error(`trackDockerResource: invalid kind "${kind}" (expected container, network, or volume)`);
  if (!SAFE_ID_RE.test(target)) throw new Error(`trackDockerResource: invalid Docker resource id/name "${target}"`);
  if (!VALID_MODES.has(mode)) throw new Error(`trackDockerResource: invalid mode "${mode}" (expected observe or cleanup)`);

  let immutableId = typeof resource?.id === 'string' && SAFE_ID_RE.test(resource.id.trim()) ? resource.id.trim() : null;
  let name = typeof resource?.name === 'string' && SAFE_ID_RE.test(resource.name.trim()) ? resource.name.trim() : null;
  let createdAt = typeof resource?.createdAt === 'string' && resource.createdAt.trim() ? resource.createdAt.trim() : null;
  let engine = typeof resource?.engine === 'string' && resource.engine.trim() ? resource.engine.trim() : null;

  if (captureIdentity && (!immutableId || !createdAt || !engine)) {
    const info = inspectDockerIdentity(kind, target, dockerExec);
    if (info) {
      immutableId = info.id;
      name ??= info.name;
      createdAt ??= info.createdAt;
    }
    engine ??= currentEngineId(dockerExec);
  }

  const record = {
    schemaVersion: 1,
    kind,
    id: immutableId ?? target,
    name: name ?? target,
    createdAt,
    engine,
    mode,
    runId,
    shard,
    projectId,
    owner,
    pid: process.pid,
    processStart: processStartTime(process.pid),
    registeredAt: new Date().toISOString(),
  };

  if (file) {
    mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
    appendFileSync(file, `${JSON.stringify(record)}\n`, { mode: 0o600 });
  }
  if (mode === 'cleanup' && allowCleanup && ownerFile && projectId && OWN_PROJECT_ID.test(projectId)) {
    mkdirSync(path.dirname(ownerFile), { recursive: true, mode: 0o700 });
    appendFileSync(ownerFile, `${JSON.stringify(record)}\n`, { mode: 0o600 });
  }
  return record;
}

/**
 * Reads and deduplicates tracked Docker resource records from a JSONL file.
 * Strictly read-only; tolerates missing files and malformed lines cleanly.
 */
export function readTrackedResources(file) {
  if (!file || !existsSync(file)) return [];
  let raw;
  try { raw = readFileSync(file, 'utf8'); } catch { return []; }
  const dedup = new Map();
  for (const line of raw.split(/\r?\n/)) {
    const trimmed = line.trim();
    if (!trimmed) continue;
    let rec;
    try { rec = JSON.parse(trimmed); } catch { continue; }
    if (!rec || typeof rec !== 'object') continue;
    if (!VALID_KINDS.has(rec.kind) || !VALID_MODES.has(rec.mode ?? 'observe')) continue;
    const id = typeof rec.id === 'string' && SAFE_ID_RE.test(rec.id) ? rec.id : null;
    const name = typeof rec.name === 'string' && SAFE_ID_RE.test(rec.name) ? rec.name : null;
    if (!id && !name) continue;
    const key = `${rec.kind}:${id ?? name}`;
    const existing = dedup.get(key);
    const normalized = {
      kind: rec.kind,
      id: id ?? name,
      name: name ?? id,
      createdAt: typeof rec.createdAt === 'string' ? rec.createdAt : null,
      engine: typeof rec.engine === 'string' ? rec.engine : null,
      mode: rec.mode ?? 'observe',
      runId: typeof rec.runId === 'string' ? rec.runId : null,
      shard: Number.isInteger(rec.shard) ? rec.shard : null,
      projectId: typeof rec.projectId === 'string' ? rec.projectId : null,
      owner: typeof rec.owner === 'string' ? rec.owner : null,
      pid: Number.isInteger(rec.pid) ? rec.pid : null,
      processStart: typeof rec.processStart === 'string' ? rec.processStart : null,
    };
    if (!existing) {
      dedup.set(key, normalized);
    } else {
      // Preserve strongest verified identity and opt-in cleanup intent if registered twice.
      dedup.set(key, {
        ...existing,
        ...normalized,
        createdAt: normalized.createdAt ?? existing.createdAt,
        engine: normalized.engine ?? existing.engine,
        mode: existing.mode === 'cleanup' || normalized.mode === 'cleanup' ? 'cleanup' : 'observe',
      });
    }
  }
  return [...dedup.values()];
}

function hasShardLabels(labels, owner, projectId) {
  return Boolean(
    labels &&
    labels[MANAGED_LABEL] === 'true' &&
    labels[OWNER_LABEL] === owner &&
    labels[PROJECT_LABEL] === projectId,
  );
}

function idMatches(recordId, liveId, liveName) {
  if (!recordId) return false;
  if (liveId && (liveId === recordId || (recordId.length >= 12 && liveId.startsWith(recordId)))) return true;
  if (liveName && liveName === recordId) return true;
  return false;
}

/**
 * Verifies identity and trusted ownership of each opt-in `mode: 'cleanup'` tracked resource and
 * removes them in safe 3-phase order (containers -> volumes -> networks).
 * - Observe-only records are NEVER deleted.
 * - Unverified, foreign, reused-name, or shared-network resources are NEVER deleted.
 */
export function cleanupTrackedResources(records, {
  projectId,
  owner = ownerId(),
  engine = undefined,
  allowCleanup = false,
  dockerExec = defaultDockerExec,
} = {}) {
  const removed = { containers: 0, volumes: 0, networks: 0 };
  const errors = [];
  let skippedObserve = 0;
  let skippedUnverified = 0;

  if (!Array.isArray(records) || !records.length) {
    return { removed, skippedObserve, skippedUnverified, errors };
  }
  if (!allowCleanup) {
    skippedObserve = records.length;
    return { removed, skippedObserve, skippedUnverified, errors };
  }
  if (!OWN_PROJECT_ID.test(String(projectId ?? ''))) {
    return { removed, skippedObserve, skippedUnverified: records.length, errors: ['refusing tracked cleanup with foreign project id'] };
  }

  const liveEngine = engine !== undefined ? engine : currentEngineId(dockerExec);
  const cleanupCandidates = [];
  for (const rec of records) {
    if (rec.mode !== 'cleanup') { skippedObserve++; continue; }
    if (rec.owner && rec.owner !== owner) {
      skippedUnverified++;
      errors.push(`skipping tracked ${rec.kind} ${rec.name}: owner mismatch`);
      continue;
    }
    if (rec.projectId && rec.projectId !== projectId) {
      skippedUnverified++;
      errors.push(`skipping tracked ${rec.kind} ${rec.name}: project mismatch`);
      continue;
    }
    if (rec.engine && liveEngine && rec.engine !== liveEngine) {
      skippedUnverified++;
      errors.push(`skipping tracked ${rec.kind} ${rec.name}: Docker engine mismatch`);
      continue;
    }
    cleanupCandidates.push(rec);
  }

  if (!cleanupCandidates.length) return { removed, skippedObserve, skippedUnverified, errors };

  const ignoreNotFound = (msg) => /not found|no such/i.test(String(msg ?? ''));
  const inspectLive = (kind, target) => {
    try {
      const raw = dockerExec(['inspect', '--type', kind, target]);
      const list = JSON.parse(raw);
      return { exists: true, obj: Array.isArray(list) ? list[0] : list };
    } catch (error) {
      const msg = tail(error.stderr ?? error.message, 2);
      if (ignoreNotFound(msg)) return { exists: false, obj: null };
      return { exists: null, obj: null, error: msg };
    }
  };

  const verifiedContainers = new Set();
  const verifyOwnership = (rec, obj) => {
    const liveId = rec.kind === 'volume' ? obj?.Name : obj?.Id;
    const liveName = String(obj?.Name ?? '').replace(/^\//, '');
    const liveCreated = rec.kind === 'volume' ? obj?.CreatedAt : obj?.Created;
    const labels = rec.kind === 'container' ? obj?.Config?.Labels : obj?.Labels;

    const labeledOwn = hasShardLabels(labels, owner, projectId);
    // If registration recorded an immutable creation timestamp, enforce exact match (blocks reused names).
    if (rec.createdAt && liveCreated && rec.createdAt !== liveCreated) {
      return { ok: false, reason: 'timestamp changed (possible reused name)' };
    }
    if (rec.kind !== 'volume' && rec.id && liveId && !idMatches(rec.id, liveId, labeledOwn ? liveName : null)) {
      return { ok: false, reason: 'resource ID changed (possible reused name)' };
    }
    // Trusted proof: either explicit ShardStack ownership labels OR immutable ID + Created captured
    // in our private record for this owner & Docker engine.
    const verifiedByIdentity = Boolean(
      rec.createdAt && liveCreated === rec.createdAt &&
      (!rec.engine || rec.engine === liveEngine) &&
      (rec.kind === 'volume' ? liveName === rec.name : (liveId && idMatches(rec.id, liveId, null))),
    );
    if (!labeledOwn && !verifiedByIdentity) {
      return { ok: false, reason: 'ownership unverified (missing ShardStack labels and immutable identity proof)' };
    }
    return { ok: true, liveId: liveId ?? rec.id };
  };

  // Phase 1: containers
  for (const rec of cleanupCandidates.filter((r) => r.kind === 'container')) {
    const inspected = inspectLive('container', rec.id);
    if (inspected.exists === false) continue;
    if (inspected.exists === null) { errors.push(`inspect tracked container ${rec.name}: ${inspected.error}`); continue; }
    const check = verifyOwnership(rec, inspected.obj);
    if (!check.ok) {
      skippedUnverified++;
      errors.push(`skipping tracked container ${rec.name}: ${check.reason}`);
      continue;
    }
    try {
      dockerExec(['rm', '-f', check.liveId]);
      verifiedContainers.add(check.liveId);
      removed.containers++;
    } catch (error) {
      const msg = tail(error.stderr ?? error.message, 2);
      if (!ignoreNotFound(msg)) errors.push(`rm tracked container ${rec.name}: ${msg}`);
    }
  }

  // Phase 2: volumes
  for (const rec of cleanupCandidates.filter((r) => r.kind === 'volume')) {
    const inspected = inspectLive('volume', rec.name);
    if (inspected.exists === false) continue;
    if (inspected.exists === null) { errors.push(`inspect tracked volume ${rec.name}: ${inspected.error}`); continue; }
    const check = verifyOwnership(rec, inspected.obj);
    if (!check.ok) {
      skippedUnverified++;
      errors.push(`skipping tracked volume ${rec.name}: ${check.reason}`);
      continue;
    }
    try {
      dockerExec(['volume', 'rm', '-f', check.liveId]);
      removed.volumes++;
    } catch (error) {
      const msg = tail(error.stderr ?? error.message, 2);
      if (!ignoreNotFound(msg)) errors.push(`volume rm tracked ${rec.name}: ${msg}`);
    }
  }

  // Phase 3: networks (NEVER delete shared networks still attached to foreign containers!)
  for (const rec of cleanupCandidates.filter((r) => r.kind === 'network')) {
    const inspected = inspectLive('network', rec.id);
    if (inspected.exists === false) continue;
    if (inspected.exists === null) { errors.push(`inspect tracked network ${rec.name}: ${inspected.error}`); continue; }
    const check = verifyOwnership(rec, inspected.obj);
    if (!check.ok) {
      skippedUnverified++;
      errors.push(`skipping tracked network ${rec.name}: ${check.reason}`);
      continue;
    }
    const attachedIds = Object.keys(inspected.obj?.Containers ?? {});
    let hasForeign = false;
    for (const cid of attachedIds) {
      if (verifiedContainers.has(cid)) continue;
      const cInfo = inspectLive('container', cid);
      const labels = cInfo.obj?.Config?.Labels ?? {};
      const ownAttached = hasShardLabels(labels, owner, projectId) || labels['com.supabase.cli.project'] === projectId;
      if (!ownAttached) { hasForeign = true; break; }
    }
    if (hasForeign) {
      skippedUnverified++;
      errors.push(`skipping tracked network ${rec.name}: shared with unrelated running container(s)`);
      continue;
    }
    try {
      dockerExec(['network', 'rm', check.liveId]);
      removed.networks++;
    } catch (error) {
      const msg = tail(error.stderr ?? error.message, 2);
      if (!ignoreNotFound(msg)) errors.push(`network rm tracked ${rec.name}: ${msg}`);
    }
  }

  return { removed, skippedObserve, skippedUnverified, errors };
}

/** Removes the durable crash-recovery tracked-cleanup claim file after normal shard teardown finishes. */
export function discardTrackedOwnerFile(projectId, baseDir = registryDir()) {
  if (!OWN_PROJECT_ID.test(String(projectId ?? ''))) return;
  try { rmSync(trackedOwnerFile(projectId, baseDir), { force: true }); } catch { /* best-effort */ }
}

/**
 * Recovers opt-in tracked cleanup resources left behind by dead/crashed runs (`shardstack clean`
 * or start-of-next-run cleanup). Strictly skips live runs and unverified/foreign/observe-only items.
 */
export function cleanupStaleTracked(liveRunIds, {
  baseDir = registryDir(),
  owner = ownerId(),
  engine = undefined,
  dockerExec = defaultDockerExec,
  probe = {},
} = {}) {
  const removed = { containers: 0, volumes: 0, networks: 0 };
  const errors = [];
  if (!liveRunIds) return { ...removed, errors };

  const dir = trackedRegistryDir(baseDir);
  if (!existsSync(dir)) return { ...removed, errors };
  if (!privatePath(dir, true)) {
    errors.push('skipping stale tracked Docker cleanup: tracked registry directory is not private');
    return { ...removed, errors };
  }

  let names;
  try { names = readdirSync(dir).filter((n) => n.endsWith('.jsonl')); } catch { return { ...removed, errors }; }

  for (const name of names) {
    const projectId = name.replace(/\.jsonl$/, '');
    if (!OWN_PROJECT_ID.test(projectId)) continue;
    if (liveRunIds.has(runIdOfProject(projectId))) continue;
    const file = path.join(dir, name);
    if (!privatePath(file, false)) {
      errors.push(`skipping tracked cleanup file ${name}: permissions not private`);
      continue;
    }
    const records = readTrackedResources(file);
    // Double-check process liveness on recorded PIDs before deleting anything.
    const anyAlive = records.some((r) => r.pid && isProcessAlive(r.pid, r.processStart ?? null, probe));
    if (anyAlive) continue;

    const res = cleanupTrackedResources(records, {
      projectId,
      owner,
      engine,
      allowCleanup: true,
      dockerExec,
    });
    removed.containers += res.removed.containers;
    removed.volumes += res.removed.volumes;
    removed.networks += res.removed.networks;
    errors.push(...res.errors);
    if (!res.errors.length) {
      try { rmSync(file, { force: true }); } catch { /* ignore */ }
    }
  }
  return { ...removed, errors };
}
