/**
 * Placeholders a template in `env`, `app.build`, `app.start`, `migrate` or `seed` can use; each is filled per shard.
 * Note: `{buildDir}` is only available in `app.build` and `app.start` when `app.build` is not `null`.
 */
export type Placeholder =
  | '{app.url}' | '{app.port}' | '{port}' | '{buildDir}' | '{files}'
  | '{db.url}' | '{db.host}' | '{db.port}' | '{db.name}' | '{db.user}' | '{db.password}' | '{db.rootPassword}'
  | '{db.container}' | '{db.network}' | '{network.internal}'
  | `{service.${string}.container}` | `{service.${string}.port}` | `{service.${string}.url}`
  | '{supabase.url}' | '{supabase.dbUrl}' | '{supabase.anonKey}' | '{supabase.serviceRoleKey}'
  | '{supabase.publishableKey}' | '{supabase.secretKey}' | '{supabase.jwtSecret}' | '{supabase.mailUrl}'
  | '{shard.index}' | '{shard.total}' | '{run.id}'
  | '{run.dir}' | '{shard.dir}' | '{shard.outputDir}';

export interface SubnetPoolConfig {
  /** IPv4 CIDR block reserved for ShardStack-managed networks (e.g. "10.220.0.0/16"). */
  base: string;
  /** Subnet prefix size allocated per network (default 24). */
  size?: number;
}

export interface NetworkConfig {
  /** Create an additional air-gapped `--internal` Docker bridge network per shard and connect the DB container to it (uses `gateway_mode_ipv4=isolated` on Docker 28+ with fallback on older engines). Default false */
  internal?: boolean;
  /** DNS alias under which the shard's database container is reachable on the internal network. Default "db" */
  dbAlias?: string;
  /** Optional known total bridge network pool size on this Docker engine (e.g. from default-address-pools). Default null (unknown) */
  poolCapacity?: number | null;
  /** Reuse idle per-slot, per-OS-user bridge networks across runs to avoid host IP address churn (opt-in; remove idle ones with `shardstack clean --networks`). Default false */
  reuse?: boolean;
  /** Optional explicit IPv4 CIDR pool for ShardStack-created networks. Default null */
  subnetPool?: SubnetPoolConfig | null;
}

export interface SchedulerConfig {
  /** Host coordination mode across concurrent repositories: "independent" (default), "exclusive", or "shared". */
  mode?: 'independent' | 'exclusive' | 'shared';
  /** Maximum seconds to wait for host scheduler admission (0 fails immediately if unavailable). Default 600 */
  waitTimeoutSec?: number;
  /** Polling interval in milliseconds while waiting for admission (25..10000). Default 500 */
  pollIntervalMs?: number;
  /** Optional explicit coordination scope name under the current OS user. Default null (auto-scoped by OS user, tmpdir and Docker engine) */
  scope?: string | null;
}

export interface SidecarReadyConfig {
  /** HTTP path to poll on `127.0.0.1:{service.<name>.port}` (requires `port`). */
  path?: string;
  /** Command executed inside the sidecar via `docker exec` until exit code 0. */
  exec?: string[];
  /** Readiness timeout in seconds (1..300). Default 30 */
  timeoutSec?: number;
}

export interface SidecarServiceConfig {
  /** Docker image to run for this per-shard sidecar. */
  image: string;
  /** Optional container command override (supports {placeholders}). */
  command?: string[];
  /** Network attachment: "bridge" (default), "internal" (air-gapped only), or "both". */
  network?: 'bridge' | 'internal' | 'both';
  /** Extra DNS aliases on the shard network (e.g. external provider hostnames for local mocks). */
  aliases?: string[];
  /** Environment variables passed via child-process env (never CLI argv); supports {placeholders}. */
  env?: Record<string, string>;
  /** Bind mounts (`hostPath:containerPath[:ro|rw]`); relative host paths resolve against repository root. */
  volumes?: string[];
  /** Optional container port to publish strictly on `127.0.0.1`; exposes `{service.<name>.port}` and `{service.<name>.url}`. */
  port?: number | null;
  /** Optional readiness probe. */
  ready?: SidecarReadyConfig | null;
  /** Extra Linux capabilities added on top of `--cap-drop ALL` (default `[]`). */
  capAdd?: string[];
  /** Optional tmpfs mount paths inside the container. */
  tmpfs?: string[];
  /** Mount container root filesystem read-only (`--read-only`). Default false */
  readOnly?: boolean;
}

