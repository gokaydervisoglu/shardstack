// MySQL and MariaDB database provider: one throwaway Docker container per shard, bound strictly to
// 127.0.0.1 with ephemeral high-entropy credentials, least-privilege container hardening, optional
// tmpfs storage, read-only initDir and owner-scoped cleanup.
import { randomBytes } from 'node:crypto';
import { existsSync, mkdirSync, realpathSync, rmSync, statSync } from 'node:fs';
import { execFileSync } from 'node:child_process';
import path from 'node:path';
import { dbNetworkOf, ensureReusableNetwork, REUSABLE_LABEL, reusableNetworkName } from '../networks.mjs';
import { redactSecrets } from '../env.mjs';
import { OWN_PROJECT_ID, runIdOfProject } from '../plan.mjs';
import { abortableSleep, checkPortFree, verifyMysqlHostEndpoint } from '../platform.mjs';
import { run } from '../proc.mjs';
import { ownerId } from '../state.mjs';

export const MANAGED_LABEL = 'dev.shardstack.managed';
export const OWNER_LABEL = 'dev.shardstack.owner';
export const PROJECT_LABEL = 'dev.shardstack.project';
export const PROVIDER_LABEL = 'dev.shardstack.provider';
export const ROOT_LABEL = 'dev.shardstack.root';
const BINDING_OPTION = 'com.docker.network.bridge.host_binding_ipv4';

const DIALECTS = Object.freeze({
  mariadb: Object.freeze({
    name: 'mariadb',
    defaultImage: 'mariadb:11.4',
    envPrefix: 'MARIADB',
    clientBin: 'mariadb',
  }),
  mysql: Object.freeze({
    name: 'mysql',
    defaultImage: 'mysql:8.4',
    envPrefix: 'MYSQL',
    clientBin: 'mysql',
  }),
});

/** In-memory credentials per active shard project id (never written to disk or CLI argv). */
const activeCredentials = new Map();

const dockerSync = (args, timeout = 15000) => execFileSync('docker', args, { encoding: 'utf8', timeout, stdio: ['ignore', 'pipe', 'pipe'] });
const tail = (text, n = 20) => String(text).trim().split('\n').slice(-n).join('\n');
export const containerOf = (shard) => `${shard.projectId}_db`;
export const networkOf = (shard) => `${shard.projectId}_net`;

/** Generates URL- and shell-safe high-entropy credentials for one shard. */
export function generateCredentials(shard, dbConfig, { reuseNetwork = false, owner = ownerId() } = {}) {
  const password = randomBytes(18).toString('base64url');
  const rootPassword = randomBytes(18).toString('base64url');
  const host = '127.0.0.1';
  const port = shard.db.port;
  const database = dbConfig.database;
  const user = dbConfig.user;
  const url = `mysql://${encodeURIComponent(user)}:${encodeURIComponent(password)}@${host}:${port}/${encodeURIComponent(database)}`;
  const container = containerOf(shard);
  const network = dbConfig.isolateNetwork ? (reuseNetwork ? reusableNetworkName(port, owner) : networkOf(shard)) : '';
  return { host, port, database, user, password, rootPassword, url, container, network };
}

/** Minimal Linux capabilities required by official MariaDB/MySQL entrypoints to initialize and drop to mysql user. */
export const CONTAINER_CAPS = Object.freeze(['CHOWN', 'DAC_OVERRIDE', 'FOWNER', 'SETGID', 'SETUID']);

/**
 * Builds the `docker run` arguments and child-process secret env for a shard container.
 * Secrets are passed by name only (`-e MARIADB_PASSWORD`) so values never appear in argv / `ps`.
 * Containers run with `--init`, `no-new-privileges`, and dropped capabilities (least privilege).
 */
