/**
 * Placeholders a template in `env`, `app.build`, `app.start`, `migrate` or `seed` can use; each is filled per shard.
 * Note: `{buildDir}` is only available in `app.build` and `app.start` when `app.build` is not `null`.
 */
export type Placeholder =
  | '{app.url}' | '{app.port}' | '{port}' | '{buildDir}'
  | '{db.url}' | '{db.host}' | '{db.port}' | '{db.name}' | '{db.user}' | '{db.password}' | '{db.rootPassword}'
  | '{db.container}' | '{db.network}'
  | '{supabase.url}' | '{supabase.dbUrl}' | '{supabase.anonKey}' | '{supabase.serviceRoleKey}'
  | '{supabase.publishableKey}' | '{supabase.secretKey}' | '{supabase.jwtSecret}' | '{supabase.mailUrl}'
  | '{shard.index}' | '{shard.total}' | '{run.id}';

export interface SupabaseDatabaseConfig {
  provider: 'supabase';
  /** Folder holding config.toml or config.jsonc, migrations and seed. Default "supabase" */
  dir?: string;
  /** Supabase services not started in shards. */
  exclude?: string[];
  /** Give every shard its own Docker network bound to 127.0.0.1. Default true */
  isolateNetwork?: boolean;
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

export interface ShardstackConfig {
  app?: {
    /** Folder of the app, relative to the repository root. Default "." */
    dir?: string;
    /** "next" builds each shard into its own folder through withShardBuild(); "custom" runs your commands as they are. */
    framework?: 'next' | 'custom';
    /** Build command, run in app.dir. Set to null (custom framework only) to skip per-shard builds. Default "next build" */
    build?: string | null;
    /** Start command; must contain {port}. Default "next start --hostname 127.0.0.1 --port {port}" */
    start?: string;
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
  };
  playwright?: {
    /** Your Playwright config. Default "playwright.config.ts" */
    config?: string;
    /** The shard config "shardstack init" writes. Default: playwright.shard.config.* next to `config` */
    shardConfig?: string | null;
  };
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
  };
  shards?: {
    max?: number;
    perShard?: { ramGiB?: number; cpuThreads?: number; diskGiB?: number };
    reserve?: { ramGiB?: number; diskGiB?: number };
  };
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
  /** "reason": a skip needs a reason in test.skip(); "file": allowed skips are listed in shardstack.skips.json. */
  skips?: 'reason' | 'file';
  /** Wait before building while the CPU is at or above maxC °C (0 turns it off). Linux only. */
  temperatureGuard?: { maxC?: number };
  timeoutMin?: number;
  outDir?: string;
}

export declare function defineConfig(config: ShardstackConfig): ShardstackConfig;
export declare const DEFAULTS: Readonly<Required<Omit<ShardstackConfig, 'database'>>>;