export interface SupabaseAuthConfig {
  /** Redirect rewrite mode: "preserve" (default, preserves wildcards, empty lists and distinct local ports without adding `/**`) or "legacy" (old catch-all behavior). */
  redirectMode?: 'preserve' | 'legacy';
  /** Explicit origin mapping (`"http://127.0.0.1:3001": "{service.admin.url}"` or `"{app.url}"`) applied to redirect URLs, email subjects and isolated template copies. */
  originMap?: Record<string, string>;
  /** Adapt configured origins inside private copies of Auth email templates and subjects in each shard workdir (never writes through symlinks or modifies source files). Default true */
  adaptEmailTemplates?: boolean;
}

export interface SupabaseDatabaseConfig {
  provider: 'supabase';
  /** Folder holding config.toml or config.jsonc, migrations and seed. Default "supabase" */
  dir?: string;
  /** Supabase services not started in shards. */
  exclude?: string[];
  /** Give every shard its own Docker network bound to 127.0.0.1. Default true */
  isolateNetwork?: boolean;
  /** Auth redirect fidelity, explicit origin mapping and isolated email template adaptation. */
  auth?: SupabaseAuthConfig;
}

export interface MysqlDatabaseConfig {
  provider: 'mariadb' | 'mysql';
  /** Docker image. Default "mariadb:11.4" for mariadb, "mysql:8.4" for mysql. */
  image?: string;
  /** Database name created inside each shard container. Default "shardstack" */
  database?: string;
  /** Non-root database user created inside each shard container. Default "shardstack" */
  user?: string;
  /** Mount /var/lib/mysql on tmpfs for faster throwaway shards. Default true */
  tmpfs?: boolean;
  /** Optional directory mounted read-only at /docker-entrypoint-initdb.d. Default null */
  initDir?: string | null;
  /** Server character set (`--character-set-server`). Default "utf8mb4" */
  charset?: string | null;
  /** Server collation (`--collation-server`). Default "utf8mb4_unicode_ci" */
  collation?: string | null;
  /** Optional server timezone (e.g. "UTC", "+03:00", "Europe/Istanbul"). Default null */
  timezone?: string | null;
  /** Extra server flags appended to the container command. Default [] */
  args?: string[];
  /** Give every shard its own Docker network bound to 127.0.0.1. Default true */
  isolateNetwork?: boolean;
  /** Seconds to wait for the shard container to accept TCP queries. Default 90 */
  readyTimeoutSec?: number;
}

export type DatabaseConfig = SupabaseDatabaseConfig | MysqlDatabaseConfig;

export interface PlaywrightRunnerConfig {
  type: 'playwright';
}

export interface NodeTestRunnerConfig {
  type: 'node-test';
  /** Directory containing test files, relative to repository root. Default "test" */
  dir?: string;
  /** Filename glob pattern for test discovery. Default "*.test.*" */
  pattern?: string;
  /** Concurrency inside each shard (`--test-concurrency`). Default 1 */
  concurrency?: number | null;
  /** Extra CLI flags passed to `node --test`. Default [] */
  args?: string[];
}

export interface CommandRunnerConfig {
  type: 'command';
  /** Command run in each shard; receives `{files}` when `dir` is set, plus all standard placeholders. */
  command: string;
  /** Optional directory to discover and shard test files across shards. Default null */
  dir?: string | null;
  /** Filename glob pattern when `dir` is set. Default "*.test.*" */
  pattern?: string;
}

export type RunnerConfig = PlaywrightRunnerConfig | NodeTestRunnerConfig | CommandRunnerConfig;

export interface DockerTrackingConfig {
  /**
   * Allow teardown and `shardstack clean` to remove explicitly registered test-created Docker
   * resources that declare `mode: 'cleanup'` and pass immutable identity/ownership verification.
   * Observe-only resources (`mode: 'observe'`) and unregistered/foreign resources are never deleted.
   * Default false (observe-only).
   */
  allowCleanup?: boolean;
}

export interface TrackedDockerResourceInput {
  kind: 'container' | 'network' | 'volume';
  /** Docker resource ID or name. When omitted, `name` is used. */
  id?: string;
  /** Human-readable resource name. */
  name?: string;
  /** "observe" (default, metrics only, never deleted) or "cleanup" (eligible for opt-in cleanup when dockerTracking.allowCleanup is true). */
  mode?: 'observe' | 'cleanup';
  /** Optional creation timestamp captured from `docker inspect` for reuse protection. */
  createdAt?: string;
  /** Optional Docker engine ID. */
  engine?: string;
}