export function buildDockerRunSpec(dialect, shard, dbConfig, creds, { root, initDir = null, owner = ownerId(), networkName = null }) {
  const info = DIALECTS[dialect];
  if (!info) throw new Error(`unknown MySQL dialect: ${dialect}`);
  if (!OWN_PROJECT_ID.test(shard.projectId)) throw new Error(`refusing to start a container with a foreign project id: ${shard.projectId}`);

  const p = info.envPrefix;
  const secretEnv = {
    [`${p}_ROOT_PASSWORD`]: creds.rootPassword,
    [`${p}_DATABASE`]: creds.database,
    [`${p}_USER`]: creds.user,
    [`${p}_PASSWORD`]: creds.password,
  };

  const resolvedNetwork = dbConfig.isolateNetwork ? (networkName || creds?.network || networkOf(shard)) : '';

  const args = [
    'run', '-d', '--init',
    '--name', containerOf(shard),
    '--security-opt', 'no-new-privileges:true',
    '--cap-drop', 'ALL',
    ...CONTAINER_CAPS.flatMap((cap) => ['--cap-add', cap]),
    '--label', `${MANAGED_LABEL}=true`,
    '--label', `${OWNER_LABEL}=${owner}`,
    '--label', `${PROJECT_LABEL}=${shard.projectId}`,
    '--label', `${PROVIDER_LABEL}=${dialect}`,
    '--label', `${ROOT_LABEL}=${root}`,
    '-p', `127.0.0.1:${shard.db.port}:3306`,
  ];

  if (resolvedNetwork) args.push('--network', resolvedNetwork);
  if (dbConfig.tmpfs) args.push('--tmpfs', '/var/lib/mysql');
  if (initDir) args.push('-v', `${initDir}:/docker-entrypoint-initdb.d:ro`);
  if (dbConfig.timezone && !/^[+-]\d{2}:\d{2}$/.test(dbConfig.timezone)) args.push('-e', `TZ=${dbConfig.timezone}`);

  // Pass secret env names only; values are inherited from the docker CLI's child-process env.
  for (const name of Object.keys(secretEnv)) args.push('-e', name);

  args.push(dbConfig.image);

  const serverArgs = [];
  if (dbConfig.charset) serverArgs.push(`--character-set-server=${dbConfig.charset}`);
  if (dbConfig.collation) serverArgs.push(`--collation-server=${dbConfig.collation}`);
  if (dbConfig.timezone && (/^[+-]\d{2}:\d{2}$/.test(dbConfig.timezone) || dbConfig.timezone === 'UTC')) {
    serverArgs.push(`--default-time-zone=${dbConfig.timezone}`);
  }
  if (Array.isArray(dbConfig.args) && dbConfig.args.length) serverArgs.push(...dbConfig.args);
  args.push(...serverArgs);

  return { args, secretEnv, containerName: containerOf(shard), networkName: resolvedNetwork };
}

/**
 * Command executed inside the container to confirm the real TCP server is accepting connections
 * for the provisioned shard user and database (never matching the temporary init server).
 */
export function readinessCommand(dialect) {
  const info = DIALECTS[dialect];
  const p = info.envPrefix;
  if (dialect === 'mariadb') {
    return ['sh', '-c',
      `if command -v healthcheck.sh >/dev/null 2>&1; then healthcheck.sh --connect --innodb_initialized >/dev/null 2>&1 || exit 1; fi; ` +
      `BIN=$(command -v mariadb || command -v mysql); ` +
      `MYSQL_PWD="$${p}_PASSWORD" "$BIN" --protocol=tcp -h 127.0.0.1 -u"$${p}_USER" -D"$${p}_DATABASE" -e "SELECT 1" >/dev/null 2>&1`,
    ];
  }
  return ['sh', '-c', `MYSQL_PWD="$${p}_PASSWORD" ${info.clientBin} --protocol=tcp -h 127.0.0.1 -u"$${p}_USER" -D"$${p}_DATABASE" -e "SELECT 1" >/dev/null 2>&1`];
}

/**
 * Verifies from `docker inspect` JSON that the running container carries ShardStack's ownership
 * labels (`managed`, `owner`, `project`), hardened security options, and publishes port 3306
 * strictly on `127.0.0.1:<expectedPort>` (with no other host-published ports).
 */
export function verifyContainerBinding(inspectObj, shard, { owner = ownerId(), requireHardening = true } = {}) {
  const labels = inspectObj?.Config?.Labels ?? {};
  if (labels[MANAGED_LABEL] !== 'true') {
    throw new Error(`container ${containerOf(shard)} is missing ${MANAGED_LABEL}=true`);
  }
  if (labels[OWNER_LABEL] !== owner) {
    throw new Error(`container owner mismatch: expected ${OWNER_LABEL}=${owner}, got ${labels[OWNER_LABEL] ?? 'none'}`);
  }
  if (labels[PROJECT_LABEL] !== shard.projectId) {
    throw new Error(`container label mismatch: expected ${PROJECT_LABEL}=${shard.projectId}, got ${labels[PROJECT_LABEL] ?? 'none'}`);
  }
  if (inspectObj?.State && inspectObj.State.Running !== true) {
    throw new Error(`container ${containerOf(shard)} is not running`);
  }
  if (requireHardening) {
    const secOpts = inspectObj?.HostConfig?.SecurityOpt ?? [];
    if (!secOpts.some((opt) => String(opt).includes('no-new-privileges'))) {
      throw new Error(`container ${containerOf(shard)} is missing no-new-privileges security option`);
    }
  }
  const ports = inspectObj?.NetworkSettings?.Ports;
  if (!ports || typeof ports !== 'object') {
    throw new Error(`container ${containerOf(shard)} has no runtime port map`);
  }
  const bindings = ports['3306/tcp'];
  if (!Array.isArray(bindings) || !bindings.length) {
    throw new Error(`container ${containerOf(shard)} has no active published binding for 3306/tcp`);
  }
  for (const [containerPort, entries] of Object.entries(ports)) {
    if (!Array.isArray(entries) || !entries.length) continue;
    for (const b of entries) {
      if (containerPort !== '3306/tcp' || b?.HostIp !== '127.0.0.1' || String(b?.HostPort) !== String(shard.db.port)) {
        throw new Error(`unsafe port binding on ${containerOf(shard)} (${containerPort}): expected 127.0.0.1:${shard.db.port}, got ${b?.HostIp ?? ''}:${b?.HostPort ?? ''}`);
      }
    }
  }
}

async function verifyStartedContainer(shard, env, signal = null) {
  if (signal?.aborted) throw new Error('run stopped');
  const inspected = await run('docker', ['inspect', containerOf(shard)], { env, timeoutMs: 10000, signal });
  if (inspected.aborted || signal?.aborted) throw new Error('run stopped');
  if (inspected.code !== 0) throw new Error(`docker inspect failed for ${containerOf(shard)}: ${tail(inspected.err || inspected.out, 5)}`);
  let list;
  try { list = JSON.parse(inspected.out); } catch { throw new Error(`invalid docker inspect JSON for ${containerOf(shard)}`); }
  verifyContainerBinding(list[0], shard);
}

function cleanupShardDocker(shard, owner = ownerId(), { reuseNetwork = false } = {}) {
  if (!OWN_PROJECT_ID.test(shard.projectId)) throw new Error(`refusing to remove foreign project id: ${shard.projectId}`);
  const filters = [
    '--filter', `label=${MANAGED_LABEL}=true`,
    '--filter', `label=${OWNER_LABEL}=${owner}`,
    '--filter', `label=${PROJECT_LABEL}=${shard.projectId}`,
  ];
  const ids = dockerSync(['ps', '-aq', ...filters]).split(/\s+/).filter(Boolean);
  if (ids.length) dockerSync(['rm', '-f', '-v', ...ids]);
  const volumes = dockerSync(['volume', 'ls', '-q', ...filters]).split(/\s+/).filter(Boolean);
  if (volumes.length) dockerSync(['volume', 'rm', '-f', ...volumes]);
  if (!reuseNetwork) {
    const nets = dockerSync(['network', 'ls', '-q', ...filters]).split(/\s+/).filter(Boolean);
    if (nets.length) dockerSync(['network', 'rm', ...nets]);
  }
}

async function waitForReady(dialect, shard, { timeoutSec, env, isAborted, signal = null, secrets = [] }) {
  const name = containerOf(shard);
  const cmd = readinessCommand(dialect);
  const deadline = Date.now() + timeoutSec * 1000;
  let lastError = 'container did not become ready';

  while (Date.now() < deadline) {
    if (signal?.aborted || isAborted?.()) throw new Error('run stopped');
    const inspect = await run('docker', ['inspect', '--format', '{{.State.Running}} {{.State.ExitCode}}', name], { env, timeoutMs: 10000, signal });
    if (inspect.aborted || signal?.aborted || isAborted?.()) throw new Error('run stopped');
    if (inspect.code !== 0) throw new Error(`${dialect} container ${name} disappeared while starting`);
    const [running, exitCode] = inspect.out.trim().split(/\s+/);
    if (running !== 'true') {
      const logs = await run('docker', ['logs', '--tail', '30', name], { env, timeoutMs: 10000 });
      throw new Error(`${dialect} container exited (code ${exitCode}) before becoming ready:\n${redactSecrets(tail(logs.err || logs.out, 20), secrets)}`);
    }

    const probe = await run('docker', ['exec', name, ...cmd], { env, timeoutMs: 10000, signal });
    if (probe.aborted || signal?.aborted || isAborted?.()) throw new Error('run stopped');
    if (probe.code === 0) {
      // Confirm the host loopback endpoint itself speaks the MySQL/MariaDB wire protocol
      // (proves the Docker engine is local to this host network namespace).
      await verifyMysqlHostEndpoint(shard.db.port, '127.0.0.1', 5000, signal);
      return;
    }
    lastError = redactSecrets(tail(probe.err || probe.out, 3), secrets) || `readiness probe exit ${probe.code}`;
    if (!(await abortableSleep(500, signal))) throw new Error('run stopped');
  }

  const logs = await run('docker', ['logs', '--tail', '25', name], { env, timeoutMs: 10000 });
  throw new Error(`${dialect} did not become ready within ${timeoutSec}s (${lastError}):\n${redactSecrets(tail(logs.err || logs.out, 15), secrets)}`);
}