export interface ShardstackConfig {
  /** Optional stable project display name shown in `shardstack monitor` (inert metadata; never affects locks, filtering, or cleanup). Default null (basename with parent disambiguation) */
  name?: string | null;
  app?: {
    /** Folder of the app, relative to the repository root. Default "." */
    dir?: string;
    /** "next" builds each shard into its own folder through withShardBuild(); "custom" runs your commands as they are. */
    framework?: 'next' | 'custom';
    /** Build command, run in app.dir. Set to null (custom framework only) to skip per-shard builds. Default "next build" */
    build?: string | null;
    /** Start command; must contain {port}. Set to null (custom framework only) for database-only suites without an HTTP server. Default "next start --hostname 127.0.0.1 --port {port}" */
    start?: string | null;
    /** Path that answers once the app is up. Default "/" */
    readyPath?: string;
    readyTimeoutSec?: number;
  };
  /** Unified database provider configuration. Defaults to Supabase when omitted. */
  database?: DatabaseConfig;
  /** Shorthand for `database: { provider: 'supabase', ... }`. Kept for backwards compatibility. */
  supabase?: {
    /** Folder holding config.toml, migrations and seed. Default "supabase" */
    dir?: string;
    /** Supabase services not started in shards. */
    exclude?: string[];
    /** Give every shard its own Docker network bound to 127.0.0.1. Default true */
    isolateNetwork?: boolean;
    /** Auth redirect fidelity, explicit origin mapping and isolated email template adaptation. */
    auth?: SupabaseAuthConfig;
  };
  /** Optional air-gapped internal Docker network configuration per shard. */
  network?: NetworkConfig;
  /** Optional per-shard Docker sidecar services (mocks, reverse proxies, caches). */
  services?: Record<string, SidecarServiceConfig>;
  /** Opt-in cleanup boundary for test-created Docker resources registered via `trackDockerResource()`. Default `{ allowCleanup: false }` (observe-only). */
  dockerTracking?: DockerTrackingConfig;
  /** Pluggable test runner configuration. Defaults to `{ type: 'playwright' }`. */
  runner?: RunnerConfig;
  playwright?: {
    /** Your Playwright config. Default "playwright.config.ts" */
    config?: string;
    /** The shard config "shardstack init" writes. Default: playwright.shard.config.* next to `config` */
    shardConfig?: string | null;
  };
  /** Optional once-per-run invariant command(s) executed before starting any shard database or build (e.g. "npx tsc --noEmit"). Default null */
  preflight?: string | string[] | null;
  /** Command run once per shard after its database is up and before `seed`, e.g. "npx prisma migrate deploy". */
  migrate?: string | null;
  /** Command run once per shard after its database (and optional `migrate`) is ready, e.g. "node scripts/seed-e2e.mjs". */
  seed?: string | null;
  ports?: {
    app?: number;
    /** Base port for shard databases (default 24000 for supabase, 33100 for mariadb/mysql). */
    database?: number;
    /** Alias for `ports.database` when using Supabase. */
    supabase?: number;
    /** Port step between shards (min 10 for supabase, min 1 for mariadb/mysql). */
    step?: number;
    /** Base loopback port for published sidecar services. Default 38000 */
    services?: number;
    /** Automatically replan unpinned (default) port groups when occupied; pinned ports.* are always honored. Default false (enabled automatically in scheduler.mode "shared") */
    autoReplan?: boolean;
  };
  shards?: {
    max?: number;
    /** Optional cap on concurrent shard setup phases (DB/migrate/seed/build/app start). Default null (unlimited) */
    setupConcurrency?: number | null;
    perShard?: { ramGiB?: number; cpuThreads?: number; diskGiB?: number };
    reserve?: { ramGiB?: number; diskGiB?: number; networks?: number };
  };
  /** Optional host-level coordination across concurrent projects sharing one machine and Docker engine. */
  scheduler?: SchedulerConfig;
  /** Variables every shard's app and tests get, with placeholders filled in for that shard. */
  env?: Record<string, string>;
  safety?: {
    /** Hosts a URL or database host variable in a shard's env may point to. Default 127.0.0.1, localhost, ::1 */
    allowHosts?: string[];
    /** Extra parent variables passed to shard processes (database connection variables are blocked unless overridden in `env`). */
    passEnv?: string[];
    /** Variables that must not be set in a shard. */
    forbidEnv?: string[];
  };
  /** Incomplete teardown invalidates the run by default. */
  strictCleanup?: boolean;
  /** Stop queued/in-flight sibling shard setup after the first fatal setup error (ordinary test failures continue). Default true */
  failFastSetup?: boolean;
  /** "reason": a skip needs a reason in test.skip(); "file": allowed skips are listed in shardstack.skips.json. */
  skips?: 'reason' | 'file';
  /** Wait before building while the CPU is at or above maxC °C (0 turns it off). Linux only. */
  temperatureGuard?: { maxC?: number };
  timeoutMin?: number;
  outDir?: string;
}