/**
 * Finds MySQL/MariaDB containers, volumes and networks left behind by dead shardstack runs owned
 * by the current OS user (`dev.shardstack.managed=true` + `dev.shardstack.owner=<owner>`).
 * Returns empty results if `liveRunIds` is null (unreadable registry: fail safe).
 */
export function findStaleMysql(liveRunIds, owner = ownerId()) {
  if (!liveRunIds) return { containers: [], volumes: [], networks: [], errors: ['run registry unreadable; skipping automatic stale resource discovery'] };
  const errors = [];
  const lines = (args) => {
    try { return dockerSync(args).split('\n').map((l) => l.trim()).filter(Boolean); }
    catch (error) { errors.push(`docker ${args[0]} failed: ${tail(error.stderr ?? error.message, 2)}`); return []; }
  };
  const ownerFilters = ['--filter', `label=${MANAGED_LABEL}=true`, '--filter', `label=${OWNER_LABEL}=${owner}`, '--filter', `label=${PROJECT_LABEL}`];
  const stale = (projectId) => OWN_PROJECT_ID.test(projectId) && !liveRunIds.has(runIdOfProject(projectId));
  const containers = lines(['ps', '-a', ...ownerFilters, '--format', `{{.ID}}\t{{.Label "${PROJECT_LABEL}"}}`])
    .map((l) => l.split('\t')).filter(([, project]) => stale(project)).map(([id]) => id);
  const volumes = lines(['volume', 'ls', ...ownerFilters, '--format', `{{.Name}}\t{{.Label "${PROJECT_LABEL}"}}`])
    .map((l) => l.split('\t')).filter(([, project]) => stale(project)).map(([name]) => name);
  const networks = lines(['network', 'ls', ...ownerFilters, '--format', `{{.Name}}\t{{.Label "${PROJECT_LABEL}"}}\t{{.Label "${REUSABLE_LABEL}"}}`])
    .map((l) => l.split('\t')).filter(([, project, reusable]) => reusable !== 'true' && stale(project)).map(([name]) => name);
  return { containers, volumes, networks, errors };
}

/** Removes stale MySQL/MariaDB Docker resources returned by findStaleMysql(), reporting any errors. */
export function removeStaleMysql({ containers, volumes, networks, errors: discoveryErrors = [] }) {
  const errors = [...discoveryErrors];
  const attempt = (args) => {
    try { dockerSync(args); return true; }
    catch (error) {
      const msg = tail(error.stderr ?? error.message, 2);
      if (!/not found|no such/i.test(msg)) errors.push(`docker ${args[0]} failed: ${msg}`);
      return false;
    }
  };
  return {
    containers: containers.filter((id) => attempt(['rm', '-f', '-v', id])).length,
    volumes: volumes.filter((v) => attempt(['volume', 'rm', '-f', v])).length,
    networks: networks.filter((n) => attempt(['network', 'rm', n])).length,
    errors,
  };
}

/** Creates a database provider for either `'mariadb'` or `'mysql'`. */
export function createMysqlProvider(dialect) {
  const info = DIALECTS[dialect];
  if (!info) throw new Error(`unsupported MySQL dialect: ${dialect}`);

  return {
    name: dialect,
    cleanupKey: 'mysql-family',
    defaultConfig: Object.freeze({
      provider: dialect,
      image: info.defaultImage,
      database: 'shardstack',
      user: 'shardstack',
      tmpfs: true,
      initDir: null,
      charset: 'utf8mb4',
      collation: 'utf8mb4_unicode_ci',
      timezone: null,
      args: [],
      isolateNetwork: true,
      readyTimeoutSec: 90,
    }),
    defaultPorts: Object.freeze({ database: 33100, step: 1, minStep: 1 }),
    defaultPerShard: Object.freeze({ ramGiB: 0.75, cpuThreads: 1.5, diskGiB: 0.4 }),

    validateConfig(db, problems) {
      const str = (v, name) => { if (typeof v !== 'string' || !v.trim()) problems.push(`${name} must be a non-empty string`); };
      str(db?.image, 'database.image');
      str(db?.database, 'database.database');
      str(db?.user, 'database.user');
      if (typeof db?.database === 'string' && !/^[A-Za-z0-9_]+$/.test(db.database)) {
        problems.push('database.database must contain only letters, digits and underscores');
      }
      if (typeof db?.user === 'string' && !/^[A-Za-z0-9_.-]+$/.test(db.user)) {
        problems.push('database.user must contain only letters, digits, underscores, dots and hyphens');
      }
      if (typeof db?.user === 'string' && db.user.toLowerCase() === 'root') {
        problems.push('database.user must not be "root" (a dedicated user is created per shard)');
      }
      if (typeof db?.tmpfs !== 'boolean') problems.push('database.tmpfs must be a boolean');
      if (db?.initDir !== null && (typeof db?.initDir !== 'string' || !db.initDir.trim())) {
        problems.push('database.initDir must be a non-empty path or null');
      }
      if (db?.charset !== null && (typeof db?.charset !== 'string' || !db.charset.trim())) {
        problems.push('database.charset must be a non-empty string or null');
      }
      if (db?.collation !== null && (typeof db?.collation !== 'string' || !db.collation.trim())) {
        problems.push('database.collation must be a non-empty string or null');
      }
      if (db?.timezone !== null && (typeof db?.timezone !== 'string' || !db.timezone.trim())) {
        problems.push('database.timezone must be a non-empty string or null');
      }
      if (!Array.isArray(db?.args) || db.args.some((a) => typeof a !== 'string')) {
        problems.push('database.args must be an array of strings');
      }
      if (typeof db?.isolateNetwork !== 'boolean') problems.push('database.isolateNetwork must be a boolean');
      if (!Number.isInteger(db?.readyTimeoutSec) || db.readyTimeoutSec < 5 || db.readyTimeoutSec > 600) {
        problems.push('database.readyTimeoutSec must be an integer between 5 and 600');
      }
    },

    resolvePaths(root, db) {
      return { initDir: db.initDir ? path.resolve(root, db.initDir) : null };
    },

    layoutPorts(index, ports) {
      const port = ports.database + index * ports.step;
      return { db: { host: '127.0.0.1', port } };
    },

    portRange(ports, maxShards) {
      const lo = ports.database + ports.step;
      const hi = ports.database + ports.step * maxShards;
      return [lo, hi];
    },

    portSummary(shard) {
      return `${dialect} ${shard.db.port}`;
    },

    allowedDbPorts(shard) {
      return [shard.db.port];
    },

    shardDbContainers(shard) {
      return [{ host: containerOf(shard), ports: [3306] }];
    },

    async checkTools(env, _cwd, config) {
      // Docker itself is checked globally; check whether the configured image is already cached locally.
      const image = config?.database?.image ?? info.defaultImage;
      const cached = await run('docker', ['image', 'inspect', image], { env, timeoutMs: 10000 });
      return [{ name: 'Database provider', level: 'pass', detail: `${dialect} (${image}${cached.code === 0 ? ', cached' : ', will pull on run'})` }];
    },

    checkFiles(config) {
      const out = [];
      if (config.paths.initDir) {
        const rel = path.relative(config.root, config.paths.initDir) || '.';
        if (!existsSync(config.paths.initDir) || !statSync(config.paths.initDir).isDirectory()) {
          out.push({ name: 'Database initDir', level: 'fail', detail: `${rel} is not an existing directory`, fix: 'create database.initDir or remove it from the config' });
        } else {
          out.push({ name: 'Database initDir', level: 'pass', detail: rel });
        }
      }
      return out;
    },

    dryCredentials(shard, config) {
      const database = config?.database?.database ?? 'shardstack';
      const user = config?.database?.user ?? 'shardstack';
      const port = shard.db.port;
      return {
        host: '127.0.0.1',
        port,
        database,
        user,
        password: 'shardstack-dry-run',
        rootPassword: 'shardstack-dry-run-root',
        url: `mysql://${user}:shardstack-dry-run@127.0.0.1:${port}/${database}`,
        container: containerOf(shard),
        network: dbNetworkOf(shard, config, { providerName: dialect }),
      };
    },

    placeholders(shard, creds, config = null) {
      return {
        'db.url': creds.url,
        'db.host': creds.host,
        'db.port': String(creds.port),
        'db.name': creds.database,
        'db.user': creds.user,
        'db.password': creds.password,
        'db.rootPassword': creds.rootPassword,
        'db.container': creds.container ?? containerOf(shard),
        'db.network': creds.network ?? dbNetworkOf(shard, config, { providerName: dialect }),
      };
    },

    envHint: 'shard values must point to this shard\'s local database; use {db.url}, {db.host}, {db.port} and {app.url}',

    prepare(shard, { config, workdir }) {
      rmSync(workdir, { recursive: true, force: true });
      mkdirSync(workdir, { recursive: true, mode: 0o700 });
      activeCredentials.set(shard.projectId, generateCredentials(shard, config.database, {
        reuseNetwork: Boolean(config?.network?.reuse),
      }));
    },

    async start(shard, { config, env, isAborted, signal = null, preallocatedNetworks = null }) {
      const checkAbort = () => { if (signal?.aborted || isAborted?.()) throw new Error('run stopped'); };
      checkAbort();
      const creds = activeCredentials.get(shard.projectId);
      if (!creds) throw new Error(`missing prepared credentials for shard ${shard.index}`);
      await checkPortFree(shard.db.port, '127.0.0.1');
      checkAbort();

      const canonicalInitDir = config.paths.initDir ? realpathSync(config.paths.initDir) : null;
      const owner = ownerId();
      const reuseNetwork = Boolean(config.network?.reuse);
      const networkName = dbNetworkOf(shard, config, { owner, providerName: dialect });
      const spec = buildDockerRunSpec(dialect, shard, config.database, creds, {
        root: config.root,
        initDir: canonicalInitDir,
        owner,
        networkName,
      });

      try {
        if (config.database.isolateNetwork && !preallocatedNetworks?.has(spec.networkName)) {
          if (reuseNetwork) {
            await ensureReusableNetwork(spec.networkName, shard.db.port, {
              env,
              owner,
              subnetPool: config.network?.subnetPool ?? null,
              signal,
            });
          } else {
            const net = await run('docker', [
              'network', 'create', '--driver', 'bridge',
              '--opt', `${BINDING_OPTION}=127.0.0.1`,
              '--label', `${MANAGED_LABEL}=true`,
              '--label', `${OWNER_LABEL}=${owner}`,
              '--label', `${PROJECT_LABEL}=${shard.projectId}`,
              '--label', `${PROVIDER_LABEL}=${dialect}`,
              '--label', `${ROOT_LABEL}=${config.root}`,
              spec.networkName,
            ], { env, timeoutMs: 20000, signal });
            if (net.aborted) throw new Error('run stopped');
            if (net.code !== 0) throw new Error(`docker network create failed: ${tail(net.err || net.out, 5)}`);
          }
        }

        checkAbort();
        const started = await run('docker', spec.args, { env: { ...env, ...spec.secretEnv }, timeoutMs: 5 * 60000, signal });
        if (started.aborted) throw new Error('run stopped');
        if (started.code !== 0) throw new Error(`docker run (${config.database.image}) failed: ${tail(started.err || started.out, 10)}`);

        await verifyStartedContainer(shard, env, signal);
        await waitForReady(dialect, shard, {
          timeoutSec: config.database.readyTimeoutSec,
          env,
          isAborted,
          signal,
          secrets: [creds.password, creds.rootPassword],
        });
      } catch (error) {
        // Fail-safe rollback: never leave an unverified or half-started container running.
        try { cleanupShardDocker(shard, owner, { reuseNetwork }); } catch { /* best-effort rollback */ }
        throw error;
      }
    },

    async credentials(shard) {
      const creds = activeCredentials.get(shard.projectId);
      if (!creds) throw new Error(`missing credentials for shard ${shard.index}`);
      return creds;
    },

    async remove(shard, { workdir, reuseNetwork = false }) {
      activeCredentials.delete(shard.projectId);
      const problems = [];
      try {
        cleanupShardDocker(shard, ownerId(), { reuseNetwork });
      } catch (error) {
        problems.push(`docker cleanup: ${tail(error.stderr ?? error.message, 3)}`);
      }
      rmSync(workdir, { recursive: true, force: true });
      if (problems.length) throw new Error(problems.join('; '));
    },

    findStale: findStaleMysql,
    removeStale: removeStaleMysql,
  };
}

export const mariadbProvider = createMysqlProvider('mariadb');
export const mysqlProvider = createMysqlProvider('mysql');