export declare function defineConfig(config: ShardstackConfig): ShardstackConfig;
export declare const DEFAULTS: Readonly<Required<Omit<ShardstackConfig, 'database'>>>;
export declare const TRACK_FILE_ENV: 'SHARDSTACK_DOCKER_TRACK_FILE';
export declare function trackDockerResource(resource: TrackedDockerResourceInput, options?: {
  file?: string;
  ownerFile?: string;
  allowCleanup?: boolean;
  runId?: string | null;
  shard?: number | null;
  projectId?: string | null;
  captureIdentity?: boolean;
}): Record<string, unknown>;

export interface PhaseTimingEntry {
  startedAt: number | null;
  endedAt: number | null;
  durationMs: number | null;
  status: 'running' | 'ok' | 'failed' | 'skipped' | 'aborted' | 'cancelled' | 'incomplete' | 'unknown';
  combined?: boolean;
}

/** One monitor --json response or one line from monitor --jsonl. */
export interface MonitorSnapshot {
  schemaVersion: 1 | 2;
  timestamp: string;
  registryReadable: boolean;
  host: { platform: string; cpuThreads: number; availableRamGiB: number; cpuTempC: number | null };
  staleLeftovers: { containers: number; volumes: number; networks: number } | null;
  runs: Array<{
    runId: string;
    distributed?: boolean;
    planHash?: string | null;
    workers?: Array<{
      id: string;
      transport: 'local' | 'ssh';
      host: string;
      state: string;
      cleanup: string;
      maxShards: number | null;
      allocatedShards: number;
      lastSeenAt: number;
      disconnected: boolean;
    }>;
    root: string;
    projectName: string;
    pid: number;
    alive: boolean;
    startedAt: string;
    elapsedMs: number;
    state: string;
    provider: string | null;
    runner: string | null;
    scheduler: {
      mode: string | null;
      state: string | null;
      reason: string | null;
      queuePosition: number | null;
      heldBy: string[];
      allocation: { shards: number; cpuThreads: number; ramGiB: number; networks: number } | null;
    } | null;
    portConflicts: Array<{ index: number; workerId?: string; name?: string; port?: number; reason: string }>;
    shards: MonitorShard[];
  }>;
}

export interface DistributedPortOverrides {
  app?: number;
  database?: number;
  supabase?: number;
  step?: number;
  services?: number;
}

export interface DistributedWorkerConfig {
  id: string;
  transport: 'local' | 'ssh';
  maxShards?: number | null;
  ports?: DistributedPortOverrides | null;
  host?: string;
  user?: string | null;
  port?: number | null;
  identityFile?: string | null;
  workspace?: string;
  nodePath?: string;
  shardstackBin?: string;
  sshOptions?: string[];
}

export interface DistributedWorkersConfig {
  workers: DistributedWorkerConfig[];
  leaseTtlSec?: number;
  heartbeatIntervalSec?: number;
  prepareTimeoutSec?: number;
  teardownTimeoutSec?: number;
}

export interface MonitorShard {
  index: number;
  slotIndex?: number;
  workerId?: string;
  host?: string;
  transport?: 'local' | 'ssh';
  projectId: string;
  state: string;
  elapsedMs: number;
  plannedMs: number;
  testElapsedMs: number | null;
  stepMs: number | null;
  phases: Partial<Record<'queue_wait' | 'db' | 'services' | 'migrate' | 'seed' | 'build' | 'app_start' | 'test' | 'cleanup', PhaseTimingEntry>> | null;
  pids: Partial<Record<'app' | 'runner' | 'step', number>>;
  ports: Record<string, {
    port: number;
    status: 'bound' | 'listening' | 'free' | 'conflict' | 'unknown';
    listener: number | null;
    conflict: string | null;
  }>;
  resources: Record<'hostCpuPct' | 'hostRamMiB' | 'dockerCpuPct' | 'dockerRamMiB' | 'totalCpuPct' | 'totalRamMiB', number | null>;
  progress: {
    total: number | null;
    completed: number;
    passed: number;
    failed: number;
    skipped: number;
    todo?: number | null;
    flaky: number;
    filesPlanned?: number;
    filesCompleted?: number;
  } | null;
  tracking?: {
    registered: number;
    observed: number;
    cleanupEligible: number;
    matched: number | null;
    coverage: 'complete' | 'partial' | 'unknown';
  };
  cleanup: { state: string; remainingProcesses: number; containers: number | null; networks: number | null; volumes: number | null };
}
